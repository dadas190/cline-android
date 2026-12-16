/**
 * The execution target's own Cline install, as a session source.
 *
 * A workspace on another machine (SSH, or a distro beside the phone) can have Cline installed there
 * too — the desktop extension, the CLI — and every conversation it has ever had sits in that machine's
 * `<home>/.cline/data/sessions`. This module reads that store from across the transport so the phone can
 * list those conversations beside its own, fetch one as a working copy every time the user opens it, and
 * write the phone's copy back after a turn settles: the target's copy stays the fresher one and the
 * history row keeps pointing at it. An import writes no store row of its own — a conversation the phone
 * only ever opened is not a phone task — and a target that cannot be reached answers no listing at all,
 * so its rows leave the history the moment the connection goes away.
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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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
	 * copy never becomes a phone-local task. True when it landed.
	 */
	importSession(sessionId: string): Promise<boolean>;
	/** Mirror the phone's copy of a session back to the target after a turn settles. Never throws. */
	syncAfterTurn(sessionId: string): Promise<void>;
	/**
	 * True when the phone's local copy holds state the target never received — a mirror that failed,
	 * most likely because the target was unreachable when the turn settled. While true, opening the
	 * session must serve the local copy: re-fetching would overwrite the only holder of that work
	 * with the target's older state.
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

export function createRemoteSessionBridge(deps: RemoteSessionBridgeDeps): RemoteSessionBridge {
	/** Fingerprints of what was last mirrored per session, so an unchanged turn costs no exec. */
	const mirrored = new Map<string, string>();
	/**
	 * Sessions whose local state the target never received — a mirror that failed while the target was
	 * unreachable, most often. The history service checks this before re-fetching on open: the local
	 * copy is then the only holder of turns that exist, and overwriting it with the target's older
	 * state would lose them. Cleared by the mirror that finally gets through, or by deleting the
	 * conversation.
	 */
	const unmirrored = new Set<string>();
	/** Said once per workspace: the target has no install, and one does not appear mid-session. */
	let saidNoRemoteCline = false;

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
		writeFileSync(join(localDir, `${sessionId}.json`), `${JSON.stringify(localManifest, null, 2)}\n`, "utf8");
		if (messages) {
			writeFileSync(join(localDir, `${sessionId}.messages.json`), messages);
		}
		if (compaction && localCompactionPath) {
			writeFileSync(localCompactionPath, compaction);
		}
		// No store row is written: this phone's runtime lists sessions from its own database, and an
		// import that inserted a row would make the conversation a phone task — listed unbadged, opened
		// without a re-fetch, frozen at whatever the target's store said when the copy landed. The files
		// above are a working copy for the transcript read and the resume start, and the next open
		// overwrites them. (On a file-backend host the row would land in `sessions.index.json`; it is an
		// orphan on a SQLite-backed one either way, and the history lists this session from the target.)
		deps.log?.(`imported remote session ${sessionId} as a working copy; its row keeps listing from the target`);
		return true;
	};

	const syncAfterTurn = async (sessionId: string): Promise<void> => {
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
		const localDir = join(sessionsDirFor(clineDir), sessionId);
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
			unmirrored.add(sessionId);
			return;
		}
		let messagesBytes: Uint8Array | null = null;
		const localMessagesPath = join(localDir, `${sessionId}.messages.json`);
		if (existsSync(localMessagesPath)) {
			try {
				messagesBytes = readFileSync(localMessagesPath);
			}
			catch {
				messagesBytes = null;
			}
		}
		const fingerprint = `${manifestBytes.byteLength}:${hashBytes(manifestBytes)}#${
			messagesBytes ? `${messagesBytes.byteLength}:${hashBytes(messagesBytes)}` : "-"
		}`;
		if (mirrored.get(sessionId) === fingerprint) {
			return; // This turn changed nothing the target would care about.
		}
		const probed = await probe();
		if (!probed.available || probed.home.length === 0) {
			if (probed.failed) {
				// The turn settled while the target could not be reached: until a later mirror gets
				// through, the local copy is the only holder of this turn.
				unmirrored.add(sessionId);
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
			unmirrored.add(sessionId);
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
			mirrored.set(sessionId, fingerprint);
			unmirrored.delete(sessionId);
			deps.log?.(`mirrored session ${sessionId} to the execution target`);
		}
		catch (error) {
			unmirrored.add(sessionId);
			deps.log?.(`mirroring session ${sessionId} to the execution target failed: ${String(error)}`);
		}
	};

	const deleteRemote = async (sessionIds: readonly string[]): Promise<void> => {
		const valid = sessionIds.filter(isValidSessionId);
		if (valid.length === 0) {
			return;
		}
		// The conversation is off history on both sides by now: a pending mark or a stale fingerprint
		// for a deleted id would only misdirect a later open or a later mirror.
		for (const id of valid) {
			unmirrored.delete(id);
			mirrored.delete(id);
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
		hasUnmirroredChanges: (sessionId: string) => unmirrored.has(sessionId),
		deleteRemote,
	};
}
