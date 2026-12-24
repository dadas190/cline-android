/**
 * Moving whole files to and from a workspace on another machine, over SFTP.
 *
 * A remote target has no loopback route — nothing out there can dial the phone — so before this existed every large read
 * or write on an SSH workspace paged base64 through the command channel: one `ssh exec` per 72 KiB, ~42 round trips for a
 * 3 MiB file where SFTP moves the same bytes in one. The subsystem is already negotiated by the session every command
 * uses (`NativeSsh.kt`), so this adds no second connection and no second set of credentials.
 *
 * Two rules, both inherited from the loopback route in `transfer.ts`:
 *
 *  1. **The destination is only ever created by `mv`.** Bytes land in a `.cline-xfer-*` sibling, and one command on the
 *     target checks the expectations the caller read under, restores the mode, and renames it into place. A transfer cut
 *     in flight leaves a temp, never half a file at a real path.
 *  2. **A mover that tried and failed throws.** `null` means "this target has no bulk route" and is answered once, when
 *     the backend is built (see `bulk-route.ts`). Silently paging a 20 MB file through `ssh exec` as a consolation prize
 *     costs minutes and reads as the app hanging.
 *
 * Everything here is asynchronous on purpose: an SFTP round trip to a host across the internet is seconds, long enough
 * that doing it inside a synchronous bridge call would stall the queue that carries webview frames (see the threading
 * notes on `ClineHostEngine`).
 */

import { randomBytes } from "node:crypto";
import { decodeBase64, encodeBase64, utf8Decode } from "./payload";
import { frameError, frameEmit, parseFrame, shq } from "./shell";
import { TEMP_PREFIX, preconditionLines, preserveModeLines } from "./transfer";
import {
	ExecutionTargetError,
	type BulkMover,
	type ExecResult,
	type ExecutionTargetErrorCode,
	type WriteExpectations,
} from "./types";

/** Ceiling on one transfer. Generous because it covers a slow host as much as a big file; nothing retries it here. */
export const SFTP_MAX_TIME_MS = 120_000;

/** What the app's SFTP client can report going wrong, in the codes every backend already speaks. */
export type SftpErrorCode = Extract<
	ExecutionTargetErrorCode,
	| "not_found"
	| "not_a_file"
	| "permission_denied"
	| "too_large"
	/** The app ran out of room holding the payload, before the wire had anything to do with it. */
	| "payload_too_large"
	| "timeout"
	| "channel_unavailable"
	| "unsupported"
	/** Not from the bridge: [sftpPromoteScript] frames it when the file moved under the caller mid-write. */
	| "changed_on_target"
	| "failed"
>;

/** A failure that crossed the bridge with a code attached, so the message below can name the fix. */
export class SftpError extends Error {
	readonly code: SftpErrorCode;

	constructor(code: SftpErrorCode, message: string) {
		super(message);
		this.name = "SftpError";
		this.code = code;
	}
}

/**
 * The app's own SFTP client, injected from boot.js (`native.beginSftp`).
 *
 * Both directions carry base64 text, which is what the loopback bridge already does for the same payloads — the Javet
 * boundary only marshals primitives, and a 3 MiB file has crossed it this way on device since the loopback route landed.
 * Implementations reject with an [SftpError] so a caller can tell "that file is not there" from "the host hung up".
 */
export interface SftpBridge {
	/** Pull one remote file whole. Must refuse before downloading anything larger than `maxBytes`. */
	read(path: string, maxBytes: number): Promise<{ dataBase64: string; sizeBytes: number }>;
	/** Push bytes to a staging path. The caller renames it into place with [sftpPromoteScript]. */
	write(path: string, dataBase64: string): Promise<{ bytesWritten: number }>;
	/**
	 * Stream a file that already sits on the phone into a staging path — the move leg of a chunked upload, where the
	 * page's slices accumulated on the phone's disk before this carries them out. No base64 and no in-memory ceiling
	 * on either side. Optional: an app build from before the `writeFile` op cannot answer it, and the mover says so
	 * rather than falling back to [write] and paying for the whole file in the heap.
	 */
	writeFile?(stagePath: string, localPath: string): Promise<{ bytesWritten: number }>;
	/**
	 * Stream one remote file straight into a file on the phone, bypassing [read]'s in-memory ceiling. Optional
	 * because an app build from before the `fetch` op cannot answer it; callers fall back to [read] with its ceiling.
	 */
	fetch?(path: string, destPath: string, fileName?: string): Promise<{ bytesWritten: number }>;
}

/**
 * Where a payload waits on the target before it becomes the file the user asked for.
 *
 * Beside the destination and not inside some scratch directory: `mv` is only atomic within one filesystem, and a remote
 * `/tmp` is routinely a different mount (or cleaned under us by a timer).
 */
export function sftpStagePath(destination: string, token: string): string {
	const dir = destination.slice(0, destination.lastIndexOf("/")) || "/";
	// Joining onto "/" would otherwise produce a `//name`, which POSIX accepts and every reader stumbles over.
	return `${dir === "/" ? "" : dir}/${TEMP_PREFIX}${token}`;
}

/**
 * The command that turns a staged payload into the destination file.
 *
 * Runs on the target through the same transport every tool call uses, so it sees the workspace as the agent does. It
 * checks what the caller saw when it read the file (`preconditionLines`), refuses a short upload before renaming, keeps
 * the mode of the file being replaced, and frames its answer exactly like the loopback scripts — which is what lets one
 * `parseFrame` path read both routes' results.
 */
export function sftpPromoteScript(
	stagePath: string,
	destination: string,
	expectedBytes: number,
	expectations?: WriteExpectations,
): string {
	// The directory is computed here rather than with `dirname` on the target: BusyBox and BSD differ on it, and the test
	// shell that pins this file's quoting does not have one at all.
	const dir = destination.slice(0, destination.lastIndexOf("/")) || "/";
	return [
		`t=${shq(stagePath)}`,
		`p=${shq(destination)}`,
		`d=${shq(dir)}`,
		// A vanished stage means the upload never landed (or something swept it): nothing to rename.
		`[ -f "$t" ] || { ${frameError("failed")}; exit 0; }`,
		// Refuse before a single byte of the destination changes if it is not the file that was read.
		...preconditionLines({ varName: "$p" }, expectations),
		`mkdir -p "$d" || { ${frameError("permission_denied")}; exit 0; }`,
		`w=$(wc -c < "$t" 2>/dev/null | tr -d '[:space:]')`,
		// A short stage means the upload stopped mid-stream; renaming it would put a truncated file at a real path.
		`[ "$w" = ${expectedBytes} ] || { rm -f "$t"; ${frameError("failed")}; exit 0; }`,
		...preserveModeLines({ varName: "$p" }, { varName: "$t" }),
		`mv -f "$t" "$p" || { rm -f "$t"; ${frameError("permission_denied")}; exit 0; }`,
		frameEmit([`written=$w`]),
	].join("\n");
}

/** What each failure means to a person, since there is no slower path left behind this one. */
const SFTP_FAILURES: Record<SftpErrorCode, string> = {
	not_found: "the file is not there",
	not_a_file: "that path is a directory, not a file",
	permission_denied: "the server would not accept the write",
	too_large: "the file is larger than the read limit",
	changed_on_target: "the file changed on the target after it was read; nothing was written",
	timeout: "the transfer took too long; the host may be asleep or far away",
	channel_unavailable:
		"the ssh session could not open an sftp channel — some servers disable the sftp subsystem in sshd_config",
	payload_too_large: "the file was too big for the app to hold in memory",
	unsupported: "this workspace has no sftp route attached",
	failed: "the transfer did not finish cleanly",
};

/** Turn a code from the bridge into the error a tool result should carry. */
export function sftpFailure(code: string | undefined, action: string, detail?: string): ExecutionTargetError {
	let known: SftpErrorCode = "failed";
	for (const candidate of Object.keys(SFTP_FAILURES) as SftpErrorCode[]) {
		if (candidate === code) {
			known = candidate;
			break;
		}
	}
	return new ExecutionTargetError(known, `${action}: ${SFTP_FAILURES[known]}${detail ? ` (${detail})` : ""}`);
}

/** A mover's needs: the app's SFTP client, and a way to run one command on the target to finish a write. */
export interface SftpMoverDeps {
	sftp: SftpBridge;
	/** The **workspace** transport — the remote machine, not the phone's own shell. */
	exec(request: { command: string; timeoutMs?: number }): Promise<ExecResult>;
	log?: (message: string) => void;
}

/** Map a rejection from the bridge onto a typed error, leaving an [ExecutionTargetError] already typed alone. */
function asFailure(error: unknown, action: string): ExecutionTargetError {
	if (error instanceof ExecutionTargetError) {
		return error;
	}
	if (error instanceof SftpError) {
		return sftpFailure(error.code, action, error.message);
	}
	const text = error instanceof Error ? error.message : String(error);
	return sftpFailure("failed", action, text.replace(/\s+/g, " ").trim().slice(0, 200));
}

/** The `written=` a promote script frames back, or NaN when it named something else. */
function reportedBytes(frameFields: readonly string[]): number {
	const field = frameFields.find((candidate) => candidate.startsWith("written="));
	return Number(field?.slice("written=".length) ?? "");
}

/**
 * The SFTP mover: one channel open per file, whatever its size.
 *
 * A read is a single `get`. A write is a `put` into a sibling temp plus one command that renames it into place — the same
 * two-step the loopback route uses, for the same reason: the guard against clobbering a concurrent edit has to run on the
 * target, in the same breath as the rename.
 */
export function createSftpMover(deps: SftpMoverDeps): BulkMover {
	const cleanup = async (stagePath: string): Promise<void> => {
		try {
			await deps.exec({ command: `rm -f ${shq(stagePath)}`, timeoutMs: 15_000 });
		} catch (error) {
			// Best effort: a temp left behind is untidy, and the sweep in `transfer.ts` picks it up later. Naming it in
			// the log is what keeps "why is there a .cline-xfer file in my project?" answerable.
			deps.log?.(`could not remove the staged upload ${stagePath}: ${String((error as Error)?.message ?? error)}`);
		}
	};

	/**
	 * One `get`, whole. Never null: what a mover has to say about a file it could not fetch is an error, and the chunked
	 * path is not available behind this one — that is what "no bulk route at all" means, decided in `bulk-route.ts`.
	 */
	const readWhole = async (path: string, maxBytes: number): Promise<Uint8Array> => {
		let payload: { dataBase64: string; sizeBytes: number };
		try {
			payload = await deps.sftp.read(path, maxBytes);
		} catch (error) {
			throw asFailure(error, `Reading ${path}`);
		}
		const bytes = decodeBase64(payload.dataBase64);
		if (payload.sizeBytes > 0 && bytes.byteLength === 0) {
			throw sftpFailure("failed", `Reading ${path}`, "the server answered with no bytes");
		}
		deps.log?.(`read ${bytes.byteLength} bytes from ${path} over sftp`);
		return bytes;
	};

	return {
		async write(path, bytes, expectations) {
			const stagePath = sftpStagePath(path, randomBytes(6).toString("hex"));
			let uploaded: { bytesWritten: number };
			try {
				uploaded = await deps.sftp.write(stagePath, encodeBase64(bytes));
			} catch (error) {
				throw asFailure(error, `Writing ${path}`);
			}
			if (uploaded.bytesWritten !== bytes.byteLength) {
				await cleanup(stagePath);
				throw new ExecutionTargetError(
					"failed",
					`Writing ${path}: the server took ${uploaded.bytesWritten} of ${bytes.byteLength} bytes`,
				);
			}
			try {
				const result = await deps.exec({
					command: sftpPromoteScript(stagePath, path, bytes.byteLength, expectations),
					timeoutMs: SFTP_MAX_TIME_MS,
				});
				const frame = parseFrame(result.stdout);
				if (!frame || frame.kind === "error") {
					throw sftpFailure(frame?.fields[0], `Writing ${path}`, `exit ${result.exitCode}`);
				}
				const written = reportedBytes(frame.fields);
				if (!Number.isFinite(written) || written !== bytes.byteLength) {
					throw new ExecutionTargetError(
						"failed",
						`Writing ${path}: the target reported ${Number.isFinite(written) ? written : "nothing"} of ${bytes.byteLength} bytes`,
					);
				}
				deps.log?.(`wrote ${written} bytes to ${path} over sftp`);
				return { bytesWritten: written };
			} catch (error) {
				// A guard that refused has already removed the stage itself; this catches everything else, including the
				// command never reaching the host, so a workspace does not fill with temps after a network drops.
				await cleanup(stagePath);
				throw asFailure(error, `Writing ${path}`);
			}
		},

		/**
		 * The same two-step write, except the payload is a file already on the phone: the `writeFile` op streams it
		 * out through JSch's own buffered reads, so a 100 MB upload costs the heap nothing. A build without that op
		 * gets a named refusal rather than the in-memory [write] — paging a file this size through base64 is the
		 * failure mode this route exists to avoid.
		 */
		async writeFromFile(path, filePath, expectedBytes, expectations) {
			const writeFile = deps.sftp.writeFile?.bind(deps.sftp);
			if (!writeFile) {
				throw sftpFailure(
					"unsupported",
					`Writing ${path}`,
					"this app build cannot stream a file from this device; update the app to attach a pick this large",
				);
			}
			const stagePath = sftpStagePath(path, randomBytes(6).toString("hex"));
			let uploaded: { bytesWritten: number };
			try {
				uploaded = await writeFile(stagePath, filePath);
			} catch (error) {
				throw asFailure(error, `Writing ${path}`);
			}
			if (uploaded.bytesWritten !== expectedBytes) {
				await cleanup(stagePath);
				throw new ExecutionTargetError(
					"failed",
					`Writing ${path}: the server took ${uploaded.bytesWritten} of ${expectedBytes} bytes`,
				);
			}
			try {
				const result = await deps.exec({
					command: sftpPromoteScript(stagePath, path, expectedBytes, expectations),
					timeoutMs: SFTP_MAX_TIME_MS,
				});
				const frame = parseFrame(result.stdout);
				if (!frame || frame.kind === "error") {
					throw sftpFailure(frame?.fields[0], `Writing ${path}`, `exit ${result.exitCode}`);
				}
				const written = reportedBytes(frame.fields);
				if (!Number.isFinite(written) || written !== expectedBytes) {
					throw new ExecutionTargetError(
						"failed",
						`Writing ${path}: the target reported ${Number.isFinite(written) ? written : "nothing"} of ${expectedBytes} bytes`,
					);
				}
				deps.log?.(`wrote ${written} bytes from ${filePath} to ${path} over sftp`);
				return { bytesWritten: written };
			} catch (error) {
				// Same reasoning as [write]: a guard that refused has removed the stage, and everything else still
				// needs the cleanup so a dropped network does not leave temps in the workspace.
				await cleanup(stagePath);
				throw asFailure(error, `Writing ${path}`);
			}
		},

		async readBytes(path, maxBytes) {
			return readWhole(path, maxBytes);
		},

		async readText(path, maxBytes) {
			return utf8Decode(await readWhole(path, maxBytes));
		},
	};
}
