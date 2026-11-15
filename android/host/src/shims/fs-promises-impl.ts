/**
 * The promise half of `node:fs`, rebuilt on top of the synchronous API for the Android Javet runtime.
 *
 * libuv's thread pool never runs in this build — the same reason `setTimeout` needed a JS queue driven by
 * Kotlin (`android/app/src/main/assets/host/boot.js`) — so every promise-returning fs call hangs forever: no
 * result, no rejection, no timeout. Most of the SDK reads and writes through `node:fs/promises`, so a session
 * start stalls before it ever reaches the network. The synchronous API does work, because it finishes inside
 * the call instead of waiting for the loop.
 *
 * Each `*Sync` export therefore gets a promise-returning twin that resolves as soon as the sync call returns.
 * Blocking is acceptable here: this runtime is single-threaded and Kotlin drives it tick by tick, so nothing
 * else could make progress during the write anyway. APIs that genuinely need the loop (`watch`) throw with an
 * explanation rather than hanging silently.
 *
 * `esbuild.mjs`'s `fsPromisesShim` plugin points `node:fs/promises` (and `fs/promises`) at `fs-promises.ts`,
 * which re-exports this — and deliberately leaves *this* file's own `node:fs` import alone, because the sync
 * half has to stay the real builtin.
 */

import * as syncFs from "node:fs";

type FsFunction = (...args: never[]) => unknown;
type FsModule = Record<string, unknown>;

const source = syncFs as unknown as FsModule;

/** Wrap a synchronous call so it satisfies an `await`, keeping callback style working too. */
function asPromise(fn: FsFunction): FsFunction {
	return ((...args: unknown[]) => {
		const last = args.length > 0 ? args[args.length - 1] : undefined;
		if (typeof last === "function") {
			const done = last as (error: unknown, value?: unknown) => void;
			try {
				done(null, (fn as (...a: unknown[]) => unknown)(...args.slice(0, -1)));
			} catch (error) {
				done(error);
			}
			return undefined;
		}
		try {
			return Promise.resolve((fn as (...a: unknown[]) => unknown)(...args));
		} catch (error) {
			return Promise.reject(error);
		}
	}) as FsFunction;
}

function unsupported(name: string): FsFunction {
	return (() => {
		throw new Error(`fs.promises.${name} needs the libuv event loop, which this Android runtime does not pump`);
	}) as FsFunction;
}

/**
 * Run `task`, delivering through a trailing callback when the caller passed one.
 *
 * The remote-fallback overrides below cannot reuse `asPromise` because their fallback is genuinely async (a command
 * round trip), while `asPromise` only wraps a sync call — and dropping the callback form would break callers that pass
 * one, which is how some SDK code reaches these functions.
 */
function maybeCallback(args: unknown[], task: () => Promise<unknown>): unknown {
	const last = args.length > 0 ? args[args.length - 1] : undefined;
	if (typeof last !== "function") {
		return task();
	}
	const done = last as (error: unknown, value?: unknown) => void;
	task().then(
		(value) => done(null, value),
		(error) => done(error),
	);
	return undefined;
}

/* ---------------------------------------------------------------- remote workspace reads

 * The default workspace lives inside Termux's app-private home (`/data/data/com.termux/files/home/...`), which belongs
 * to *another UID*. Every open from this process fails there — so `.clinerules`, skills, workflows and `AGENTS.md` were
 * all discovered as "not present" and silently ignored, with nothing in the log to say why.
 *
 * The host can read those paths: it runs commands inside Termux. So a reader can be installed here and consulted when
 * the local open fails — but only under roots the host explicitly declares, so a typo in `CLINE_DIR` cannot turn into
 * a shell round trip, and nothing outside the workspace changes behaviour.
 */

/**
 * What the target reports about a path: its kind, plus size and mtime when the target could supply them.
 *
 * `size` and `mtimeMs` are optional because they come from a best-effort shell probe (`wc -c`, `stat -c %Y`) rather than
 * a syscall; a target without those tools leaves them out and the Stats-shaped result reports 0, meaning "unknown", which
 * is what callers of a stat already have to tolerate. Kind is always known — it decides whether a path exists at all.
 */
export interface RemoteKind {
	isDirectory: boolean;
	isFile: boolean;
	size?: number;
	mtimeMs?: number;
}

/** Reads a path through the execution target. `null` means "not there", not "unreadable". */
export interface RemoteFsReader {
	/** UTF-8 contents of a file, or null when it is not a readable file in the target. */
	readFile(path: string): Promise<string | null>;
	/**
	 * File contents as base64, or null when the target has no such file or could not deliver all of it. Optional, and
	 * preferred whenever the caller wants bytes rather than text: `readFile` carries bytes through a channel that decodes
	 * UTF-8, so a PNG arriving that way is already mangled before this process sees it. Base64 keeps the round trip
	 * byte-exact; decoding happens here, where `Buffer` is guaranteed.
	 */
	readFileBase64?(path: string): Promise<string | null>;
	/** Direct children of a directory, or null when it is not a directory in the target. */
	readdir(path: string): Promise<Array<{ name: string; isDirectory: boolean }> | null>;
	/** What kind of thing a path is (and its size/mtime if known), or null when the target has no such path. */
	stat?(path: string): Promise<RemoteKind | null>;
	/**
	 * The same three answers without a promise, for `node:fs`'s synchronous API (`existsSync`, `readFileSync`,
	 * `readdirSync`), which the SDK also uses — see `shims/fs.ts`. Optional because it needs a different transport on
	 * the host side (a call that blocks until the target answers); without it, sync calls behave exactly as they did.
	 */
	sync?: RemoteFsReaderSync;
}

/**
 * The synchronous twin of `RemoteFsReader`. Each call costs one round trip to the execution target with this process's
 * main loop parked inside it, so implementations must stay read-only and small — a stat, a modest file, one directory.
 */
export interface RemoteFsReaderSync {
	/** UTF-8 contents, or null when the target cannot read it as a file. */
	readFileSync(path: string): string | null;
	/** Base64 contents, byte-exact, or null when the target has no such file or had to truncate. See `readFileBase64`. */
	readFileSyncBase64?(path: string): string | null;
	/** Direct children, or null when the target has no such directory. */
	readdirSync(path: string): Array<{ name: string; isDirectory: boolean }> | null;
	/** What kind of thing a path is, or null when the target has no such path. Must be able to tell "missing" from "here". */
	statSync(path: string): RemoteKind | null;
}

interface RemoteFsBinding {
	reader: RemoteFsReader;
	roots: string[];
	log?: (message: string) => void;
	/**
	 * What this installation has already reported, so a rules directory read on every turn — or a model retrying a blocked
	 * write five times — does not repeat itself in logcat. Per binding rather than module-global: installing a reader is a
	 * fresh start (and the tests install one per case), so "logged once" means once per session, observably.
	 */
	noted: Set<string>;
}

let remote: RemoteFsBinding | null = null;

/** Paths whose failed local reads get retried inside the execution target. */
const FALLBACK_CODES = new Set(["EACCES", "EPERM", "ENOENT", "ENOTDIR"]);

function withoutTrailingSlash(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** Install (or with null, remove) the reader used for workspace paths. Called by `core-entry.ts`. */
export function setRemoteFsReader(
	reader: RemoteFsReader | null,
	roots: string[] = [],
	log?: (message: string) => void,
): void {
	remote = reader
		? { reader, roots: roots.map(withoutTrailingSlash).filter((root) => root.length > 0), log, noted: new Set<string>() }
		: null;
}

/** The binding for `path`, or null when reads of it must not leave this process. */
function remoteFor(path: unknown): RemoteFsBinding | null {
	if (!remote || typeof path !== "string" || path.length === 0) {
		return null;
	}
	const target = withoutTrailingSlash(path);
	return remote.roots.some((root) => target === root || target.startsWith(`${root}/`)) ? remote : null;
}

function isFallbackError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && FALLBACK_CODES.has(code);
}

/**
 * The encoding a caller asked for, or null when it wants raw bytes: `readFileSync(p)`, `{ encoding: "buffer" }` and
 * `encoding: false` all mean bytes. `"utf-8"` is folded onto `"utf8"`; anything else is passed through to `Buffer.toString`.
 */
function requestedEncoding(options: unknown): string | null {
	const raw =
		typeof options === "string"
			? options
			: options && typeof options === "object"
				? (options as { encoding?: unknown }).encoding
				: undefined;
	if (typeof raw !== "string" || raw === "buffer" || raw === "false") {
		return null;
	}
	const normalized = raw.toLowerCase();
	return normalized === "utf-8" ? "utf8" : normalized;
}

/** `Buffer.toString` for a caller-supplied encoding, falling back to UTF-8 when the name is not one Node knows. */
function decodeAsText(bytes: Buffer, encoding: string): string {
	try {
		return bytes.toString(encoding as BufferEncoding);
	} catch {
		return bytes.toString("utf8");
	}
}

/**
 * The bytes of a workspace file. Prefers the reader's base64 channel; without one, text is re-encoded from UTF-8, which is
 * exact for text files and lossy for anything else — that loss then belongs to the reader's transport, not to this shim.
 */
async function remoteReadBytes(binding: RemoteFsBinding, path: string): Promise<Buffer | null> {
	if (binding.reader.readFileBase64) {
		// Null means "no such file, or not all of it". Half a file would be worse than none — a truncated image still
		// decodes, and nothing downstream could tell — so the caller rethrows its own local error instead.
		const encoded = await binding.reader.readFileBase64(path);
		return encoded === null ? null : Buffer.from(encoded, "base64");
	}
	const text = await binding.reader.readFile(path);
	return text === null ? null : Buffer.from(text, "utf8");
}

/** The synchronous twin of `remoteReadBytes`. */
function remoteReadBytesSync(sync: RemoteFsReaderSync, path: string): Buffer | null {
	if (sync.readFileSyncBase64) {
		const encoded = sync.readFileSyncBase64(path);
		return encoded === null ? null : Buffer.from(encoded, "base64");
	}
	const text = sync.readFileSync(path);
	return text === null ? null : Buffer.from(text, "utf8");
}

/**
 * A `Stats`-shaped result for a path answered by the target.
 *
 * Kind always comes back truthfully, because callers branch on it. `size` and `mtimeMs` carry whatever the target's probe
 * measured — they used to be hardcoded 0, which silently misinformed anything that sizes a file (a token estimate reads a
 * workspace file as empty; a cache keyed on mtime never invalidates). Where the probe could not measure, they stay 0 and
 * mean "unknown". `atime`/`ctime`/`birthtime` are deliberately left at 0 rather than copied from mtime: inventing a third
 * timestamp would be worse than admitting it was not measured.
 */
function remoteStats(kind: RemoteKind): Record<string, unknown> {
	const size = typeof kind.size === "number" && kind.size > 0 ? Math.floor(kind.size) : 0;
	const mtimeMs = typeof kind.mtimeMs === "number" && kind.mtimeMs > 0 ? Math.floor(kind.mtimeMs) : 0;
	const mtime = mtimeMs > 0 ? new Date(mtimeMs) : new Date(0);
	return {
		isDirectory: () => kind.isDirectory,
		isFile: () => kind.isFile,
		isBlockDevice: () => false,
		isCharacterDevice: () => false,
		isFIFO: () => false,
		isSocket: () => false,
		isSymbolicLink: () => false,
		size,
		mode: kind.isDirectory ? 0o40755 : 0o100644,
		mtimeMs,
		mtime,
		atimeMs: 0,
		atime: new Date(0),
		ctimeMs: 0,
		ctime: new Date(0),
		birthtimeMs: 0,
		birthtime: new Date(0),
	};
}

/** A `Dirent`-shaped entry, which is what `readdir(dir, { withFileTypes: true })` callers branch on. */
function remoteDirent(entry: { name: string; isDirectory: boolean }): Record<string, unknown> {
	return {
		name: entry.name,
		isDirectory: () => entry.isDirectory,
		isFile: () => !entry.isDirectory,
		isSymbolicLink: () => false,
	};
}

/** Ask the target what a path is, falling back to "lists like a directory, reads like a file". */
async function kindOf(binding: RemoteFsBinding, path: string): Promise<RemoteKind | null> {
	if (binding.reader.stat) {
		const stat = await binding.reader.stat(path);
		if (stat) {
			return stat;
		}
	}
	if ((await binding.reader.readdir(path)) !== null) {
		return { isDirectory: true, isFile: false };
	}
	if ((await binding.reader.readFile(path)) !== null) {
		return { isDirectory: false, isFile: true };
	}
	return null;
}

/** Report a remote read once per path per installation, so a rules directory read every turn does not repeat itself. */
function noteOnce(binding: RemoteFsBinding, path: string, via: string): void {
	if (!binding.log || binding.noted.has(`read:${via}:${path}`)) {
		return;
	}
	binding.noted.add(`read:${via}:${path}`);
	binding.log(`[fs] ${via} ${path} through the execution target (this process cannot open workspace paths)`);
}

/** A `FileHandle`-shaped object over a synchronous fd — enough for `open()` then read/write/close. */
function makeFileHandle(fd: number, target: unknown): Record<string, unknown> {
	const call = (name: string, ...args: unknown[]): unknown =>
		(source[name] as unknown as (...a: unknown[]) => unknown)(fd, ...args);
	return {
		fd,
		path: typeof target === "string" ? target : String(target ?? ""),
		close: async () => call("closeSync"),
		read: async (...args: unknown[]) => call("readSync", ...args),
		write: async (...args: unknown[]) => call("writeSync", ...args),
		appendFile: async (...args: unknown[]) => call("appendFileSync", ...args),
		readFile: async (...args: unknown[]) => call("readFileSync", ...args),
		stat: async () => call("fstatSync"),
		truncate: async (...args: unknown[]) => call("ftruncateSync", ...args),
		sync: async () => call("fsyncSync"),
		datasync: async () => call("fdatasyncSync"),
	};
}

/* ---------------------------------------------------------------- writes are not bridged
 *
 * Reads of a workspace path can be answered by the execution target, and that is what makes rules and skills visible.
 * Writes cannot be: this process has no route into another UID's home, and the sync transport deliberately stays
 * read-only (a blocked host thread is fine for a stat, not for a chunked upload). What happens if a caller tries anyway
 * is the problem here — `writeFileSync` on a workspace path fails with EACCES/ENOENT *locally*, and depending on options
 * it either reports a confusing syscall error or, worse, quietly succeeds against nothing:
 *
 * - `rmSync(path, { recursive: true, force: true })` swallows ENOENT. If the root is merely absent locally (always), the
 *   call returns success while every file still sits in the target — a cleanup that did nothing and said it did.
 * - `mkdirSync(root, { recursive: true })` would create a real directory here, in the app's private mount, at a path that
 *   also names a Termux directory. From then on local reads succeed and answer "empty", shadowing the fallback forever.
 *
 * So writes under an installed root are refused up front, with the reason and the way out, rather than being allowed to
 * produce a half-true result. Reads keep asking locally first (cheap, and correct when the path is genuinely local);
 * writes have no such cheap-and-correct option, so they are blocked by policy: an installed root means "the target owns
 * this tree". File edits go through the tool executors, which run inside the target where a timeout is recoverable.
 */

/** The content-changing sync functions, and which arguments name a path (`rename`/`copy`/`symlink` have two). */
const BLOCKED_WRITE_FUNCTIONS: ReadonlyArray<{ syncName: string; pathArgs: number[] }> = [
	{ syncName: "writeFileSync", pathArgs: [0] },
	{ syncName: "appendFileSync", pathArgs: [0] },
	{ syncName: "copyFileSync", pathArgs: [0, 1] },
	{ syncName: "mkdirSync", pathArgs: [0] },
	{ syncName: "mkdtempSync", pathArgs: [0] },
	{ syncName: "renameSync", pathArgs: [0, 1] },
	{ syncName: "rmSync", pathArgs: [0] },
	{ syncName: "rmdirSync", pathArgs: [0] },
	{ syncName: "unlinkSync", pathArgs: [0] },
	{ syncName: "truncateSync", pathArgs: [0] },
	{ syncName: "symlinkSync", pathArgs: [0, 1] },
];

function blockedWriteError(name: string, path: string): Error & { code: string; path: string } {
	const error = new Error(
		`${name} cannot write ${path}: that tree belongs to the execution target's filesystem (a different UID), and this process has no route to write there. Edits go through the tool executors — editor, run_commands — which run inside the target; reads of workspace paths work from here.`,
	) as Error & { code: string; path: string };
	error.code = "EACCES";
	error.path = path;
	return error;
}

/** Throw if any path argument of this call lands in a tree the target owns; otherwise return normally. */
function refuseWorkspaceWrite(syncName: string, pathArgs: number[], args: unknown[]): void {
	for (const index of pathArgs) {
		const candidate = args[index];
		const binding = remoteFor(candidate);
		if (!binding) {
			continue;
		}
		const path = String(candidate);
		if (!binding.noted.has(`write:${syncName}`)) {
			binding.noted.add(`write:${syncName}`);
			binding.log?.(`[fs] ${syncName} refused for workspace path ${path}: writes belong to the execution target`);
		}
		throw blockedWriteError(syncName, path);
	}
}

/**
 * The builtin function behind `syncName`, with the workspace refusal installed in front of it.
 *
 * Typed loosely on purpose — `(...args: unknown[]) => unknown` rather than the internal `FsFunction`, whose parameters are
 * `never` to make the auto-wrapping generic work. These are the names callers reach directly (`writeFileSync(path, data)`),
 * so a signature nobody can call would be worse than an untyped one; the impl files cast at the boundary instead.
 */
function refusingSync(syncName: string): (...args: unknown[]) => unknown {
	const entry = BLOCKED_WRITE_FUNCTIONS.find((candidate) => candidate.syncName === syncName);
	const local = source[syncName] as FsFunction;
	return (...args: unknown[]) => {
		refuseWorkspaceWrite(syncName, entry?.pathArgs ?? [0], args);
		return (local as (...a: unknown[]) => unknown)(...args);
	};
}

/**
 * Every `*Sync` export becomes an awaited twin automatically (readFile, writeFile, mkdir, rm, mkdtemp, readdir,
 * stat, rename, …) so the shim tracks Node's surface instead of a hand-kept list. Overrides below cover where
 * the async API differs from its sync twin in shape or return type.
 */
function buildPromises(): FsModule {
	const promises: FsModule = {};

	for (const [name, value] of Object.entries(source)) {
		if (!name.endsWith("Sync") || typeof value !== "function" || name === "existsSync") {
			continue;
		}
		promises[name.slice(0, -"Sync".length)] = asPromise(value as FsFunction);
	}

	// Same refusal on the promise side: the loop above just wrapped these from the builtin, which would attempt a write
	// this process cannot honestly perform (and sometimes report success for one that did nothing).
	for (const { syncName } of BLOCKED_WRITE_FUNCTIONS) {
		promises[syncName.slice(0, -"Sync".length)] = asPromise(refusingSync(syncName));
	}

	promises.open = (...args: unknown[]) => {
		const openSync = source.openSync as (path: unknown, ...rest: unknown[]) => number;
		return Promise.resolve(makeFileHandle(openSync(...(args as [unknown, ...unknown[]])), args[0]));
	};

	const kindOfPath = async (path: unknown, error: unknown): Promise<Record<string, unknown>> => {
		const binding = remoteFor(path);
		if (!binding || !isFallbackError(error)) {
			throw error;
		}
		const kind = await kindOf(binding, String(path));
		if (!kind) {
			throw error;
		}
		noteOnce(binding, String(path), "stat");
		return remoteStats(kind);
	};

	promises.readFile = (...args: unknown[]) =>
		maybeCallback(args, async () => {
			const path = args[0];
			const options = typeof args[1] === "function" ? undefined : args[1];
			const readFileSync = source.readFileSync as (p: unknown, o?: unknown) => unknown;
			try {
				return readFileSync(path, options);
			} catch (error) {
				const binding = remoteFor(path);
				if (!binding || !isFallbackError(error)) {
					throw error;
				}
				const encoding = requestedEncoding(options);
				if (encoding === "utf8") {
					const text = await binding.reader.readFile(String(path));
					if (text === null) {
						throw error;
					}
					noteOnce(binding, String(path), "readFile");
					return text;
				}
				const bytes = await remoteReadBytes(binding, String(path));
				if (bytes === null) {
					throw error;
				}
				noteOnce(binding, String(path), "readFile");
				return encoding === null ? bytes : decodeAsText(bytes, encoding);
			}
		});

	promises.readdir = (...args: unknown[]) =>
		maybeCallback(args, async () => {
			const path = args[0];
			const options = typeof args[1] === "function" ? undefined : args[1];
			const readdirSync = source.readdirSync as (p: unknown, o?: unknown) => unknown;
			const withFileTypes = Boolean((options as { withFileTypes?: unknown } | undefined)?.withFileTypes);
			try {
				return readdirSync(path, options);
			} catch (error) {
				const binding = remoteFor(path);
				if (!binding || !isFallbackError(error)) {
					throw error;
				}
				const entries = await binding.reader.readdir(String(path));
				if (entries === null) {
					throw error;
				}
				noteOnce(binding, String(path), "readdir");
				return withFileTypes ? entries.map(remoteDirent) : entries.map((entry) => entry.name);
			}
		});

	promises.stat = (...args: unknown[]) =>
		maybeCallback(args, async () => {
			try {
				// Forward the options: `{ bigint: true }` is part of the promise API's contract too.
				return (source.statSync as (p: unknown, o?: unknown) => unknown)(args[0], args[1]);
			} catch (error) {
				return kindOfPath(args[0], error);
			}
		});

	promises.lstat = promises.stat;

	promises.access = (...args: unknown[]) =>
		maybeCallback(args, async () => {
			try {
				(source.accessSync as (p: unknown) => void)(args[0]);
				return undefined;
			} catch (error) {
				await kindOfPath(args[0], error);
				return undefined;
			}
		});

	// The target's own realpath would need another round trip for no extra truth: these paths are already absolute
	// inside it, and callers only use realpath to compare or re-open the same location.
	promises.realpath = (...args: unknown[]) =>
		maybeCallback(args, async () => {
			try {
				return (source.realpathSync as (p: unknown) => unknown)(args[0]);
			} catch (error) {
				const binding = remoteFor(args[0]);
				if (!binding || !isFallbackError(error)) {
					throw error;
				}
				return String(args[0]);
			}
		});

	// Loop-driven: watching would register a handle nobody ever polls.
	promises.watch = unsupported("watch");
	promises.watchFile = unsupported("watchFile");

	return promises;
}

export const promises: FsModule = buildPromises();

/** Typed accessor for the shimmed module, used by the `fs-promises.ts` re-export. */
export function promiseOf<K extends string>(name: K): FsFunction {
	return promises[name] as FsFunction;
}

/* ---------------------------------------------------------------- synchronous workspace reads
 *
 * `node:fs/promises` is not the whole story. The SDK also asks the *synchronous* API — `existsSync` before it opens a
 * rules file, `readFileSync` to see what is already at a path — and a sync call has nothing to await, so the async
 * fallback above cannot serve it. Those checks answered "not there" for every workspace path even after the async reads
 * started working, which is what made a new-file write loop: the tool reported success, the check right afterwards said
 * the file did not exist, and the model tried again.
 *
 * The answers come from `ClineNative.runCommandSync` (installed by boot.js), which parks this thread until Termux
 * replies — safe only because command results arrive on Android's main thread while every script evaluation is *posted*
 * here; see `app/src/main/kotlin/ai/cline/host/ClineNativeBridge.kt`. Each one costs a round trip, so this stays limited
 * to paths under an installed root, and it counts what it serves.
 */

/** Sync round trips served, with one warning line: each parks the host loop, so a high count is worth seeing. */
let syncCalls = 0;
let syncWarned = false;
const SYNC_CALL_WARN = 25;

/** How many sync reads have been served remotely — for the app's probe, and for spotting a runaway loop. */
export function remoteSyncCallCount(): number {
	return syncCalls;
}

function countSyncCall(binding: RemoteFsBinding): void {
	syncCalls += 1;
	if (!syncWarned && syncCalls >= SYNC_CALL_WARN) {
		syncWarned = true;
		binding.log?.(
			`[fs] ${syncCalls} synchronous reads have gone to the execution target; each one parks the host thread for a round trip`,
		);
	}
}

/** The sync binding for `path`: needs both a sync reader and a path inside a declared root. */
function remoteSyncFor(path: unknown): RemoteFsBinding | null {
	const binding = remoteFor(path);
	return binding?.reader.sync ? binding : null;
}

/**
 * What a path is, asked without awaiting — one round trip. The reader's `statSync` tells directory, file and missing
 * apart in a single command, so null means "the target has no such path"; it is deliberately not chased with extra
 * read/list attempts, which would triple the cost of every miss.
 */
function kindOfSync(binding: RemoteFsBinding, path: string): RemoteKind | null {
	return binding.reader.sync?.statSync(path) ?? null;
}

/** Node's `existsSync`, with workspace paths answered by the target. Never throws, like the builtin. */
export function existsSync(path: unknown): boolean {
	try {
		if ((source.existsSync as (p: unknown) => boolean)(path)) {
			return true;
		}
	} catch {
		// The builtin swallows its own errors; anything thrown here still means "this process could not look at it".
	}
	const binding = remoteSyncFor(path);
	if (!binding) {
		return false;
	}
	const kind = kindOfSync(binding, String(path));
	if (!kind) {
		return false;
	}
	countSyncCall(binding);
	noteOnce(binding, String(path), "existsSync");
	return true;
}

/** Node's `readFileSync`, falling back to the target for a workspace path this process cannot open. */
export function readFileSync(path: unknown, options?: unknown): unknown {
	const readSync = source.readFileSync as (p: unknown, o?: unknown) => unknown;
	const binding = remoteSyncFor(path);
	const sync = binding?.reader.sync;
	if (!binding || !sync) {
		return readSync(path, options);
	}
	try {
		return readSync(path, options);
	} catch (error) {
		if (!isFallbackError(error)) {
			throw error;
		}
		const encoding = requestedEncoding(options);
		if (encoding === "utf8") {
			const text = sync.readFileSync(String(path));
			if (text === null) {
				throw error;
			}
			countSyncCall(binding);
			noteOnce(binding, String(path), "readFileSync");
			return text;
		}
		const bytes = remoteReadBytesSync(sync, String(path));
		if (bytes === null) {
			throw error;
		}
		countSyncCall(binding);
		noteOnce(binding, String(path), "readFileSync");
		return encoding === null ? bytes : decodeAsText(bytes, encoding);
	}
}

/** Node's `readdirSync`, including the `withFileTypes` shape, for workspace directories. */
export function readdirSync(path: unknown, options?: unknown): unknown {
	const readDirSync = source.readdirSync as (p: unknown, o?: unknown) => unknown;
	const binding = remoteSyncFor(path);
	const sync = binding?.reader.sync;
	if (!binding || !sync) {
		return readDirSync(path, options);
	}
	const withFileTypes = Boolean((options as { withFileTypes?: unknown } | undefined)?.withFileTypes);
	try {
		return readDirSync(path, options);
	} catch (error) {
		if (!isFallbackError(error)) {
			throw error;
		}
		const entries = sync.readdirSync(String(path));
		if (entries === null) {
			throw error;
		}
		countSyncCall(binding);
		noteOnce(binding, String(path), "readdirSync");
		return withFileTypes ? entries.map(remoteDirent) : entries.map((entry) => entry.name);
	}
}

/** Does this options object ask Node not to throw when the entry is missing? (`statSync`/`lstatSync` only.) */
function suppressesMissingEntry(options: unknown): boolean {
	return (
		typeof options === "object" &&
		options !== null &&
		(options as { throwIfNoEntry?: unknown }).throwIfNoEntry === false
	);
}

/**
 * Shared body of the two stat overrides: ask this process first, then the execution target, and keep the
 * `throwIfNoEntry` contract intact either way.
 *
 * Two ways a local stat says "not here" — throw ENOENT/ENOTDIR/EACCES, or return `undefined` when the caller passed
 * `{ throwIfNoEntry: false }`. Both are only this process's opinion about a path the target may well be able to see, so
 * neither is allowed to end the question; and when the target has nothing either, the answer goes back to whatever shape
 * the caller asked for.
 */
function statWithTarget(
	local: (path: unknown, options?: unknown) => unknown,
	path: unknown,
	options: unknown,
	via: string,
): unknown {
	const binding = remoteSyncFor(path);
	if (!binding) {
		return local(path, options);
	}
	let missing: unknown;
	try {
		const value = local(path, options);
		if (value !== undefined) {
			return value;
		}
	} catch (error) {
		if (!isFallbackError(error)) {
			throw error;
		}
		missing = error;
	}
	const kind = kindOfSync(binding, String(path));
	if (kind) {
		countSyncCall(binding);
		noteOnce(binding, String(path), via);
		return remoteStats(kind);
	}
	if (suppressesMissingEntry(options)) {
		return undefined;
	}
	throw missing ?? new Error(`${via} could not reach ${String(path)} here or in the execution target`);
}

/**
 * Node's `statSync`, with workspace paths answered by the target. Kind only — sizes stay zero, because a shell round
 * trip is not a stat syscall.
 *
 * The options argument has to be forwarded, not dropped: `{ throwIfNoEntry: false }` is how `@cline/core` probes for an
 * optional file (`getCachedSettings` does this for `global-settings.json`), and swallowing it turned "no settings yet"
 * into a thrown ENOENT that failed the session before the first request.
 */
export function statSync(path: unknown, options?: unknown): unknown {
	return statWithTarget(source.statSync as (p: unknown, o?: unknown) => unknown, path, options, "statSync");
}

/** As `statSync`: the target reports what the path resolves to, which is what callers branch on. */
export function lstatSync(path: unknown, options?: unknown): unknown {
	return statWithTarget(source.lstatSync as (p: unknown, o?: unknown) => unknown, path, options, "lstatSync");
}


/** Node's `accessSync`, which for these paths means "the execution target can see it". */
export function accessSync(path: unknown, mode?: unknown): void {
	const check = source.accessSync as (p: unknown, m?: unknown) => void;
	const binding = remoteSyncFor(path);
	if (!binding) {
		check(path, mode);
		return;
	}
	try {
		check(path, mode);
		return;
	} catch (error) {
		if (!isFallbackError(error)) {
			throw error;
		}
		const kind = kindOfSync(binding, String(path));
		if (!kind) {
			throw error;
		}
		countSyncCall(binding);
		noteOnce(binding, String(path), "accessSync");
	}
}

/** Node's `realpathSync`. A workspace path is already absolute inside the target, so it resolves to itself. */
export function realpathSync(path: unknown, options?: unknown): unknown {
	const realPathSync = source.realpathSync as (p: unknown, o?: unknown) => unknown;
	const binding = remoteSyncFor(path);
	if (!binding) {
		return realPathSync(path, options);
	}
	try {
		return realPathSync(path, options);
	} catch (error) {
		if (!isFallbackError(error)) {
			throw error;
		}
		const kind = kindOfSync(binding, String(path));
		if (!kind) {
			throw error;
		}
		countSyncCall(binding);
		noteOnce(binding, String(path), "realpathSync");
		const wantsBuffer = typeof options === "object" && options !== null && (options as { encoding?: unknown }).encoding === "buffer";
		return wantsBuffer ? Buffer.from(String(path), "utf8") : String(path);
	}
}

/* ---------------------------------------------------------------- synchronous writes, refused

 * `shims/fs.ts` shadows these names so a caller importing `writeFileSync` from `node:fs` gets the refusal described under
 * "writes are not bridged" instead of the builtin. Anything outside an installed root is passed straight through — this
 * process's own filesystem (its private dir, `CLINE_DIR`, `/tmp`) keeps working exactly as Node's does.
 */

export const appendFileSync = refusingSync("appendFileSync");
export const copyFileSync = refusingSync("copyFileSync");
export const mkdirSync = refusingSync("mkdirSync");
export const mkdtempSync = refusingSync("mkdtempSync");
export const renameSync = refusingSync("renameSync");
export const rmdirSync = refusingSync("rmdirSync");
export const rmSync = refusingSync("rmSync");
export const symlinkSync = refusingSync("symlinkSync");
export const truncateSync = refusingSync("truncateSync");
export const unlinkSync = refusingSync("unlinkSync");
export const writeFileSync = refusingSync("writeFileSync");


