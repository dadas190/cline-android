/**
 * Execution target contracts.
 *
 * The agent runs on the phone inside the Javet Node runtime. Everything that
 * touches a real filesystem or a real shell happens behind `ExecutionBackend`,
 * which is implemented per target (Termux, Termux proot distro, SSH). No Cline
 * code is ever installed on an execution target: the backend speaks plain
 * shell plus coreutils.
 */

export type ExecutionTargetKind = "termux" | "termux-proot" | "ssh";

/**
 * What a backend can actually do. Capabilities are advertised, not assumed, so
 * the tool layer can degrade instead of pretending. The Termux RUN_COMMAND
 * transport is one-shot: no streaming, no session state, and results come back
 * through a Binder-sized broadcast.
 */
export interface ExecutionTargetCapabilities {
	kind: ExecutionTargetKind;
	/** Partial stdout/stderr while the command is still running. */
	streaming: boolean;
	/** A persistent shell whose cwd/env survives between calls. */
	persistentSession: boolean;
	/** Detached/background commands ("Proceed While Running"). */
	backgroundCommands: boolean;
	/** Largest stdout we may receive from a single call before truncating. */
	maxOutputBytes: number;
	/** Largest payload we may send in a single call (write chunks, args). */
	maxInputBytes: number;
	/** GNU coreutils (`timeout`, `base64 -d`, `dd`) are available. */
	coreutils: boolean;
}

export interface ExecutionTargetProfile {
	id: string;
	name: string;
	kind: ExecutionTargetKind;
	/** Absolute path on the *target* that the agent is allowed to work in. */
	workspaceRoot: string;
	/** proot-distro name, e.g. "ubuntu". Only for kind === "termux-proot". */
	prootDistro?: string;
	/** Guest user to run as; empty means the distro's default (root). */
	prootUser?: string;
	/**
	 * Only for kind === "ssh".
	 *
	 * Two routes exist and the profile has to say which one is in force, because they differ in what the *phone* can do:
	 * `termux` (the default) hands each script to the `ssh` binary inside Termux, which authenticates with the keys and
	 * `~/.ssh/config` the user set up there — nothing here holds a credential. `native` means this app connects itself
	 * (`NativeSsh`, keyed per connection in app-private storage), identified by [connectionId]; the same two facts are
	 * what Kotlin checks before it will run a script over its own socket, and they decide whether large files can go
	 * over SFTP rather than paged through the command channel (see `exec/bulk-route.ts`).
	 */
	ssh?: {
		host: string;
		port?: number;
		user?: string;
		delivery?: "native" | "termux";
		connectionId?: string;
	};
	createdAtMs: number;
	updatedAtMs: number;
}

export interface ExecRequest {
	command: string;
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	/** True when stdout or stderr was cut at the capability budget. */
	truncated: boolean;
	durationMs: number;
}

export interface FileStat {
	path: string;
	exists: boolean;
	isDirectory: boolean;
	sizeBytes?: number;
	modifiedAtMs?: number;
}

export interface DirectoryEntry {
	name: string;
	isDirectory: boolean;
	sizeBytes?: number;
}

export interface ReadTextOptions {
	/** Inclusive one-based start line, matching the SDK's read_files shape. */
	startLine?: number;
	/** Inclusive one-based end line. */
	endLine?: number;
	/** Refuse files larger than this. Defaults to 10 MiB like the SDK executor. */
	maxBytes?: number;
}

export interface ReadTextResult {
	content: string;
	/** Total lines in the file, so callers can page. */
	totalLines: number;
	sizeBytes: number;
	/** True when the file looks binary; `content` is then not meaningful. */
	binary: boolean;
	/** True when the returned range was cut by the output budget. */
	truncated: boolean;
}

export interface SearchOptions {
	maxMatches?: number;
	timeoutMs?: number;
}

export class ExecutionTargetError extends Error {
	constructor(
		readonly code: ExecutionTargetErrorCode,
		message: string,
		readonly targetId?: string,
	) {
		super(message);
		this.name = "ExecutionTargetError";
	}
}

export type ExecutionTargetErrorCode =
	| "not_found"
	| "is_directory"
	| "not_a_file"
	| "too_large"
	| "binary_file"
	| "permission_denied"
	| "timeout"
	| "payload_too_large"
	| "outside_workspace"
	| "channel_unavailable"
	| "unsupported"
	/** The file on the target is not the one that was read: something else wrote it between the read and the write. */
	| "changed_on_target"
	| "failed";

export interface ExecutionBackend {
	readonly profile: ExecutionTargetProfile;
	readonly capabilities: ExecutionTargetCapabilities;

	exec(request: ExecRequest): Promise<ExecResult>;
	stat(path: string): Promise<FileStat>;
	listDirectory(path: string): Promise<DirectoryEntry[]>;
	readText(path: string, options?: ReadTextOptions): Promise<ReadTextResult>;
	/** Byte-exact read. One loopback transfer where the target can reach the app, paged where it cannot. */
	readBytes(path: string, maxBytes?: number): Promise<Uint8Array>;
	/**
	 * A byte-exact read that also reports what the file looked like, for a caller that means to write it back.
	 *
	 * Optional because not every backend can answer cheaply; `apply_patch` uses it when present and degrades to an
	 * unguarded write when it is not.
	 */
	readBytesWithState?(path: string, maxBytes?: number): Promise<{ bytes: Uint8Array; state: WriteExpectations }>;
	/** Byte-exact write, atomic on the target. Pass `expectations` to refuse clobbering a concurrent edit. */
	writeBytes(
		path: string,
		data: Uint8Array,
		expectations?: WriteExpectations,
	): Promise<{ bytesWritten: number }>;
	search(query: string, cwd: string, options?: SearchOptions): Promise<string>;
	dispose(): Promise<void>;
}

/**
 * The state the caller saw when it read the file, so a write can be refused instead of overwriting.
 *
 * Patching in memory means writing the whole file back, and the window between reading it and writing it is two round
 * trips — seconds, where a desktop's is a millisecond. Anything that touched the file in that time (an editor in Termux,
 * a build regenerating it, another tool call) would otherwise be reverted silently. A write carrying these fields checks
 * them on the target inside the same command that renames the file into place, and fails with `changed_on_target`.
 */
export interface WriteExpectations {
	sizeBytes?: number;
	/** Seconds since the epoch, as `stat -c %Y` reports it. */
	modifiedAtSec?: number;
}

/**
 * Move a whole file between the phone and an execution target in one operation, whatever its size.
 *
 * Two implementations: loopback HTTP slots for Termux and its distros (`exec/transfer.ts`), and SFTP for a workspace on
 * another machine. `null` answers "this target has no bulk route" — a routing decision made once per backend, never the
 * answer to a failed transfer. A mover that tried and failed throws, because silently paging a 20 MB file through
 * `RUN_COMMAND` as a consolation prize costs minutes and reads as the app hanging.
 */
export interface BulkMover {
	write(
		path: string,
		bytes: Uint8Array,
		expectations?: WriteExpectations,
	): Promise<{ bytesWritten: number } | null>;
	/**
	 * Move a file that already sits on the phone into `path`, whatever its size — the leg a chunked upload finishes
	 * with, where the page's slices accumulated on the phone's disk before this carries them out. Optional because
	 * only routes that can stream from disk carry it (loopback's `stageFile` slot, sftp's `writeFile` op); a mover
	 * without it cannot serve an upload larger than memory allows, and a caller must say so rather than fall back to
	 * the in-memory [write] and pay for the whole file in the heap.
	 */
	writeFromFile?(
		path: string,
		filePath: string,
		expectedBytes: number,
		expectations?: WriteExpectations,
	): Promise<{ bytesWritten: number } | null>;
	readBytes(path: string, maxBytes: number): Promise<Uint8Array | null>;
	readText(path: string, maxBytes: number): Promise<string | null>;
}

/**
 * Conservative defaults for the Termux RUN_COMMAND transport. The Binder
 * transaction buffer is shared and documented around 1 MB, and Termux returns
 * stdout/stderr as broadcast extras; 96 KiB keeps us clear of TransactionTooLarge
 * while still fitting useful command output. Override per profile once measured
 * on a device (see android/docs/FINDINGS.md).
 */
export const TERMUX_MAX_OUTPUT_BYTES = 96 * 1024;
/** Base64 expands by 4/3, so the raw payload ceiling is 3/4 of the input budget. */
export const TERMUX_MAX_INPUT_BYTES = 96 * 1024;
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const DEFAULT_FILE_READ_MAX_BYTES = 10 * 1024 * 1024;
/** Guard against unbounded `find`/`grep` output eating the broadcast budget. */
export const DEFAULT_SEARCH_MAX_MATCHES = 200;
