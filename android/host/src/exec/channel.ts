/**
 * The low-level "run one shell command on a target" abstraction every
 * `ExecutionBackend` is built on.
 *
 * Keeping this narrow is what lets the Termux transport (a one-shot Android
 * broadcast implemented in Kotlin) and the SSH transport (a real exec channel)
 * share all of the file/search logic above them.
 */

import {
	detachedJobBody,
	detachedJobPaths,
	detachedLaunchTimeoutMs,
	detachedLauncherScript,
	detachedProbeScript,
	detachedProbeTimeoutMs,
	parseDetachedProbe,
} from "./detach";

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

/** What to start so that it outlives the call that starts it. See `exec/detach.ts` for what that costs and why. */
export interface DetachedLaunchRequest {
	command: string;
	cwd?: string;
	env?: Record<string, string>;
}

/** The outcome of {@link ShellChannel.launchDetached}: whether the job came up, and where its output is going. */
export interface DetachedLaunchResult {
	/** `running`: alive when checked. `exited`: started and finished. `unknown`: never got as far as a pid file. */
	state: "running" | "exited" | "unknown";
	pid?: number;
	logPath: string;
	/** The tail of the job's log when it is not running. */
	output?: string;
	/** The target refused the launch, which is a different answer from "the command failed". */
	unavailable?: boolean;
}

export interface ShellChannel {
	readonly name: string;
	run(request: ShellChannelRequest): Promise<ShellChannelResponse>;
	/**
	 * Start {@link DetachedLaunchRequest.command} so it keeps running after this resolves, then report whether it came
	 * up. Absent on transports that cannot hold a process open past the command that started it.
	 */
	launchDetached?(request: DetachedLaunchRequest): Promise<DetachedLaunchResult>;
	dispose?(): void | Promise<void>;
}

/**
 * The object the Android host injects into the Javet runtime for command execution. Implemented in Kotlin —
 * `TermuxChannelClient` for a phone workspace (one `com.termux.RUN_COMMAND` task launches the daemon, and every command
 * after that is a line on its persistent loopback socket), `NativeSshCommandClient` for an SSH workspace; tests
 * substitute a scripted fake.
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
		/** Kotlin's word for "Termux refused or is not there" — see `__clineSettleCommand` in `boot.js`. */
		unavailable?: boolean;
	}>;
}

/**
 * Launch a detached job on `run`, which must be the level the job itself runs at, and report whether it came up.
 *
 * Shared by both Termux channels because they differ only in what they hand over: bare Termux passes the command with
 * its `&`/`nohup` removed, a distro workspace passes the whole `proot-distro login …` line so the task starts above the
 * guest rather than inside it. Getting that level wrong is not a slower path but a dead job — proot kills everything
 * below it when the command that started it exits (see `exec/detach.ts`).
 */
export async function launchDetachedOn(
	run: (request: ShellChannelRequest) => Promise<ShellChannelResponse>,
	jobCommand: string,
	options?: { cwd?: string; env?: Record<string, string> },
): Promise<DetachedLaunchResult> {
	const paths = detachedJobPaths();
	// Fire and forget, exactly as the stdio MCP dial-in does. Waiting for this would wait for the job, which is the
	// opposite of what was asked for; its eventual answer (or our watchdog giving up on it) lands on nothing.
	void run({
		command: detachedLauncherScript(jobCommand, paths),
		...(options?.cwd ? { cwd: options.cwd } : {}),
		...(options?.env ? { env: options.env } : {}),
		timeoutMs: detachedLaunchTimeoutMs(),
	}).catch(() => undefined);
	const answer = await run({ command: detachedProbeScript(paths), timeoutMs: detachedProbeTimeoutMs() });
	if (answer.unavailable) {
		return { state: "unknown", logPath: paths.logPath, unavailable: true, output: answer.stderr.trim() };
	}
	return parseDetachedProbe(answer.stdout, paths);
}

/** Build a `ShellChannel` from the Kotlin Termux bridge. */
export function createTermuxChannel(bridge: TermuxRunCommandBridge): ShellChannel {
	const send = async (request: ShellChannelRequest): Promise<ShellChannelResponse> => {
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
			...(result.unavailable ? { unavailable: true } : {}),
		};
	};

	return {
		name: "termux-run-command",
		run: (request) => send(request),

		/**
		 * The launch and its probe both go out on this channel, which is Termux's own shell — dispatching a launch
		 * inside a guest instead would put it back under proot's `--kill-on-exit`, the very thing that killed every
		 * backgrounded command before this existed.
		 */
		launchDetached: (request) =>
			launchDetachedOn(send, detachedJobBody(request.command), {
				...(request.cwd ? { cwd: request.cwd } : {}),
				...(request.env ? { env: request.env } : {}),
			}),
	};
}
