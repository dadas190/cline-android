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
	 * Only for kind === "ssh". The phone never holds a key of its own: commands go to the `ssh` binary inside Termux,
	 * which authenticates with the keys and `~/.ssh/config` the user set up there. That is why there is no private-key
	 * field here — nothing in this app can keep one, and copying a key into an app's storage would only widen its
	 * exposure.
	 */
	ssh?: {
		host: string;
		port?: number;
		user?: string;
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
	| "failed";

export interface ExecutionBackend {
	readonly profile: ExecutionTargetProfile;
	readonly capabilities: ExecutionTargetCapabilities;

	exec(request: ExecRequest): Promise<ExecResult>;
	stat(path: string): Promise<FileStat>;
	listDirectory(path: string): Promise<DirectoryEntry[]>;
	readText(path: string, options?: ReadTextOptions): Promise<ReadTextResult>;
	/** Byte-exact read. Chunked transparently against `capabilities.maxOutputBytes`. */
	readBytes(path: string, maxBytes?: number): Promise<Uint8Array>;
	/** Byte-exact write via chunked transfer plus an atomic rename on the target. */
	writeBytes(path: string, data: Uint8Array): Promise<{ bytesWritten: number }>;
	search(query: string, cwd: string, options?: SearchOptions): Promise<string>;
	dispose(): Promise<void>;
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
