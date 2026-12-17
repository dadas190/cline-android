/**
 * The execution target's own Cline install, as a session source.
 *
 * A workspace on another machine (SSH, or a distro beside the phone) can have Cline installed there
 * too — the desktop extension, the CLI — and every conversation it has ever had sits in that machine's
 * `<home>/.cline/data/sessions`. This module reads that store from across the transport so the phone can
 * list those conversations beside its own, fetch one as a working copy every time the user opens it, and
 * write the phone's copy back after a turn settles: the target's copy stays the fresher one and the
 * history row keeps pointing at it. Whether a mirror actually landed is recorded on disk beside the
 * session (`<id>.sync.json`), so the verdict survives the app's process: an open after a crash — or
 * after a mirror that failed while the target was unreachable — serves the phone's copy instead of
 * overwriting the only holder of the turn. An import writes no store row of its own — a conversation
 * the phone only ever opened is not a phone task — and a target that cannot be reached answers no
 * listing at all, so its rows leave the history the moment the connection goes away.
 *
 * Everything the target runs is a plain POSIX script built here, in the subset
 * `test/support/minishell.ts` interprets: `printf`, `echo`, `head -c`, `ls -1p`, `rm -f`, `[ -d ]`,
 * assignments, `$HOME`, `&&` and `{ …; }`. No loops, no globs, no `case` — and one listing is one probe
 * exec plus one manifest-fetch exec, because the command channel serialises and every exec costs a round
 * trip whatever it carries.
 *
 * Listing reads the manifest files, not the target's session database: `<id>/<id>.json` is the store's
 * own record (the SDK's manifest fallback lists from exactly these), while the index a desktop may keep
 * beside them is SQLite the phone cannot query from here. Session ids are never parsed for meaning —
 * subagent runs are recognised from the manifest's own fields and dropped by `queryHistory` exactly the
 * way local subagent runs are.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { shq } from "../exec/shell";
import { defaultClineDir, sessionsDirFor } from "./chat-history-export";
import type { HostSessionHistoryRecord } from "./history";

/**
 * A session directory name the store can hold: the SDK mints `<epoch-ms>_<nanoid>`, and the character
 * class covers those plus whatever a hand-copied directory might carry. Validating before a path goes
 * into a script is what keeps an id from the wire out of the target's shell as anything but a word.
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** How many manifests one listing reads. Newest-first, so the cap trims the oldest conversations. */
const LIST_LIMIT = 100;
/** Per-manifest ceiling in the listing script: manifests are ~1 KB, this is thirty times that headroom. */
const MANIFEST_MAX_BYTES = 32 * 1024;
/** A whole transcript's ceiling on import and mirror — a file past this is not a conversation, it is a leak. */
const IMPORT_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Separator between fetched manifests. Pretty-printed JSON can never contain a line starting with this
 * (raw newlines only occur between tokens, and strings escape theirs), so the boundary is unambiguous
 * without a length prefix the budgeted `head -c` could truncate anyway.
 */
const FETCH_MARKER = "@@CLINE_SESSION_MANIFEST@@";
/** The store's location relative to the target's `$HOME`, which only the target's shell can expand. */
const SESSIONS_SUBPATH = ".cline/data/sessions";
/** Exec budgets: a probe is two shell builtins, a listing is one `head` per session. */
const PROBE_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 30_000;

/** The exec slice this module needs. `TermuxRunCommandBackend` satisfies it; the test fake does too. */
export interface RemoteSessionsExec {
	exec(request: {
		command: string;
		timeoutMs?: number;
	}): Promise<{ stdout: string; stderr: string; exitCode: number; truncated?: boolean }>;
}

/** Byte-exact file moves for import and mirror-back. Optional: probing and listing need only `exec`. */
export interface RemoteSessionsFiles {
	readBytes?(path: string, maxBytes?: number): Promise<Uint8Array>;
	writeBytes?(path: string, data: Uint8Array): Promise<{ bytesWritten: number }>;
}

export type RemoteSessionsBackend = RemoteSessionsExec & Partial<RemoteSessionsFiles>;

/** What one probe answered: where the target's home is, whether it has a Cline install, and its sessions. */
export interface RemoteProbe {
	/** `$HOME` as the target's shell expanded it, `""` when the probe could not run. */
	home: string;
	/** True when `<home>/.cline/data/sessions` exists. */
	available: boolean;
	/** Session directory names, in the order `ls` reported them. */
	sessionIds: string[];
}

export interface RemoteSessionBridge {
	/**
	 * Probe the target and read its sessions as history records, newest first. Never throws — but a
	 * target that could not be reached answers `null`, answered distinctly from an empty listing, which
	 * is what lets the history drop the target's rows the moment the connection goes away instead of
	 * serving a cached listing until its TTL expires.
	 */
	list(): Promise<HostSessionHistoryRecord[] | null>;
	/**
	 * Fetch one remote session's files into the phone's store as a working copy, overwritten on every
	 * open. No store row is written: the conversation is listed from the target's own store, so the
	 * copy never becomes a phone-local task. True when it landed — false when the target would not
	 * answer, or when the phone's own copy holds state the target never confirmed receiving, which
	 * this refuses to overwrite (see `hasUnmirroredChanges`).
	 */
	importSession(sessionId: string): Promise<boolean>;
	/**
	 * Mirror the phone's copy of a session back to the target after a turn settles. Serialized per
	 * session, and never throws: the caller mirrors after a settled turn, where an exception would
	 * surface as a task error. Every failure path leaves a pending marker on disk.
	 */
	syncAfterTurn(sessionId: string): Promise<void>;
	/**
	 * True when the phone's local copy holds state the target never confirmed receiving — a mirror
	 * that failed, a session that changed mid-mirror, or a marker that cannot be read. While true,
	 * opening the session serves the local copy: re-fetching would overwrite the only holder of
	 * that work with the target's older state. The verdict is derived from the marker on disk and
	 * the files' fingerprints, so it survives the app's process.
	 */
	hasUnmirroredChanges(sessionId: string): boolean;
	/** Remove the target's files for these ids — `rm -f`, one exec, missing ids are silently fine. */
	deleteRemote(sessionIds: readonly string[]): Promise<void>;
}

export interface RemoteSessionBridgeDeps {
	/** The target's transport, read per call: a workspace can be re-attached, and none exists at boot. */
	backend: () => RemoteSessionsBackend | null;
	/** Where the phone's own session store lives. Defaults to the boot layer's `CLINE_DIR`. */
	clineDir?: () => string | undefined;
	log?: (message: string) => void;
}

/**
 * One exec that answers three questions: where is `$HOME`, does the target have a Cline install, and
 * which session directories does its store hold. `ls -1p` marks directories with a trailing slash,
 * which is what keeps loose files beside the store from being read as sessions.
 */
export function buildRemoteProbeScript(): string {
	return [`printf '%s\\n' "$HOME"`, `d="$HOME/${SESSIONS_SUBPATH}"`, `[ -d "$d" ] && { printf 'CLINE=1\\n'; ls -1p "$d"; }`].join("\n");
}

/** The probe's stdout, split into home / availability / ids. Pure, so both the bridge and tests drive it. */
export function parseRemoteProbe(stdout: string): RemoteProbe {
	const lines = stdout.split("\n");
	const home = (lines[0] ?? "").trim();
	const markerAt = lines.indexOf("CLINE=1");
	// No marker means no store; an empty home means the shell could not say where it is, and every
	// path this module builds would be relative to nothing. Both answer "not available" alike.
	if (markerAt < 0 || home.length === 0) {
		return { home, available: false, sessionIds: [] };
	}
	const sessionIds: string[] = [];
	for (const line of lines.slice(markerAt + 1)) {
		const entry = line.trim();
		if (!entry.endsWith("/")) {
			continue;
		}
		const id = entry.slice(0, -1);
		if (!SESSION_ID_PATTERN.test(id)) {
			continue;
		}
		sessionIds.push(id);
	}
	return { home, available: true, sessionIds };
}

/**
 * One exec that fetches every listed manifest, each behind its marker line and capped by `head -c`.
 * A manifest that will not arrive (deleted since the probe, unreadable) simply does not appear in the
 * parse — the listing shows what came back rather than failing whole.
 */
export function buildRemoteManifestFetchScript(home: string, sessionIds: readonly string[]): string {
	const sessionsDir = remoteSessionsPath(home);
	const lines: string[] = [];
	for (const id of sessionIds) {
		lines.push(`echo ${FETCH_MARKER} ${id}`);
		lines.push(`head -c ${MANIFEST_MAX_BYTES} ${shq(`${sessionsDir}/${id}/${id}.json`)}`);
		// A newline of its own, so a manifest without a trailing one cannot run into the next marker.
		lines.push("echo");
	}
	return lines.join("\n");
}

/** Splits a fetch script's stdout back into per-session manifest text. */
export function parseRemoteManifests(stdout: string): Map<string, string> {
	const found = new Map<string, string>();
	const marker = `${FETCH_MARKER} `;
	let currentId: string | null = null;
	let chunks: string[] = [];
	const flush = (): void => {
		if (currentId !== null) {
			found.set(currentId, chunks.join("\n"));
		}
	};
	for (const line of stdout.split("\n")) {
		if (line.startsWith(marker)) {
			flush();
			currentId = line.slice(marker.length).trim();
			chunks = [];
			continue;
		}
		if (currentId !== null) {
			chunks.push(line);
		}
	}
	flush();
	return found;
}

/**
 * Maps one manifest to the history record the list renders, or `undefined` when it cannot be one:
 * unparseable text (truncated at the fetch budget), or a manifest with no start time to sort and show
 * by. The `executionTarget` tag is what marks the row's origin — the webview badges cloud sessions the
 * same way, and the import path relies on the tag to tell a copied conversation from one the phone ran
 * itself.
 */
export function manifestToRecord(sessionId: string, raw: string): HostSessionHistoryRecord | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return undefined;
	}
	const manifest = parsed as Record<string, unknown>;
	const startedAt = typeof manifest.started_at === "string" && manifest.started_at.length > 0 ? manifest.started_at : null;
	if (!startedAt || Number.isNaN(Date.parse(startedAt))) {
		return undefined;
	}
	const endedAt = typeof manifest.ended_at === "string" && manifest.ended_at.length > 0 ? manifest.ended_at : null;
	const metadata: Record<string, unknown> = {
		...(typeof manifest.metadata === "object" && manifest.metadata !== null && !Array.isArray(manifest.metadata)
			? (manifest.metadata as Record<string, unknown>)
			: {}),
		executionTarget: "remote",
	};
	// Subagent runs live beside their roots in the same store. The manifest's own fields say which is
	// which — no id grammar is parsed — and `queryHistory` drops a flagged record like it drops local ones.
	const parentSessionId =
		typeof manifest.parent_session_id === "string" && manifest.parent_session_id.length > 0
			? manifest.parent_session_id
			: null;
	return {
		sessionId,
		prompt: typeof manifest.prompt === "string" ? manifest.prompt : null,
		cwd: typeof manifest.cwd === "string" ? manifest.cwd : null,
		workspaceRoot: typeof manifest.workspace_root === "string" ? manifest.workspace_root : null,
		model: typeof manifest.model === "string" ? manifest.model : null,
		provider: typeof manifest.provider === "string" ? manifest.provider : null,
		startedAt,
		updatedAt: endedAt ?? startedAt,
		endedAt,
		isSubagent: manifest.is_subagent === true || parentSessionId !== null,
		metadata,
	};
}

/** The epoch milliseconds baked into the session id — the same recency token the SDK's own listing sorts by. */
function recencyToken(sessionId: string): number {
	let newest = 0;
	for (const match of sessionId.matchAll(/\d{13,}/g)) {
		newest = Math.max(newest, Number(match[0]));
	}
	return newest;
}

/** The store's absolute path on the target, with no trailing slash to concatenate onto. */
function remoteSessionsPath(home: string): string {
	const trimmed = home.replace(/\/+$/, "");
	return `${trimmed}/${SESSIONS_SUBPATH}`;
}

function isValidSessionId(sessionId: string): boolean {
	return typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId);
}

/** FNV-1a: enough to notice a changed file, cheap enough to run over a transcript on every settled turn. */
function hashBytes(bytes: Uint8Array): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < bytes.length; index += 1) {
		hash ^= bytes[index] as number;
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function decodeUtf8(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("utf8");
}

function encodeUtf8(text: string): Uint8Array {
	return new Uint8Array(Buffer.from(text, "utf8"));
}

/** The fingerprint of one local state: manifest size:hash, then messages size:hash (`-` when absent). */
function fingerprintOf(manifestBytes: Uint8Array, messagesBytes: Uint8Array | null): string {
	return `${manifestBytes.byteLength}:${hashBytes(manifestBytes)}#${
		messagesBytes ? `${messagesBytes.byteLength}:${hashBytes(messagesBytes)}` : "-"
	}`;
}

/**
 * The fingerprint of whatever is on disk now, or `null` when the local copy cannot be read — a
 * fingerprint is a claim about the bytes, and unreadable bytes support no claim.
 */
function fingerprintFiles(localDir: string, sessionId: string): string | null {
	let manifestBytes: Uint8Array;
	try {
		manifestBytes = readFileSync(join(localDir, `${sessionId}.json`));
	}
	catch {
		return null;
	}
	const messagesPath = join(localDir, `${sessionId}.messages.json`);
	if (!existsSync(messagesPath)) {
		return fingerprintOf(manifestBytes, null);
	}
	try {
		return fingerprintOf(manifestBytes, readFileSync(messagesPath));
	}
	catch {
		// The messages file is the conversation: it exists but cannot be read, so what is on disk is
		// not a state the target could be said to hold.
		return null;
	}
}

/**
 * What the target last confirmed holding, for one session — the mirror's memory, on disk.
 *
 * This used to live in the bridge closure, and a closure dies with the process: an app killed
 * between a failed mirror and the next open lost the only evidence that the phone's copy was ahead
 * of the target's, and the re-fetch on open then overwrote the sole holder of the turn. The marker
 * lives inside the session's own directory (`<id>.sync.json`), so it survives the app's process,
 * travels with the session's files, and is removed with them when the session is deleted. Nothing
 * that reads the session store looks at it: manifests and messages are addressed by name, and
 * session discovery lists directories.
 */
interface SyncMarker {
	/** Fingerprint of the local state the target is confirmed to hold; `null` when nothing ever got through. */
	fingerprint: string | null;
	/** True when the local copy holds state the target never received: a mirror was tried and failed. */
	pending: boolean;
	/** When the marker was last written — for debugging a mark that never cleared. */
	updatedAt: number;
}

/** `null`: no marker. `"corrupt"`: one that cannot be parsed — assume the worst, never silently clean. */
type MarkerRead = SyncMarker | "corrupt" | null;

function syncMarkerPath(sessionsDir: string, sessionId: string): string {
	return join(sessionsDir, sessionId, `${sessionId}.sync.json`);
}

function readSyncMarker(path: string): MarkerRead {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	}
	catch {
		// Absent, or a directory where a file should be: "never written" either way.
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return "corrupt";
		}
		const pending = parsed.pending;
		if (pending !== true && pending !== false) {
			return "corrupt";
		}
		return {
			fingerprint: typeof parsed.fingerprint === "string" ? parsed.fingerprint : null,
			pending,
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
		};
	}
	catch {
		return "corrupt";
	}
}

function writeSyncMarker(
	path: string,
	marker: { fingerprint: string | null; pending: boolean },
	log?: (message: string) => void,
): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ version: 1, ...marker, updatedAt: Date.now() }, null, 2), "utf8");
	}
	catch (error) {
		// A mark that cannot be written is the safety net failing to attach, not the session failing:
		// say so loudly. The fingerprint comparison still needs no marker to tell a changed local copy
		// from the confirmed one, so the next open keeps its guard either way.
		log?.(`writing the sync marker for ${path} failed: ${String(error)}`);
	}
}

/**
 * What the phone's local copy of a session is, judged against the marker — the verdict the history
 * service acts on before it decides whether the target's copy may overwrite this one.
 *
 * - `absent` — no local copy; there is nothing to protect and nothing to mirror.
 * - `confirmed` — the files still hash to what the target last confirmed receiving, or no marker was
 *   ever written (a pure working copy of the target, or imported before the marker existed): the
 *   target's copy is the fresher one, and the open re-fetches as usual.
 * - `pending` — a mirror was tried and failed: the local copy holds a turn the target never got.
 * - `diverged` — the files changed since the last confirmed state with no mirror confirmed after:
 *   the process died mid-mirror, or the runtime persisted while one was in flight. The in-memory
 *   marks this replaced could not see that case — the verdict died with them.
 * - `corrupt-marker` — the marker cannot be parsed: assume the worst rather than trust a stale
 *   target copy over an unverifiable local one.
 */
type LocalSyncState =
	| { kind: "absent" }
	| { kind: "confirmed" }
	| { kind: "pending" }
	| { kind: "diverged" }
	| { kind: "corrupt-marker" };

function localSyncState(clineDir: string, sessionId: string): LocalSyncState {
	const sessionsDir = sessionsDirFor(clineDir);
	const localDir = join(sessionsDir, sessionId);
	if (!existsSync(join(localDir, `${sessionId}.json`))) {
		return { kind: "absent" };
	}
	const marker = readSyncMarker(syncMarkerPath(sessionsDir, sessionId));
	if (marker === "corrupt") {
		return { kind: "corrupt-marker" };
	}
	if (marker?.pending === true) {
		return { kind: "pending" };
	}
	if (!marker) {
		return { kind: "confirmed" };
	}
	const fingerprint = fingerprintFiles(localDir, sessionId);
	if (fingerprint === null) {
		// A marked session whose files cannot be read: unconfirmable, so untrusted.
		return { kind: "diverged" };
	}
	return fingerprint === marker.fingerprint ? { kind: "confirmed" } : { kind: "diverged" };
}

function isUnconfirmed(state: LocalSyncState): boolean {
	return state.kind === "pending" || state.kind === "diverged" || state.kind === "corrupt-marker";
}

export function createRemoteSessionBridge(deps: RemoteSessionBridgeDeps): RemoteSessionBridge {
	/** Said once per workspace: the target has no install, and one does not appear mid-session. */
	let saidNoRemoteCline = false;
	/**
	 * One mirror at a time per session. Two settled turns can ask for a mirror while the first is
	 * still writing over SSH; interleaved writes would let the target end up holding an older state
	 * than the marker claims — the exact class of loss this module exists to prevent. The chain is
	 * dropped when it settles, so the map never accumulates ids this phone has mirrored in the past.
	 */
	const mirrorQueues = new Map<string, Promise<void>>();

	const currentBackend = (): RemoteSessionsBackend | null => {
		try {
			return deps.backend();
		}
		catch {
			return null;
		}
	};

	const probe = async (): Promise<RemoteProbe & { failed: boolean }> => {
		const backend = currentBackend();
		if (!backend) {
			return { home: "", available: false, sessionIds: [], failed: true };
		}
		try {
			const outcome = await backend.exec({ command: buildRemoteProbeScript(), timeoutMs: PROBE_TIMEOUT_MS });
			return { ...parseRemoteProbe(outcome.stdout ?? ""), failed: false };
		}
		catch (error) {
			deps.log?.(`probing the execution target for a Cline install failed: ${String(error)}`);
			return { home: "", available: false, sessionIds: [], failed: true };
		}
	};

	/**
	 * Record that the local copy holds state the target never received. The last confirmed fingerprint
	 * is kept — it is what the target *does* hold — and the pending flag is what the next open acts
	 * on: serve the local copy instead of overwriting it, and retry the push that did not get through.
	 */
	const markPending = (clineDir: string, sessionId: string, reason: string): void => {
		const markerPath = syncMarkerPath(sessionsDirFor(clineDir), sessionId);
		const existing = readSyncMarker(markerPath);
		writeSyncMarker(
			markerPath,
			{ fingerprint: existing !== null && existing !== "corrupt" ? existing.fingerprint : null, pending: true },
			deps.log,
		);
		deps.log?.(`session ${sessionId} has unmirrored changes (${reason}); opening it serves the local copy`);
	};

	const list = async (): Promise<HostSessionHistoryRecord[] | null> => {
		const probed = await probe();
		if (probed.failed) {
			// Unreachable — answered distinctly from "no sessions" so the history evicts its cached
			// listing now instead of serving rows the target may no longer hold until the TTL expires.
			return null;
		}
		if (!probed.available) {
			if (!saidNoRemoteCline) {
				saidNoRemoteCline = true;
				deps.log?.("the execution target has no Cline install; its sessions are not listed");
			}
			return [];
		}
		// Newest first, so the cap trims the oldest conversations — and the same order the fetch script
		// reads them in, which keeps the listing's cost proportional to what the user is likely to open.
		const ordered = [...probed.sessionIds].sort(
			(left, right) => recencyToken(right) - recencyToken(left) || right.localeCompare(left),
		);
		const capped = ordered.slice(0, LIST_LIMIT);
		if (capped.length === 0) {
			return [];
		}
		const backend = currentBackend();
		if (!backend) {
			// The probe answered a moment ago and the transport is already gone: same as unreachable.
			return null;
		}
		let stdout = "";
		try {
			const outcome = await backend.exec({
				command: buildRemoteManifestFetchScript(probed.home, capped),
				timeoutMs: LIST_TIMEOUT_MS,
			});
			stdout = outcome.stdout ?? "";
			if (outcome.truncated === true) {
				deps.log?.("the remote session listing was cut at the output budget; showing what arrived");
			}
		}
		catch (error) {
			deps.log?.(`reading the target's session manifests failed: ${String(error)}`);
			return null;
		}
		const manifests = parseRemoteManifests(stdout);
		const records: HostSessionHistoryRecord[] = [];
		for (const id of capped) {
			const raw = manifests.get(id);
			if (raw === undefined) {
				continue;
			}
			const record = manifestToRecord(id, raw);
			if (record) {
				records.push(record);
			}
		}
		return records;
	};

	const importSession = async (sessionId: string): Promise<boolean> => {
		if (!isValidSessionId(sessionId)) {
			return false;
		}
		const clineDir = (deps.clineDir?.() ?? defaultClineDir())?.trim();
		if (!clineDir) {
			deps.log?.("cannot import a remote session: this host has no CLINE_DIR to write into");
			return false;
		}
		// Before anything touches the phone's copy: if the local files hold state the target never
		// confirmed receiving, the re-fetch would overwrite the only holder of it — the turn the user
		// loses when a mirror fails and the app is killed before the next one lands. The history
		// service checks `hasUnmirroredChanges` before it calls; this is the same verdict at the
		// door, for callers that import without asking (favoriting a session, for instance).
		const state = localSyncState(clineDir, sessionId);
		if (isUnconfirmed(state)) {
			if (state.kind === "corrupt-marker") {
				// Rewrite the unreadable marker as a pending one: the retry on open then pushes the
				// local copy and records a fresh fingerprint, and the session is whole again.
				markPending(clineDir, sessionId, "its sync marker could not be read");
			}
			deps.log?.(`refusing to overwrite the phone's unconfirmed copy of session ${sessionId} with the target's older state`);
			return false;
		}
		const probed = await probe();
		if (!probed.available || probed.home.length === 0) {
			return false;
		}
		const backend = currentBackend();
		if (!backend?.readBytes) {
			deps.log?.("cannot import a remote session: this target cannot read files");
			return false;
		}
		const remoteDir = `${remoteSessionsPath(probed.home)}/${sessionId}`;
		let manifestBytes: Uint8Array;
		try {
			manifestBytes = await backend.readBytes(`${remoteDir}/${sessionId}.json`, MANIFEST_MAX_BYTES);
		}
		catch (error) {
			deps.log?.(`importing remote session ${sessionId} failed: ${String(error)}`);
			return false;
		}
		let manifest: Record<string, unknown>;
		try {
			manifest = JSON.parse(decodeUtf8(manifestBytes)) as Record<string, unknown>;
			if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
				throw new Error("not a manifest");
			}
		}
		catch {
			deps.log?.(`importing remote session ${sessionId} failed: its manifest does not parse`);
			return false;
		}
		// The messages file is the conversation; the manifest alone is a record without one. A session
		// with neither is not worth fetching — one with only a manifest still is: the row lists from
		// the target's own store and the chat opens empty rather than missing.
		let messages: Uint8Array | null = null;
		try {
			messages = await backend.readBytes(`${remoteDir}/${sessionId}.messages.json`, IMPORT_MAX_BYTES);
		}
		catch {
			messages = null;
		}
		// The compaction sidecar the manifest names travels with it, or a conversation resumed on the
		// phone would drop the working context the target's compaction produced.
		const compactionRemote =
			typeof manifest.compaction_path === "string" && manifest.compaction_path.length > 0
				? manifest.compaction_path
				: null;
		let compaction: Uint8Array | null = null;
		if (compactionRemote) {
			try {
				compaction = await backend.readBytes(compactionRemote, IMPORT_MAX_BYTES);
			}
			catch {
				compaction = null;
			}
		}

		const localDir = join(sessionsDirFor(clineDir), sessionId);
		mkdirSync(localDir, { recursive: true });
		// Path fields name the machine that wrote them; here they must name this one.
		const localManifest: Record<string, unknown> = { ...manifest };
		const localMessagesPath = messages ? join(localDir, `${sessionId}.messages.json`) : null;
		if (typeof localManifest.messages_path === "string") {
			localManifest.messages_path = localMessagesPath ?? "";
		}
		let localCompactionPath: string | null = null;
		if (compaction && compactionRemote) {
			localCompactionPath = join(localDir, basename(compactionRemote));
			localManifest.compaction_path = localCompactionPath;
		}
		else if (typeof localManifest.compaction_path === "string") {
			localManifest.compaction_path = "";
		}
		const manifestText = `${JSON.stringify(localManifest, null, 2)}\n`;
		writeFileSync(join(localDir, `${sessionId}.json`), manifestText, "utf8");
		if (messages) {
			writeFileSync(join(localDir, `${sessionId}.messages.json`), messages);
		}
		if (compaction && localCompactionPath) {
			writeFileSync(localCompactionPath, compaction);
		}
		// The target just sent exactly these bytes, so the copy is a confirmed state: record the
		// fingerprint, and the next open re-fetches instead of treating the copy as diverged.
		writeSyncMarker(
			syncMarkerPath(sessionsDirFor(clineDir), sessionId),
			{ fingerprint: fingerprintOf(encodeUtf8(manifestText), messages), pending: false },
			deps.log,
		);
		// No store row is written: this phone's runtime lists sessions from its own database, and an
		// import that inserted a row would make the conversation a phone task — listed unbadged, opened
		// without a re-fetch, frozen at whatever the target's store said when the copy landed. The files
		// above are a working copy for the transcript read and the resume start, and the next open
		// overwrites them. (On a file-backend host the row would land in `sessions.index.json`; it is an
		// orphan on a SQLite-backed one either way, and the history lists this session from the target.)
		deps.log?.(`imported remote session ${sessionId} as a working copy; its row keeps listing from the target`);
		return true;
	};

	/**
	 * Mirror the phone's copy of a session back to the target after a turn settles. Serialized per
	 * session (see `mirrorQueues`), and never throws: the caller mirrors after a settled turn, where
	 * an exception would surface as a task error. Every failure path leaves a pending marker on
	 * disk — that mark, not a memory of it, is what keeps the next open from overwriting the only
	 * holder of the turn.
	 */
	const syncAfterTurn = async (sessionId: string): Promise<void> => {
		const previous = mirrorQueues.get(sessionId) ?? Promise.resolve();
		const queued = previous.catch(() => undefined).then(() => syncAfterTurnInner(sessionId));
		let tracked: Promise<void> = queued.catch(() => undefined);
		tracked = tracked.then(() => {
			if (mirrorQueues.get(sessionId) === tracked) {
				mirrorQueues.delete(sessionId);
			}
		});
		mirrorQueues.set(sessionId, tracked);
		return queued;
	};

	const syncAfterTurnInner = async (sessionId: string): Promise<void> => {
		if (!isValidSessionId(sessionId)) {
			return;
		}
		if (saidNoRemoteCline) {
			// Probed already, and the answer does not change mid-workspace: the target has no install to
			// receive this, and re-probing every settled turn would spend an exec to relearn that.
			return;
		}
		const clineDir = (deps.clineDir?.() ?? defaultClineDir())?.trim();
		if (!clineDir) {
			return;
		}
		const backend = currentBackend();
		if (!backend?.writeBytes) {
			return;
		}
		const sessionsDir = sessionsDirFor(clineDir);
		const localDir = join(sessionsDir, sessionId);
		const localManifestPath = join(localDir, `${sessionId}.json`);
		if (!existsSync(localManifestPath)) {
			return; // Nothing on the phone to mirror — the conversation never ran here.
		}
		let manifestBytes: Uint8Array;
		try {
			manifestBytes = readFileSync(localManifestPath);
		}
		catch {
			// Exists but unreadable: the mirror cannot be built, and what is here is not the target's.
			markPending(clineDir, sessionId, "its manifest cannot be read");
			return;
		}
		let messagesBytes: Uint8Array | null = null;
		const localMessagesPath = join(localDir, `${sessionId}.messages.json`);
		if (existsSync(localMessagesPath)) {
			try {
				messagesBytes = readFileSync(localMessagesPath);
			}
			catch {
				// The messages file is the conversation. Mirroring without it would write a manifest
				// claiming the session has none — a read failure here is a mirror failure, not a
				// reason to tell the target the conversation is empty.
				markPending(clineDir, sessionId, "its messages file cannot be read");
				return;
			}
		}
		const fingerprint = fingerprintOf(manifestBytes, messagesBytes);
		const markerPath = syncMarkerPath(sessionsDir, sessionId);
		const marker = readSyncMarker(markerPath);
		if (marker !== null && marker !== "corrupt" && marker.pending !== true && marker.fingerprint === fingerprint) {
			return; // This turn changed nothing the target would care about.
		}
		const probed = await probe();
		if (!probed.available || probed.home.length === 0) {
			if (probed.failed) {
				// The turn settled while the target could not be reached: until a later mirror gets
				// through, the local copy is the only holder of this turn.
				markPending(clineDir, sessionId, "the execution target could not be reached");
			}
			if (!probed.failed && !saidNoRemoteCline) {
				saidNoRemoteCline = true;
				deps.log?.("the execution target has no Cline install; sessions stay on this device");
			}
			return;
		}
		let manifest: Record<string, unknown>;
		try {
			manifest = JSON.parse(decodeUtf8(manifestBytes)) as Record<string, unknown>;
			if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
				throw new Error("not a manifest");
			}
		}
		catch {
			markPending(clineDir, sessionId, "its manifest does not parse");
			deps.log?.(`mirroring session ${sessionId} failed: its manifest does not parse`);
			return;
		}
		const remoteDir = `${remoteSessionsPath(probed.home)}/${sessionId}`;
		// The manifest's path fields name the machine that wrote them; on the target they must name the
		// target. The sidecar it references travels along, so the mirror is a whole session, not a pointer
		// to a file the target never had.
		if (typeof manifest.messages_path === "string") {
			manifest.messages_path = messagesBytes ? `${remoteDir}/${sessionId}.messages.json` : "";
		}
		const compactionRemote =
			typeof manifest.compaction_path === "string" && manifest.compaction_path.length > 0
				? manifest.compaction_path
				: null;
		let compaction: Uint8Array | null = null;
		if (compactionRemote) {
			try {
				compaction = readFileSync(compactionRemote);
			}
			catch {
				compaction = null;
			}
			manifest.compaction_path = `${remoteDir}/${basename(compactionRemote)}`;
		}
		try {
			if (messagesBytes) {
				await backend.writeBytes(`${remoteDir}/${sessionId}.messages.json`, new Uint8Array(messagesBytes));
			}
			if (compaction && compactionRemote) {
				await backend.writeBytes(`${remoteDir}/${basename(compactionRemote)}`, new Uint8Array(compaction));
			}
			await backend.writeBytes(`${remoteDir}/${sessionId}.json`, encodeUtf8(`${JSON.stringify(manifest, null, 2)}\n`));
		}
		catch (error) {
			markPending(clineDir, sessionId, `the write failed: ${String(error)}`);
			return;
		}
		// The runtime can persist while the write is in flight — the manifest's own status flip, or a
		// follow-up turn's messages landing between the read above and this re-read. If the files
		// moved during the mirror, the target holds an older state than this phone does, and
		// recording the pushed fingerprint as confirmed would hide that: mark the difference pending
		// instead, and the next open serves the local copy and retries the push.
		const afterWrite = fingerprintFiles(localDir, sessionId);
		if (afterWrite !== null && afterWrite !== fingerprint) {
			markPending(clineDir, sessionId, "the session changed while it was being mirrored");
			return;
		}
		writeSyncMarker(markerPath, { fingerprint, pending: false }, deps.log);
		deps.log?.(`mirrored session ${sessionId} to the execution target`);
	};

	const deleteRemote = async (sessionIds: readonly string[]): Promise<void> => {
		const valid = sessionIds.filter(isValidSessionId);
		if (valid.length === 0) {
			return;
		}
		// The conversation is off history on both sides by now: a marker for a deleted id would only
		// misdirect a later mirror. Deleting the session normally removed its directory — the marker
		// included — but that delete is best-effort and the target-only case never had a copy to
		// delete; unlink whatever is left, silently.
		const clineDir = (deps.clineDir?.() ?? defaultClineDir())?.trim();
		if (clineDir) {
			const sessionsDir = sessionsDirFor(clineDir);
			for (const id of valid) {
				try {
					rmSync(syncMarkerPath(sessionsDir, id), { force: true });
				}
				catch {
					// Best effort: the marker dies with the session directory in the normal case.
				}
			}
		}
		const backend = currentBackend();
		if (!backend) {
			return;
		}
		// `rm -f` under `$HOME`: no probe needed — a target with no install answers success, and the
		// shell expands the home exactly the way the probe does — and one exec for every id, because the
		// command channel serialises and batching is the difference between one round trip and twenty.
		// The compaction sidecar's name is the manifest's to choose, so the conventional one is covered;
		// `rm -f` ignores whatever the store does not hold.
		const lines = valid.map((id) => {
			const dir = `$HOME/${SESSIONS_SUBPATH}/${id}`;
			return `rm -f "${dir}/${id}.json" "${dir}/${id}.messages.json" "${dir}/${id}.compaction.json"`;
		});
		try {
			await backend.exec({ command: lines.join("\n"), timeoutMs: PROBE_TIMEOUT_MS });
		}
		catch (error) {
			deps.log?.(`removing the execution target's copies of ${valid.length} session(s) failed: ${String(error)}`);
		}
	};

	return {
		list,
		importSession,
		syncAfterTurn,
		hasUnmirroredChanges: (sessionId: string): boolean => {
			if (!isValidSessionId(sessionId)) {
				return false;
			}
			const clineDir = (deps.clineDir?.() ?? defaultClineDir())?.trim();
			if (!clineDir) {
				return false; // No store to check: same as no local copy to protect.
			}
			return isUnconfirmed(localSyncState(clineDir, sessionId));
		},
		deleteRemote,
	};
}
