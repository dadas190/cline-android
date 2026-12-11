/**
 * The low-level "run one shell command on a target" abstraction every
 * `ExecutionBackend` is built on.
 *
 * Keeping this narrow is what lets the app's command channel (a bridge into
 * Kotlin, which routes each request to the client the chosen workspace named —
 * an in-app proot distro or this app's own SSH client) and every composition
 * above it share all of the file/search logic.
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
	/** The target refused or could not be reached (e.g. the distro it needs is gone). */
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
 * The object the Android host injects into the Javet runtime as the app's
 * command channel. Implemented in Kotlin: `ClineNativeBridge` hands each
 * request to whichever [CommandClient] the chosen workspace named (an in-app
 * proot distro, or this app's own SSH client); tests substitute a scripted
 * fake.
 */
export interface CommandBridge {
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
		/** Kotlin's word for "the target refused or is not there" — see `__clineSettleCommand` in `boot.js`. */
		unavailable?: boolean;
	}>;
}

/**
 * Launch a detached job on `run`, which must be the level the job itself runs at, and report whether it came up.
 *
 * Shared by every channel that can start one. The level matters: a job launched *inside* a workspace that reaps
 * everything below it when the launching command exits is a dead job, however the launch was phrased (see
 * `exec/detach.ts`). The in-app proot channel does not reap — upstream proot leaves its tracees running when the
 * tracer exits — so there the guest *is* the right level and the launch travels through the same transport as
 * everything else.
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

/** Build a `ShellChannel` from the app's command bridge. */
export function createAppCommandChannel(bridge: CommandBridge): ShellChannel {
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
		name: "app-command",
		run: (request) => send(request),

		/**
		 * Start a job that outlives this call — on a distro workspace, **inside the guest**, which is the level the job
		 * itself runs at: this app bundles upstream proot, which leaves its tracees running when the tracer exits (the
		 * `--kill-on-exit` reaper that made every backgrounded job die inside a `proot-distro` workspace was a
		 * Termux-fork extension, and it is not here). The launch therefore travels through the same transport as
		 * everything else, and the probe asks at that same level where the pid file lives.
		 */
		launchDetached: (request) =>
			launchDetachedOn(send, detachedJobBody(request.command), {
				...(request.cwd ? { cwd: request.cwd } : {}),
				...(request.env ? { env: request.env } : {}),
			}),
	};
}
