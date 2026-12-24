/**
 * Bulk file transfer between the phone and an execution target.
 *
 * `writeBytes`/`readBytes` move bytes as base64 inside shell commands, which is all a text-only channel allows: one
 * `RUN_COMMAND` per 72 KiB, strictly sequential, so an 8 MB attachment cost ~113 serialized Binder round trips. The
 * encoding itself is nothing — bash starts in ~2 ms and base64 of a megabyte is microseconds — the round trips are the
 * entire cost. This moves the payload somewhere else: the app serves bytes on a loopback HTTP slot and the target
 * fetches them with `curl` (or pushes them back for a read), so any size costs one command.
 *
 * Three rules keep it honest:
 *
 *  1. **The destination is only ever created by `mv`.** curl writes a sibling temp, the size is read back from the
 *     target, and only then does the file appear at its real path — an aborted transfer cannot leave a truncated file
 *     where the user expects their document. The temp still needs clearing (see `sweepScript`), because an app that is
 *     killed never gets to remove it.
 *  2. **The URL is never logged.** It carries the slot token; log the path and the size only.
 *  3. **A target that cannot reach loopback gets its own error.** `curl` is in Termux's bootstrap, so a missing one
 *     means something unusual (stripped install, a firewall app blocking loopback, a frozen peer) and the message has to
 *     say which — there is no slower path left to fall back to.
 */

import { decodeBase64, encodeBase64 } from "./payload";
import { frameError, frameEmit, parseFrame, shq } from "./shell";
import { prootRootfsPath } from "./target-transport";
import {
	ExecutionTargetError,
	type BulkMover,
	type ExecResult,
	type ExecutionTargetErrorCode,
	type ExecutionTargetProfile,
	type WriteExpectations,
} from "./types";

/** How long curl may take to connect before the server is called unreachable. */
export const TRANSFER_CONNECT_TIMEOUT_S = 3;
/** Ceiling on the transfer itself: loopback moves megabytes instantly, so this only catches a wedged peer. */
export const TRANSFER_MAX_TIME_S = 120;
/** A temp older than this was left by something that died; nothing is still writing it. */
export const STALE_TEMP_MINUTES = 30;
/** The prefix of every temp this module can leave behind. Abort cleanup and the sweep share it. */
export const TEMP_PREFIX = ".cline-xfer-";

/** A staged payload on the app side of the bridge. `url` is what the target's curl is pointed at. */
export interface TransferSlot {
	slot: string;
	url: string;
	sizeBytes: number;
}

/**
 * The app-side half of a transfer, injected from `javet-entry`. Every method answers immediately — registering a slot
 * and reading back bytes that already arrived are local work, not a round trip — which is what keeps the read path
 * usable from `node:fs`'s synchronous API.
 */
export interface TransferBridge {
	/** Register bytes for the target to fetch. Null when this build cannot serve (no loopback server attached). */
	stage(name: string, dataBase64: string): TransferSlot | null;
	/**
	 * Register a file that already sits on the phone for the target to fetch, streamed from disk as curl reads —
	 * the move leg of a chunked upload, so a 100 MB temp costs the same memory as a 1 MB one. Null when this build
	 * cannot serve. Optional: an app build from before `stageTransferFile` cannot answer it, and everything but the
	 * upload leg keeps working without it.
	 */
	stageFile?(name: string, filePath: string): TransferSlot | null;
	/** Open a slot for the target to upload into, holding no bytes yet. */
	receive(): TransferSlot | null;
	/** The uploaded text once the command that pushed it has finished, or null if nothing arrived. */
	takeText(slot: string): string | null;
	/** Same, as base64 — for a caller that needs bytes rather than characters. */
	takeBase64(slot: string): string | null;
	/** Forget a slot early (aborted turn) so its token stops answering. */
	drop(slot: string): void;
}

/** The command runner this module needs — satisfied by `TermuxRunCommandBackend.exec`. */
export interface TransferExec {
	exec(request: { command: string; timeoutMs?: number }): Promise<ExecResult>;
}

/** curl plus the flags every transfer here needs. `-H 'Expect:'` stops curl sending `Expect: 100-continue`, which a
 * minimal server would otherwise answer by closing the connection — and curl reports that as error 52. */
function curlBase(timeoutSeconds: number): string {
	return `curl -fsS --connect-timeout ${TRANSFER_CONNECT_TIMEOUT_S} --max-time ${timeoutSeconds} -H 'Expect:'`;
}

/** Fields of a frame header as a lookup, matching how the backends read their own frames. */
export function frameFields(frame: { fields: string[] }): Record<string, string> {
	const record: Record<string, string> = {};
	for (const field of frame.fields) {
		const split = field.indexOf("=");
		if (split > 0) {
			record[field.slice(0, split)] = field.slice(split + 1);
		}
	}
	return record;
}

/**
 * A file on the target, named either by path or by the shell variable that holds its path.
 *
 * The scripts here already bind long paths to `p=`/`t=` to keep argv small, so a guard composed against them must name
 * the variable rather than quote the literal path again.
 */
export type TargetRef = string | { readonly varName: string };

function ref(target: TargetRef): string {
	// A variable is expanded inside double quotes: paths here routinely contain spaces, and an unquoted `$p` would word
	// split into several arguments.
	return typeof target === "string" ? shq(target) : `"${target.varName}"`;
}

/**
 * Guards that run against the file already at `destination`, before a single payload byte moves.
 *
 * A caller that read the file first passes what it saw (`WriteExpectations`); a mismatch means something else wrote the
 * file during the seconds this transfer takes, and overwriting it would silently undo that work — so the script refuses
 * with `changed_on_target` instead. With no expectations (a new file, or a caller that never read it) nothing is emitted.
 */
export function preconditionLines(destination: TargetRef, expectations?: WriteExpectations): string[] {
	if (!expectations || (expectations.sizeBytes === undefined && expectations.modifiedAtSec === undefined)) {
		return [];
	}
	const target = ref(destination);
	const lines = [`[ -e ${target} ] || { ${frameError("changed_on_target")}; exit 0; }`];
	if (expectations.sizeBytes !== undefined) {
		lines.push(
			`[ "$(wc -c < ${target} 2>/dev/null | tr -d '[:space:]')" = "${expectations.sizeBytes}" ] || { ${frameError("changed_on_target")}; exit 0; }`,
		);
	}
	if (expectations.modifiedAtSec !== undefined) {
		lines.push(
			`[ "$(stat -c %Y ${target} 2>/dev/null | tr -d '[:space:]')" = "${expectations.modifiedAtSec}" ] || { ${frameError("changed_on_target")}; exit 0; }`,
		);
	}
	return lines;
}

/**
 * Keep the permissions of the file being replaced.
 *
 * Both write paths stage a temp and rename it over the target, so without this a shell script loses its `+x` on every
 * edit and a `0600` credential opens up to the group. Best effort: a platform whose `stat` cannot name the mode simply
 * leaves the temp's default rather than failing a write that would otherwise succeed.
 */
export function preserveModeLines(destination: TargetRef, tempPath: TargetRef): string[] {
	return [
		`_m=$(stat -c %a ${ref(destination)} 2>/dev/null | tr -d '[:space:]')`,
		`[ -n "$_m" ] && chmod "$_m" ${ref(tempPath)} 2>/dev/null; true`,
	];
}

/**
 * Where a bulk write lands, in terms the *phone* understands.
 *
 * A bulk transfer runs in raw Termux rather than through the workspace transport, so a distro's guest path must first
 * become its location on Termux's filesystem — which is also why the temp sits beside it: a rename stays atomic only
 * within one filesystem.
 */
export function bulkDestination(profile: ExecutionTargetProfile, path: string): string | undefined {
	if (profile.kind === "termux-proot") {
		return prootRootfsPath(profile.prootDistro, path);
	}
	if (profile.kind === "ssh") {
		// Nothing loopback can reach: a remote machine cannot dial the phone. Native SFTP serves this target.
		return undefined;
	}
	return path;
}

/**
 * Payloads at or below this travel inside the command itself; above it they go over the bulk route.
 *
 * Below, one `RUN_COMMAND` beats a slot whatever the size: 4 KiB of base64 costs no round trip that staging does not
 * also cost, and it keeps temp-file ceremony out of the user's workspace. Above, the per-72-KiB chunking dominates —
 * measured on device at ~380 ms per command, so an 8 MB attachment was ~113 serialized commands against one fetch.
 */
export const DIRECT_TRANSFER_LIMIT_BYTES = 32 * 1024;

/** Fetch a staged slot into `destination`, atomically, reporting the size the target ended up with. */
export function bulkWriteScript(
	slot: TransferSlot,
	destination: string,
	expectedBytes: number,
	expectations?: WriteExpectations,
): string {
	const dir = destination.slice(0, destination.lastIndexOf("/")) || "/";
	// Joining onto "/" would otherwise produce a `//name`, which POSIX accepts and every reader stumbles over.
	const temp = `${dir === "/" ? "" : dir}/${TEMP_PREFIX}${slot.slot}`;
	return [
		`d=${shq(dir)}`,
		`t=${shq(temp)}`,
		`p=${shq(destination)}`,
		// Refuse before a single payload byte moves if the file is not the one the caller read.
		...preconditionLines({ varName: "$p" }, expectations),
		`mkdir -p "$d" || { ${frameError("permission_denied")}; exit 0; }`,
		// A missing curl is its own code so the message can name it: there is no slower path left to fall back on.
		`command -v curl >/dev/null 2>&1 || { ${frameError("unsupported")}; exit 0; }`,
		`${curlBase(TRANSFER_MAX_TIME_S)} -o "$t" ${shq(slot.url)} || { ${frameError("channel_unavailable")}; exit 0; }`,
		`w=$(wc -c < "$t" 2>/dev/null | tr -d '[:space:]')`,
		// A short body means the peer stopped mid-stream; renaming it would put a truncated file at a real path.
		`[ "$w" = ${expectedBytes} ] || { ${frameError("failed")}; exit 0; }`,
		...preserveModeLines({ varName: "$p" }, { varName: "$t" }),
		`mv -f "$t" "$p" || { rm -f "$t"; ${frameError("permission_denied")}; exit 0; }`,
		frameEmit([`written=$w`]),
	].join("\n");
}

/** Push `source` into a receive slot, reporting its size so an oversized read is refused before any bytes move. */
export function bulkReadScript(slot: TransferSlot, source: string, maxBytes: number): string {
	return [
		`p=${shq(source)}`,
		`[ -f "$p" ] || { ${frameError("not_found")}; exit 0; }`,
		`command -v curl >/dev/null 2>&1 || { ${frameError("unsupported")}; exit 0; }`,
		`n=$(wc -c < "$p" | tr -d '[:space:]')`,
		`[ "$n" -le ${maxBytes} ] || { ${frameError("too_large")}; exit 0; }`,
		// `-o /dev/null` is not optional: the slot answers a PUT with a small JSON body, and curl writes a response body to
		// stdout — which would land before this script's own frame line, and `parseFrame` only reads a frame at offset 0.
		`${curlBase(TRANSFER_MAX_TIME_S)} -o /dev/null -T "$p" ${shq(slot.url)} || { ${frameError("channel_unavailable")}; exit 0; }`,
		frameEmit([`sent=$n`]),
	].join("\n");
}

/**
 * How long a streamed fetch may run: the slot's body is a file on disk, so the ceiling is the disk and the
 * connection's patience, and this is the patience — half an hour covers a slow link and a large file alike.
 */
export const FETCH_MAX_TIME_S = 30 * 60;

/**
 * Push `source` into a receive slot with no size check: the slot streams its body to a file on disk, so nothing
 * accumulates in memory and the only ceilings are the disk and curl's own patience. Same curl as [bulkReadScript];
 * the frame reports what landed so a short push is still a visible failure.
 */
export function bulkFetchScript(slot: TransferSlot, source: string): string {
	return [
		`p=${shq(source)}`,
		`[ -f "$p" ] || { ${frameError("not_found")}; exit 0; }`,
		`command -v curl >/dev/null 2>&1 || { ${frameError("unsupported")}; exit 0; }`,
		// The size is counted before the push so the frame carries a plain variable: frameEmit refuses a field with a
		// command substitution in it, dynamic content being exactly what a frame must not carry.
		`n=$(wc -c < "$p" | tr -d '[:space:]')`,
		`${curlBase(FETCH_MAX_TIME_S)} -o /dev/null -T "$p" ${shq(slot.url)} || { ${frameError("channel_unavailable")}; exit 0; }`,
		frameEmit([`sent=$n`]),
	].join("\n");
}

/** Remove temps left by an aborted or killed transfer. Best-effort: a missing directory is not a failure. */
export function sweepScript(directory: string): string {
	return [
		`d=${shq(directory)}`,
		// `-mmin` is GNU, which Termux has; the redirect keeps a complaint elsewhere from failing a real command.
		`find "$d" -maxdepth 1 -type f -name '${TEMP_PREFIX}*' -mmin +${STALE_TEMP_MINUTES} -delete 2>/dev/null || true`,
	].join("\n");
}

/** What each framed failure from the scripts above means to a person, since there is no fallback to hide behind. */
const TRANSFER_FAILURES: Partial<Record<ExecutionTargetErrorCode, string>> = {
	unsupported: "Termux has no curl — install it there with: pkg install curl",
	channel_unavailable:
		"the phone's transfer server could not be reached over loopback; a firewall app or a work-profile VPN can block it. Retry once, then check those.",
	permission_denied: "the workspace directory would not accept the file",
	not_found: "the file is not there",
	too_large: "the file is larger than the read limit",
	changed_on_target: "the file changed on the target after it was read; nothing was written",
	failed: "the transfer did not finish cleanly",
};

/** The codes this module's scripts can frame. Typed by the union so a renamed code stops being a runtime surprise. */
const TRANSFER_FAILURE_CODES: readonly ExecutionTargetErrorCode[] = [
	"unsupported",
	"channel_unavailable",
	"permission_denied",
	"not_found",
	"too_large",
	"changed_on_target",
	"failed",
];

/**
 * The sentence a framed transfer code becomes, for callers that run their own scripts against the slot server —
 * the streamed fetch in `javet-entry` is one. Same mapping the module's own routes use, so a code means one thing
 * everywhere.
 */
export function transferFailureSentence(code: string | undefined, action: string): string {
	const known: ExecutionTargetErrorCode = TRANSFER_FAILURE_CODES.includes(code as ExecutionTargetErrorCode)
		? (code as ExecutionTargetErrorCode)
		: "failed";
	return `${action}: ${TRANSFER_FAILURES[known] ?? TRANSFER_FAILURES.failed}`;
}

/**
 * A one-line account of a command that answered with no frame at all.
 *
 * The bulk route has no fallback, so "it failed" is not actionable — the answer is in the exit code and whatever the
 * target printed (usually curl naming its error). Slot URLs carry a token, so they are scrubbed before anything is
 * reported; `maxOutputBytes` on the exec side already bounds what could arrive here.
 */
function describeFailure(result: ExecResult): string {
	const text = (result.stderr || result.stdout || "").replace(/https?:\/\/\S+/g, "http://…").replace(/\s+/g, " ").trim();
	return `exit ${result.exitCode}${text ? `: ${text.slice(0, 200)}` : ""}`;
}

/** Map a framed code onto its error, falling back to the generic one for anything this module did not write. */
function transferError(code: string | undefined, action: string, detail?: string): ExecutionTargetError {
	let known: ExecutionTargetErrorCode = "failed";
	for (const candidate of TRANSFER_FAILURE_CODES) {
		if (candidate === code) {
			known = candidate;
			break;
		}
	}
	return new ExecutionTargetError(known, `${action}: ${TRANSFER_FAILURES[known] ?? TRANSFER_FAILURES.failed}${detail ? ` (${detail})` : ""}`);
}

export interface BulkTransferDeps extends TransferExec {
	bridge: TransferBridge;
	log?: (message: string) => void;
}

/**
 * Move bytes to the target through a loopback slot: one command whatever the size.
 *
 * Throws when this build has no transfer server or the target could not fetch — callers keep `writeBytes` for small
 * payloads, so reaching here and throwing is a real failure rather than an unavailable optimization.
 */
export async function bulkWrite(
	deps: BulkTransferDeps,
	destination: string,
	slotName: string,
	bytes: Uint8Array,
	expectations?: WriteExpectations,
): Promise<{ bytesWritten: number }> {
	const slot = deps.bridge.stage(slotName, encodeBase64(bytes));
	if (!slot) {
		throw new ExecutionTargetError("unsupported", "bulk write needs the app's transfer server, and none is attached");
	}
	try {
		const result = await deps.exec({ command: bulkWriteScript(slot, destination, bytes.byteLength, expectations) });
		const frame = parseFrame(result.stdout);
		if (!frame || frame.kind === "error") {
			throw transferError(frame?.fields[0], `Writing ${destination}`);
		}
		const written = Number(frameFields(frame).written ?? "");
		if (!Number.isFinite(written) || written !== bytes.byteLength) {
			throw new ExecutionTargetError(
				"failed",
				`Writing ${destination}: the target reported ${frameFields(frame).written ?? "nothing"} of ${bytes.byteLength} bytes`,
			);
		}
		deps.log?.(`wrote ${written} bytes to ${destination} in one transfer`);
		return { bytesWritten: written };
	} finally {
		// The token stops answering the moment the command returns, whether or not it succeeded.
		deps.bridge.drop(slot.slot);
	}
}

/**
 * Move a file that already sits on the phone's disk into the target, one command whatever its size.
 *
 * The same script, the same far-side size check, and the same drop-when-finished as [bulkWrite] — the only difference
 * is where the slot's bytes come from: a path on the phone, which the slot server streams as curl reads, instead of
 * base64 staged in memory. That is what lets the chunked upload's move leg cost the same for 100 MB as for 1 MB.
 */
export async function bulkWriteFromFile(
	deps: BulkTransferDeps,
	destination: string,
	slotName: string,
	filePath: string,
	expectedBytes: number,
	expectations?: WriteExpectations,
): Promise<{ bytesWritten: number }> {
	const stage = deps.bridge.stageFile;
	if (!stage) {
		throw new ExecutionTargetError(
			"unsupported",
			"serving a file from this device needs an app build with the file transfer listener",
		);
	}
	const slot = stage(slotName, filePath);
	if (!slot) {
		throw new ExecutionTargetError("unsupported", "bulk write needs the app's transfer server, and none is attached");
	}
	try {
		const result = await deps.exec({ command: bulkWriteScript(slot, destination, expectedBytes, expectations) });
		const frame = parseFrame(result.stdout);
		if (!frame || frame.kind === "error") {
			throw transferError(frame?.fields[0], `Writing ${destination}`);
		}
		const written = Number(frameFields(frame).written ?? "");
		if (!Number.isFinite(written) || written !== expectedBytes) {
			throw new ExecutionTargetError(
				"failed",
				`Writing ${destination}: the target reported ${frameFields(frame).written ?? "nothing"} of ${expectedBytes} bytes`,
			);
		}
		deps.log?.(`wrote ${written} bytes from ${filePath} to ${destination} in one transfer`);
		return { bytesWritten: written };
	} finally {
		// The token stops answering the moment the command returns, whether or not it succeeded.
		deps.bridge.drop(slot.slot);
	}
}

/**
 * Pull a target file back over loopback. `as` picks how the bytes are handed to JS: text costs no base64 at all, which
 * is what makes a large read usable — the old path returned it truncated at the shell channel's budget instead.
 */
async function bulkRead(
	deps: BulkTransferDeps,
	source: string,
	maxBytes: number,
	as: "text" | "base64",
): Promise<string | null> {
	const slot = deps.bridge.receive();
	if (!slot) {
		return null;
	}
	try {
		const result = await deps.exec({ command: bulkReadScript(slot, source, maxBytes) });
		const frame = parseFrame(result.stdout);
		if (!frame || frame.kind === "error" || frameFields(frame).sent === undefined) {
			throw transferError(frame?.fields[0], `Reading ${source}`);
		}
		const arrived = as === "text" ? deps.bridge.takeText(slot.slot) : deps.bridge.takeBase64(slot.slot);
		// The bridge answers "" both for "nothing arrived" and for a genuinely empty file, and a string cannot tell those
		// apart. The target already reported the size in its frame, so 0 is the one case where empty is the real answer.
		return arrived ?? (frameFields(frame).sent === "0" ? "" : null);
	} finally {
		deps.bridge.drop(slot.slot);
	}
}

export function bulkReadText(deps: BulkTransferDeps, source: string, maxBytes: number): Promise<string | null> {
	return bulkRead(deps, source, maxBytes, "text");
}

export function bulkReadBase64(deps: BulkTransferDeps, source: string, maxBytes: number): Promise<string | null> {
	return bulkRead(deps, source, maxBytes, "base64");
}

/** A mover's needs: what the target is, how to run one command on the phone, and the app-side slot store. */
export interface BulkMoverDeps extends TransferExec {
	bridge: TransferBridge;
	profile: ExecutionTargetProfile;
	log?: (message: string) => void;
}

/**
 * The loopback mover: slots the phone serves, fetched by curl on the target.
 *
 * Two things make this work for a distro without touching the guest. Every script runs on **bare Termux**, never inside
 * `proot-distro login`, and the guest path is translated to the container's location on Termux's own filesystem — so the
 * distro needs no curl, no coreutils, and no opinion about anything. That also means an SSH target simply has no route
 * here (a remote machine cannot dial the phone) and this factory returns `null`, leaving that workspace to SFTP.
 *
 * `deps.exec` must therefore be the **raw** Termux channel: handing a rootfs path to a transport that re-enters the
 * chroot would look for a guest path that is not there.
 */
export function createLoopbackMover(deps: BulkMoverDeps): BulkMover | null {
	if (bulkDestination(deps.profile, "/probe") === undefined) {
		return null;
	}
	const slotName = (path: string): string => path.slice(path.lastIndexOf("/") + 1) || "file";
	const route = (path: string): string | undefined => bulkDestination(deps.profile, path);

	return {
		async write(path, bytes, expectations) {
			const destination = route(path);
			if (destination === undefined) {
				return null;
			}
			return bulkWrite(
				{ bridge: deps.bridge, exec: deps.exec, ...(deps.log ? { log: deps.log } : {}) },
				destination,
				slotName(path),
				bytes,
				expectations,
			);
		},
		async writeFromFile(path, filePath, expectedBytes, expectations) {
			const destination = route(path);
			if (destination === undefined) {
				return null;
			}
			return bulkWriteFromFile(
				{ bridge: deps.bridge, exec: deps.exec, ...(deps.log ? { log: deps.log } : {}) },
				destination,
				slotName(path),
				filePath,
				expectedBytes,
				expectations,
			);
		},
		async readBytes(path, maxBytes) {
			const source = route(path);
			if (source === undefined) {
				return null;
			}
			const encoded = await bulkReadBase64(deps, source, maxBytes);
			return encoded === null ? null : decodeBase64(encoded);
		},
		async readText(path, maxBytes) {
			const source = route(path);
			if (source === undefined) {
				return null;
			}
			return bulkReadText(deps, source, maxBytes);
		},
	};
}

