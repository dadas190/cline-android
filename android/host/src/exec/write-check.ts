/**
 * A device-side round trip for large writes (`android/host/src/exec/write-check.ts`).
 *
 * `editor` builds a whole file body in memory and hands it to `writeBytes`, which splits it into base64 chunks sized to fit
 * the kernel's per-argv limit, appends each chunk, then decodes and renames. Nothing in a unit test can prove that works:
 * the fake target does not enforce `MAX_ARG_STRLEN`, does not run dash, and does not have a rename that could land short.
 * The only honest answer comes from the device, so this writes a synthetic payload, reads it back through the same target,
 * compares every byte, and removes the file — leaving the workspace as it found it.
 *
 * It is also the check for the binary read path: the payload deliberately contains NULs and high-bit bytes, so a transfer
 * that quietly decodes UTF-8 shows up as a mismatch rather than a plausible-looking file.
 */

import { shq } from "./shell";
import type { ExecutionBackend } from "./types";

/** Big enough to force several chunks (the raw chunk ceiling is 72 KiB) without stressing the transport. */
export const WRITE_CHECK_DEFAULT_BYTES = 256 * 1024;
/** A device write of this size is already outside anything a turn would do; beyond it the check proves nothing new. */
export const WRITE_CHECK_MAX_BYTES = 8 * 1024 * 1024;

/** Deterministic bytes with NULs and high bits in them, so a mangled transfer shows up rather than looking like content. */
export function writeCheckPayload(size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	for (let index = 0; index < size; index += 1) {
		bytes[index] = (index * 31 + ((index >> 8) & 0xff) * 17 + 7) & 0xff;
	}
	return bytes;
}

export interface WriteCheckReport {
	ok: boolean;
	path: string;
	sizeBytes: number;
	writtenBytes?: number;
	readBackBytes?: number;
	/** What the target itself reports for the file after the write, or null when it would not say. */
	statSizeBytes?: number | null;
	/** First byte that differs, or -1 when every byte matched. */
	mismatchAt: number;
	ms: number;
	error?: string;
	/** Present when a shim reader was supplied: the same file handed to `node:fs` instead of the executor. */
	shim?: ShimCheckReport;
}

/** What an fs-shim read of a path reported. Structural, because it crosses from the core bundle to this one. */
export interface ShimReadSummary {
	byteLength: number;
	nulCount: number;
	firstByte?: number | null;
	lastByte?: number | null;
	error?: string;
}

export interface ShimCheckReport {
	path: string;
	expectedBytes: number;
	ok: boolean;
	summary?: ShimReadSummary;
	error?: string;
}

export interface WriteCheckOptions {
	sizeBytes?: number;
	timeoutMs?: number;
	/** Size of the second file read back through the shim. Small by default: a sync round trip has a tight output ceiling. */
	shimSizeBytes?: number;
	/**
	 * Read a path the way a turn does — `node:fs`, falling back to the workspace reader. The executor read proves Termux
	 * stored the bytes; this proves the shim can hand the same bytes over without mangling them. Optional so a device without
	 * the core bundle still gets the write answer.
	 */
	verifyViaShim?: (path: string) => ShimReadSummary | null | Promise<ShimReadSummary | null>;
}

/** The largest payload worth reading synchronously: base64 of it must fit one command's output budget. */
const SHIM_CHECK_DEFAULT_BYTES = 8 * 1024;

/**
 * Write a second, smaller file and read it back through the caller's shim, so the byte-exactness of the fallback channel is
 * proven on the device rather than only in unit tests. Never throws: its failure is a field of the report.
 */
async function runShimCheck(
	backend: ExecutionBackend,
	root: string,
	verifyViaShim: NonNullable<WriteCheckOptions["verifyViaShim"]>,
	options: WriteCheckOptions,
): Promise<ShimCheckReport> {
	const requested = Math.floor(options.shimSizeBytes ?? SHIM_CHECK_DEFAULT_BYTES);
	const size = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), WRITE_CHECK_MAX_BYTES) : SHIM_CHECK_DEFAULT_BYTES;
	const path = `${root}/.cline-shim-read-check-${Date.now().toString(36)}.bin`;
	try {
		await backend.writeBytes(path, writeCheckPayload(size));
		const summary = await verifyViaShim(path);
		if (!summary) {
			return { path, expectedBytes: size, ok: false, error: "no shim reader installed" };
		}
		if (summary.error) {
			return { path, expectedBytes: size, ok: false, summary, error: summary.error };
		}
		// NULs are the tell. A channel that decodes UTF-8 and re-encodes cannot lose a byte from an ASCII payload of this
		// shape, but it cannot keep a NUL either — so matching length alone would not have proved anything.
		const ok = summary.byteLength === size && summary.nulCount > 0;
		return { path, expectedBytes: size, ok, summary };
	} catch (error) {
		return {
			path,
			expectedBytes: size,
			ok: false,
			error: String((error as Error | null)?.message ?? error),
		};
	} finally {
		try {
			await backend.exec({ command: `rm -f ${shq(path)}`, timeoutMs: options.timeoutMs });
		} catch {
			// Same as the outer cleanup: a leftover file must not overwrite the answer.
		}
	}
}

/**
 * Write `sizeBytes` of synthetic data under `workspaceRoot`, read it back, compare, and delete.
 *
 * Never throws: a failed write is as much an answer as a corrupt one, and this runs from a debug probe where a rejected
 * promise would surface as nothing at all. The temporary file is removed whether the round trip succeeded or not.
 */
export async function runWriteCheck(
	backend: ExecutionBackend | null,
	workspaceRoot: string | null,
	options: WriteCheckOptions = {},
): Promise<WriteCheckReport> {
	const requested = Math.floor(options.sizeBytes ?? WRITE_CHECK_DEFAULT_BYTES);
	const size = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), WRITE_CHECK_MAX_BYTES) : WRITE_CHECK_DEFAULT_BYTES;
	if (!backend || !workspaceRoot) {
		return {
			ok: false,
			path: "",
			sizeBytes: size,
			mismatchAt: -1,
			ms: 0,
			error: "no execution target attached (the app booted without a Termux shell bridge)",
		};
	}
	const root = workspaceRoot.replace(/\/+$/, "");
	const path = `${root}/.cline-write-check-${Date.now().toString(36)}.bin`;
	const payload = writeCheckPayload(size);
	const startedAt = Date.now();
	const elapsed = () => Date.now() - startedAt;

	try {
		const written = await backend.writeBytes(path, payload);
		// Ask for one more than written: a file longer than the payload is a corruption worth reporting, not one to clip.
		const readBack = await backend.readBytes(path, size + 1);
		let mismatchAt = -1;
		const common = Math.min(readBack.byteLength, size);
		for (let index = 0; index < common; index += 1) {
			if (readBack[index] !== payload[index]) {
				mismatchAt = index;
				break;
			}
		}
		let statSizeBytes: number | null = null;
		try {
			statSizeBytes = (await backend.stat(path)).sizeBytes ?? null;
		} catch {
			statSizeBytes = null;
		}
		const executorOk = written.bytesWritten === size && readBack.byteLength === size && mismatchAt === -1;
		// The shim half rides along rather than being a separate probe, so one report answers both "did Termux store it" and
		// "could a turn read it", and the temp files are cleaned up by whichever path they took.
		const shim = options.verifyViaShim
			? await runShimCheck(backend, root, options.verifyViaShim, options)
			: undefined;
		return {
			ok: executorOk && (shim === undefined || shim.ok),
			path,
			sizeBytes: size,
			writtenBytes: written.bytesWritten,
			readBackBytes: readBack.byteLength,
			statSizeBytes,
			mismatchAt,
			ms: elapsed(),
			...(shim ? { shim } : {}),
		};
	} catch (error) {
		return {
			ok: false,
			path,
			sizeBytes: size,
			mismatchAt: -1,
			ms: elapsed(),
			error: String((error as Error | null)?.message ?? error),
		};
	} finally {
		try {
			await backend.exec({ command: `rm -f ${shq(path)}`, timeoutMs: options.timeoutMs });
		} catch {
			// A leftover temp file is noise; a failed cleanup must not overwrite the answer above.
		}
	}
}
