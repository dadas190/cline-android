/**
 * The device write check (`src/exec/write-check.ts`), driven by a fake target.
 *
 * The point of this code is to report the truth about a large write, so what is under test here is the reporting: a round
 * trip that succeeded must say so, and one that lost or corrupted bytes must not be able to look like success. The real
 * chunking runs on the device (probe `writebig`); this fake stands in for a target that behaves, plus the ways one misbehaves.
 */

import { describe, expect, it } from "bun:test";
import {
	runWriteCheck,
	WRITE_CHECK_DEFAULT_BYTES,
	writeCheckPayload,
	WRITE_CHECK_MAX_BYTES,
} from "../src/exec/write-check";
import type {
	DirectoryEntry,
	ExecRequest,
	ExecResult,
	ExecutionTargetCapabilities,
	ExecutionTargetProfile,
	FileStat,
	ReadTextResult,
} from "../src/exec/types";

const ROOT = "/data/data/com.termux/files/home/cline-workspace";

interface FakeOptions {
	/** Silently drop bytes off the end of what was written, as a truncated transfer would. */
	truncateWrittenBy?: number;
	/** Corrupt one byte on the way back. */
	corruptAt?: number;
	/** Fail the write itself. */
	writeThrows?: Error;
}

class FakeTarget {
	readonly files = new Map<string, Uint8Array>();
	readonly commands: string[] = [];

	readonly profile: ExecutionTargetProfile = {
		id: "fake-termux",
		name: "Fake Termux",
		kind: "termux",
		workspaceRoot: ROOT,
		createdAtMs: 0,
		updatedAtMs: 0,
	};

	readonly capabilities: ExecutionTargetCapabilities = {
		kind: "termux",
		streaming: false,
		persistentSession: false,
		backgroundCommands: false,
		maxOutputBytes: 96 * 1024,
		maxInputBytes: 96 * 1024,
		coreutils: true,
	};

	constructor(private readonly options: FakeOptions = {}) {}

	async exec(request: ExecRequest): Promise<ExecResult> {
		this.commands.push(request.command);
		const removed = request.command.match(/^rm -f '(.+)'$/);
		if (removed?.[1]) {
			this.files.delete(removed[1]);
		}
		return { stdout: "", stderr: "", exitCode: 0, truncated: false, durationMs: 0 };
	}

	async stat(path: string): Promise<FileStat> {
		const stored = this.files.get(path);
		return {
			path,
			exists: stored !== undefined,
			isDirectory: false,
			...(stored ? { sizeBytes: stored.byteLength, modifiedAtMs: 1_700_000_000_000 } : {}),
		};
	}

	async listDirectory(): Promise<DirectoryEntry[]> {
		throw new Error("not used by the write check");
	}

	async readText(): Promise<ReadTextResult> {
		throw new Error("not used by the write check");
	}

	async readBytes(path: string, maxBytes?: number): Promise<Uint8Array> {
		const stored = this.files.get(path);
		if (!stored) {
			throw new Error(`ENOENT: ${path}`);
		}
		let bytes = stored;
		const corruptAt = this.options.corruptAt;
		if (corruptAt !== undefined && bytes.byteLength > corruptAt) {
			const copy = Uint8Array.from(bytes);
			copy[corruptAt] = (copy[corruptAt] ?? 0) ^ 0xff;
			bytes = copy;
		}
		return maxBytes === undefined ? bytes : bytes.subarray(0, Math.min(bytes.byteLength, maxBytes));
	}

	async writeBytes(path: string, data: Uint8Array): Promise<{ bytesWritten: number }> {
		if (this.options.writeThrows) {
			throw this.options.writeThrows;
		}
		const drop = this.options.truncateWrittenBy ?? 0;
		this.files.set(path, data.subarray(0, Math.max(0, data.byteLength - drop)));
		return { bytesWritten: data.byteLength };
	}

	async search(): Promise<string> {
		throw new Error("not used by the write check");
	}

	async dispose(): Promise<void> {}
}

describe("write check round trip", () => {
	it("says ok when every byte comes back, and cleans up after itself", async () => {
		const target = new FakeTarget();

		const report = await runWriteCheck(target, ROOT, { sizeBytes: 4096 });

		expect(report.ok).toBe(true);
		expect(report.writtenBytes).toBe(4096);
		expect(report.readBackBytes).toBe(4096);
		expect(report.statSizeBytes).toBe(4096);
		expect(report.mismatchAt).toBe(-1);
		expect(report.error).toBeUndefined();
		// The temp file is gone, and it was removed by a command on the target rather than left for the next turn to find.
		expect(target.files.size).toBe(0);
		expect(target.commands.some((command) => command.startsWith("rm -f '") && command.includes(".cline-write-check-"))).toBe(true);
	});

	it("reports where the bytes stopped matching instead of calling a corrupt file fine", async () => {
		const target = new FakeTarget({ corruptAt: 100 });

		const report = await runWriteCheck(target, ROOT, { sizeBytes: 4096 });

		expect(report.ok).toBe(false);
		expect(report.mismatchAt).toBe(100);
	});

	it("catches a write that reports full size but lands short", async () => {
		const target = new FakeTarget({ truncateWrittenBy: 5 });

		const report = await runWriteCheck(target, ROOT, { sizeBytes: 1024 });

		expect(report.ok).toBe(false);
		expect(report.writtenBytes).toBe(1024);
		expect(report.readBackBytes).toBe(1019);
	});

	it("turns a failed write into a report, because a rejected probe promise looks like nothing at all", async () => {
		const target = new FakeTarget({ writeThrows: new Error("Failed to write: exit 2") });

		const report = await runWriteCheck(target, ROOT, { sizeBytes: 1024 });

		expect(report.ok).toBe(false);
		expect(report.error).toContain("exit 2");
		// Cleanup still runs: a failed write can still have left a partial file behind.
		expect(target.commands.some((command) => command.startsWith("rm -f '"))).toBe(true);
	});

	it("answers without an execution target rather than throwing", async () => {
		const report = await runWriteCheck(null, null, { sizeBytes: 1024 });

		expect(report.ok).toBe(false);
		expect(report.error).toContain("execution target");
	});

	it("reads the same bytes back through the shim when one is supplied", async () => {
		const target = new FakeTarget();
		const shimReads: string[] = [];

		const report = await runWriteCheck(target, ROOT, {
			sizeBytes: 4096,
			shimSizeBytes: 2048,
			verifyViaShim: (path) => {
				shimReads.push(path);
				// The payload is deterministic and full of NULs; a byte-exact read reports what it actually got.
				const bytes = target.files.get(path);
				return bytes
					? {
							byteLength: bytes.byteLength,
							nulCount: Array.from(bytes).filter((byte) => byte === 0).length,
						}
					: null;
			},
		});

		expect(report.ok).toBe(true);
		expect(report.shim?.ok).toBe(true);
		expect(report.shim?.expectedBytes).toBe(2048);
		expect(report.shim?.summary?.nulCount).toBeGreaterThan(0);
		expect(shimReads.length).toBe(1);
		// Both temp files are removed: the shim file by its own cleanup, whatever else happened.
		expect(target.files.size).toBe(0);
		expect(target.commands.some((command) => command.includes(".cline-shim-read-check-"))).toBe(true);
	});

	it("fails the whole check when the shim keeps the length but loses the NULs", async () => {
		const target = new FakeTarget();

		const report = await runWriteCheck(target, ROOT, {
			sizeBytes: 4096,
			shimSizeBytes: 1024,
			// A channel that decodes UTF-8 and re-encodes looks exactly like this: right length, no NULs.
			verifyViaShim: () => ({ byteLength: 1024, nulCount: 0 }),
		});

		expect(report.ok).toBe(false);
		expect(report.shim?.ok).toBe(false);
	});

	it("says when there is no shim reader instead of quietly skipping it", async () => {
		const target = new FakeTarget();

		const report = await runWriteCheck(target, ROOT, { sizeBytes: 1024, verifyViaShim: () => null });

		expect(report.ok).toBe(false);
		expect(report.shim?.error).toContain("no shim reader");
	});

	it("still reports the write result when the shim read throws", async () => {
		const target = new FakeTarget();

		const report = await runWriteCheck(target, ROOT, {
			sizeBytes: 1024,
			verifyViaShim: () => {
				throw new Error("shim exploded");
			},
		});

		expect(report.ok).toBe(false);
		expect(report.writtenBytes).toBe(1024);
		expect(report.shim?.error).toContain("shim exploded");
	});

	it("sizes the payload sensibly: nothing asked for is still one byte, and the cap holds", async () => {
		const target = new FakeTarget();

		expect((await runWriteCheck(target, ROOT, { sizeBytes: 0 })).sizeBytes).toBe(1);
		expect((await runWriteCheck(target, ROOT, { sizeBytes: WRITE_CHECK_MAX_BYTES + 4096 })).sizeBytes).toBe(
			WRITE_CHECK_MAX_BYTES,
		);
		expect((await runWriteCheck(target, ROOT)).sizeBytes).toBe(WRITE_CHECK_DEFAULT_BYTES);
	});
});

describe("write check payload", () => {
	it("is deterministic, so a mismatch means the transfer changed it", () => {
		expect(Array.from(writeCheckPayload(64))).toEqual(Array.from(writeCheckPayload(64)));
	});

	it("contains NULs and high-bit bytes, which is what a UTF-8-mangling transfer cannot hide", () => {
		const bytes = writeCheckPayload(4096);

		expect(Array.from(bytes)).toContain(0);
		expect(Array.from(bytes).some((byte) => byte > 127)).toBe(true);
	});
});
