/**
 * The low-level "run one shell command on a target" abstraction every
 * `ExecutionBackend` is built on.
 *
 * Keeping this narrow is what lets the Termux transport (a one-shot Android
 * broadcast implemented in Kotlin) and the SSH transport (a real exec channel)
 * share all of the file/search logic above them.
 */

export interface ShellChannelRequest {
	/** A complete POSIX shell command line, already composed by the caller. */
	command: string;
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs: number;
}

export interface ShellChannelResponse {
	stdout: string;
	stderr: string;
	exitCode: number;
	/** Set when the transport cut stdout/stderr at its own ceiling. */
	truncated?: boolean;
	/** The target refused or could not be reached (e.g. Termux revoked consent). */
	unavailable?: boolean;
}

export interface ShellChannel {
	readonly name: string;
	run(request: ShellChannelRequest): Promise<ShellChannelResponse>;
	dispose?(): void | Promise<void>;
}

/**
 * The object the Android host injects into the Javet runtime for Termux
 * execution. Implemented in Kotlin over the `com.termux.RUN_COMMAND` intent;
 * tests substitute a scripted fake.
 */
export interface TermuxRunCommandBridge {
	runCommand(request: {
		command: string;
		cwd?: string;
		env?: Record<string, string>;
		timeoutMs: number;
	}): Promise<{
		stdout: string;
		stderr: string;
		exitCode: number;
		truncated?: boolean;
	}>;
}

/** Build a `ShellChannel` from the Kotlin Termux bridge. */
export function createTermuxChannel(bridge: TermuxRunCommandBridge): ShellChannel {
	return {
		name: "termux-run-command",
		async run(request) {
			const result = await bridge.runCommand({
				command: request.command,
				...(request.cwd ? { cwd: request.cwd } : {}),
				...(request.env ? { env: request.env } : {}),
				timeoutMs: request.timeoutMs,
			});
			return {
				stdout: result.stdout ?? "",
				stderr: result.stderr ?? "",
				exitCode: typeof result.exitCode === "number" ? result.exitCode : -1,
				...(result.truncated ? { truncated: true } : {}),
			};
		},
	};
}
