/**
 * Where a command actually runs.
 *
 * The workspace a user picks is not necessarily a shell this app can reach by
 * running a command line: it may live inside an in-app proot distro, or on a
 * machine reachable only over SSH. Both are the *same* problem — one POSIX
 * shell that is not a phone shell — and both are solved without installing
 * anything on the far side: the composed script is handed to a client that
 * knows how to reach that shell (Kotlin's `LocalProotCommandClient`, or
 * `NativeSshCommandClient` over this app's own SSH implementation).
 *
 * An SSH workspace has exactly one delivery route in this build: the app
 * connects itself (JSch, in `app/src/main/kotlin/ai/cline/host/NativeSsh.kt`),
 * keyed per connection in app-private storage. A descriptor still asking for
 * the old Termux-delivered route is refused rather than half-run.
 *
 * Three rules shape this file:
 *
 *  1. **Nothing runs on the far side but a shell plus coreutils.** No helper
 *     binary, no daemon, no agent. Every operation the backend composes (read,
 *     write, search) is already plain shell, so it travels as text.
 *  2. **Everything the user typed is data.** Distro names and SSH hosts land in
 *     a command line or a function argument, so they are matched against an
 *     allow-pattern *and* quoted. A name that fails the pattern throws rather
 *     than being passed through — an SSH host is the one field where
 *     "unexpected characters" means someone else's shell.
 *  3. **The far side runs `sh`, not whatever the user's login shell is.** The
 *     SSH client's exec channel runs under the account's `$SHELL -c`, so a fish
 *     or csh default would choke on our POSIX script; both transports therefore
 *     hand the script to an explicit `sh -c` — the SSH one here, the proot one
 *     in `ProotRuntime.buildArgv` on the Kotlin side.
 */

import { detachedJobBody } from "./detach";
import { launchDetachedOn, type ShellChannel, type ShellChannelRequest, type ShellChannelResponse } from "./channel";
import { shq } from "./shell";
import { ExecutionTargetError, type ExecutionTargetKind } from "./types";

/** The fields of an `ExecutionTargetProfile` that decide where commands run. */
export interface TargetDescriptor {
	kind?: ExecutionTargetKind;
	workspaceRoot?: string;
	/** In-app distro container name (a `DistroStore` entry), e.g. "alpine". Only for kind === "proot". */
	prootDistro?: string;
	/** Guest user to run as; the in-app runtime runs the guest as its fake root, so this is advisory. */
	prootUser?: string;
	ssh?: {
		host?: string;
		port?: number;
		user?: string;
		/**
		 * How the composed script reaches the far side. This build delivers SSH itself: a bare `sh -c '<script>'`
		 * with **no host on it**, handed to the app's own SSH client (JSch, `NativeSsh`), which needs
		 * [connectionId] to know which key. A descriptor asking for any other delivery is refused — the route it
		 * names no longer exists.
		 */
		delivery?: "native" | "termux";
		/**
		 * The id of the connection saved in the app (`SshConnection.id`) whose device key authenticates this workspace.
		 * Only read by the Kotlin side, and only when [delivery] is `"native"`.
		 */
		connectionId?: string;
	};
}

export interface TransportRequest {
	command: string;
	cwd?: string;
	env?: Record<string, string>;
}

/**
 * What to hand the transport's own channel. `cwd` and `env` are absent once a transport has folded them into the
 * script — leaving them set would make the app's command layer try to enter a path that only exists inside the guest
 * or on the remote host, which it refuses before anything runs.
 */
export interface TransportCommand {
	command: string;
	cwd?: string;
	env?: Record<string, string>;
}

export interface TargetTransport {
	readonly kind: ExecutionTargetKind;
	wrap(request: TransportRequest): TransportCommand;
	/** One line for Logcat: what "run this" means for the selected workspace. */
	describe(): string;
}

/** proot-distro's own grammar for distro names and aliases (`proot-distro list`), plus nothing else. */
const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Host names, IPv4, and bracketed IPv6. No whitespace, no shell metacharacters, no `@`. */
const SSH_HOST = /^\[[0-9A-Fa-f:.]+\]$|^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A remote or guest user name. */
const USER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Fail fast on an unreachable host rather than waiting out TCP's own (minutes-long) timeout. */
export const SSH_CONNECT_TIMEOUT_SECONDS = 10;
export const SSH_KEEPALIVE_SECONDS = 15;

/**
 * ssh reports its *own* failures — could not connect, authentication failed, kex broken — with exit code 255, and
 * leaves the reason on stderr. A command that ran and failed exits with whatever it exits with, so 255 plus a
 * connection-shaped message is what distinguishes "the far side never saw this command" from "it ran and was wrong".
 */
export const SSH_CLIENT_EXIT = 255;

/**
 * What a server says when it took the TCP connection and then dropped it before authenticating anybody.
 *
 * `kex_exchange_identification: read: Connection reset by peer` is the one that shows up in the field: sshd accepted,
 * and closed without sending its banner. Every entry here means the same thing for our purposes — **the remote command
 * never executed**, so running it again cannot duplicate anything.
 */
const TRANSIENT_SSH_FAILURES: readonly RegExp[] = [
	/kex_exchange_identification/i,
	/error reading ssh protocol banner/i,
	/connection reset by peer/i,
	/connection closed by (remote host|[0-9a-f:.]+)/i,
	/connection refused/i,
	/(connection|operation) timed out/i,
	/not responding/i,
	/no route to host/i,
	/network is unreachable/i,
	/could not resolve hostname/i,
	/name or service not known/i,
	/broken pipe/i,
];

/**
 * Failures that also arrive as 255 but a retry cannot fix: the server answered and said no. Re-asking wastes two
 * round trips and buries the real message ("Permission denied (publickey)" is about a key, not about the network).
 */
const DEFINITIVE_SSH_FAILURES: readonly RegExp[] = [
	/permission denied/i,
	/too many authentication failures/i,
	/no supported authentication methods/i,
	/host key verification failed/i,
	/remote host identification has changed/i,
];

/** Why a connection-level failure is retried this often, in milliseconds between attempts. */
export const SSH_RETRY_DELAYS_MS: readonly number[] = [800, 2500];

/**
 * Whether an ssh result failed while *establishing* the session, so the same command can be sent again.
 *
 * Both halves matter: exit 255 alone is not enough (a remote command can exit 255 itself), and a marker in stderr
 * alone would match a command that printed someone else's ssh error and then failed on its own.
 */
export function isTransientSshFailure(response: { exitCode: number; stderr?: string }): boolean {
	if (response.exitCode !== SSH_CLIENT_EXIT) {
		return false;
	}
	const text = response.stderr ?? "";
	if (!text) {
		return false;
	}
	if (DEFINITIVE_SSH_FAILURES.some((pattern) => pattern.test(text))) {
		return false;
	}
	return TRANSIENT_SSH_FAILURES.some((pattern) => pattern.test(text));
}

/** The note a give-up adds to stderr: the agent's next move should depend on what the server is actually doing. */
function connectionFailureNote(attempts: number): string {
	return (
		`cline: ssh could not open a session after ${attempts} attempt(s); the server closed the connection ` +
		"before authentication, so none of the command ran. " +
		"This is usually a limit on new connections — sshd's MaxStartups, fail2ban, or a tunnel that carries one " +
		"handshake at a time — rather than this device's key. Wait a minute and retry; if it repeats, raise the " +
		"server's connection limits or check what sits between it and the phone."
	);
}

/** Timers work in this runtime (boot.js pumps a JS timer queue), so a backoff is safe to await. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The channel-level wrapper: retry a dropped handshake, and say so when the server keeps dropping it.
 *
 * Re-sending is safe precisely because of how `isTransientSshFailure` decides: those failures mean the far side never
 * executed the command, so nothing here can double an `apply_patch` or a write.
 *
 * Without this, `kex_exchange_identification: read: Connection reset by peer` reaches the model as the raw ssh
 * output with exit 255 and no hint that the command never ran — which reads as "the workspace is broken" and
 * sends the agent retrying the same tool call forever. The note is appended rather than replacing stderr, so
 * whatever the server said stays visible.
 */
async function runWithSshRetry(run: () => Promise<ShellChannelResponse>, timeoutMs: number): Promise<ShellChannelResponse> {
	const startedAt = Date.now();
	let attempts = 0;
	for (;;) {
		attempts++;
		const result = await run();
		if (!isTransientSshFailure(result)) {
			return result;
		}
		const delay = SSH_RETRY_DELAYS_MS[attempts - 1];
		// Never sit out a caller's timeout waiting for a handshake: a command given 10s gets one retry, not three.
		if (delay === undefined || (timeoutMs > 0 && Date.now() - startedAt + delay >= timeoutMs)) {
			const note = connectionFailureNote(attempts);
			return { ...result, stderr: result.stderr ? `${result.stderr}\n${note}` : note };
		}
		await sleep(delay);
	}
}

/**
 * The shell exit code used when the workspace directory itself cannot be entered. Distinct from 1 (the command
 * failed) and 127 (command not found), so a log line says "this workspace path is wrong" instead of "the tool broke".
 */
export const CWD_UNREACHABLE_EXIT = 68;

/**
 * The script the far side runs: enter the workspace, then run the caller's command.
 *
 * `cd` is its own statement rather than `cd x && cmd`, because `cmd` is multi-line and `&&` would bind only to the
 * first line — every later line would then run in whatever directory the shell started in, which for a workspace
 * confined backend means writing outside the root it promised.
 */
function farSideScript(request: TransportRequest): string {
	const lines: string[] = [];
	for (const [key, value] of Object.entries(request.env ?? {})) {
		if (ENV_KEY.test(key)) {
			lines.push(`export ${key}=${shq(value)}`);
		}
	}
	if (request.cwd) {
		const cwd = shq(request.cwd);
		lines.push(
			`cd ${cwd} || { printf 'cline: cannot enter workspace %s\\n' ${cwd} >&2; exit ${CWD_UNREACHABLE_EXIT}; }`,
		);
	}
	lines.push(request.command);
	return lines.join("\n");
}

/**
 * The in-app distro transport: the project lives inside a rootfs this app owns,
 * and Kotlin's `LocalProotCommandClient` runs the script as a child process of
 * the app under proot.
 */
function prootTransport(distro: string, user: string | undefined, root: string | undefined): TargetTransport {
	return {
		kind: "proot",
		wrap: (request) => ({
			// The bare folded script, with no `sh -c` of its own: the Kotlin side
			// (`ProotRuntime.buildArgv`) *is* the `sh -c` boundary for a guest, and wrapping
			// here would only add a shell layer inside the one that is already running it.
			command: farSideScript(request),
		}),
		describe: () => `in-app distro ${distro}${user ? ` as ${user}` : ""}${root ? ` (${root})` : ""}`,
	};
}

/**
 * The SSH transport: hand the composed script to the app's own client.
 *
 * There is no command line to build — host, user, port and key are arguments of a function call (`NativeSsh.run` in
 * `app/src/main/kotlin/ai/cline/host/NativeSsh.kt`), so quoting cannot go wrong on the way to them and the only thing
 * this layer still owns is rule 3: the script goes to an explicit `sh -c`, with `cd <workspaceRoot>` folded in ahead of
 * it by `farSideScript`. The Kotlin side runs the resulting string verbatim on an exec channel.
 */
function nativeSshTransport(host: string, port: number | undefined, user: string | undefined): TargetTransport {
	const destination = `${user ? `${user}@` : ""}${host}${port !== undefined ? `:${port}` : ""}`;
	return {
		kind: "ssh",
		wrap: (request) => ({ command: `sh -c ${shq(farSideScript(request))}` }),
		describe: () => `ssh ${destination} (in-app client)`,
	};
}

/**
 * Build the transport for a workspace.
 *
 * Throws `ExecutionTargetError("unsupported")` when a target names a kind it cannot run — a proot workspace with no
 * distro, an SSH workspace with no host or with the delivery route this build no longer has, or a name that is not a
 * name. Callers must treat that as "this device has no usable execution target" rather than booting half a host: tools
 * would otherwise fail later, somewhere that reads like a bug in the tool instead of a missing setting.
 */
export function createTargetTransport(target?: TargetDescriptor | null): TargetTransport {
	const kind = target?.kind;
	const root = target?.workspaceRoot;
	if (kind !== "proot" && kind !== "ssh") {
		throw new ExecutionTargetError(
			"unsupported",
			kind
				? `This build cannot run a "${kind}" workspace. Choose a workspace again.`
				: "The chosen workspace names no kind this build can run. Choose a workspace again.",
		);
	}
	if (kind === "proot") {
		const distro = (target?.prootDistro ?? "").trim();
		if (!distro) {
			throw new ExecutionTargetError(
				"unsupported",
				"A distro workspace needs a distro name; none was configured. Install one under “Manage Linux distros”.",
			);
		}
		if (!DISTRO_NAME.test(distro)) {
			throw new ExecutionTargetError(
				"unsupported",
				`"${distro}" is not a usable distro name: letters, digits, dot, dash and underscore only.`,
			);
		}
		const user = (target?.prootUser ?? "").trim();
		if (user && !USER_NAME.test(user)) {
			throw new ExecutionTargetError(
				"unsupported",
				`"${user}" is not a usable guest user name: letters, digits, dot, dash and underscore only.`,
			);
		}
		return prootTransport(distro, user || undefined, root);
	}
	const host = (target?.ssh?.host ?? "").trim();
	if (!host) {
		throw new ExecutionTargetError("unsupported", "An SSH workspace needs a host; none was configured.");
	}
	if (!SSH_HOST.test(host)) {
		throw new ExecutionTargetError(
			"unsupported",
			`"${host}" is not a usable SSH host (no spaces, no '@' — the user goes in its own field).`,
		);
	}
	const user = (target?.ssh?.user ?? "").trim();
	if (user && !USER_NAME.test(user)) {
		throw new ExecutionTargetError(
			"unsupported",
			`"${user}" is not a usable SSH user name: letters, digits, dot, dash and underscore only.`,
		);
	}
	const port = target?.ssh?.port;
	if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
		throw new ExecutionTargetError("unsupported", `SSH port ${String(port)} is not in 1..65535.`);
	}
	const delivery = (target?.ssh?.delivery ?? "native").trim().toLowerCase();
	if (delivery !== "native") {
		throw new ExecutionTargetError(
			"unsupported",
			`SSH delivery "${delivery}" no longer exists — this build connects to SSH servers itself. ` +
				"Choose the workspace again so it is rebuilt on a saved connection.",
		);
	}
	return nativeSshTransport(host, port, user || undefined);
}

/**
 * A `ShellChannel` that runs every request through a transport.
 *
 * This is what lets `ShellChannelBackend` — which composes POSIX scripts and parses their framed output — work
 * unchanged against a distro or a remote host: only the delivery of the script changes.
 */
export function createTargetChannel(channel: ShellChannel, transport: TargetTransport): ShellChannel {

	/**
	 * One command in flight per target.
	 *
	 * Callers do overlap: the fs shim reads rules and `AGENTS.md` off the target while a tool call runs, and the SDK
	 * can issue tool calls concurrently. Each transport serializes on its own side (the ssh client re-handshakes per
	 * call and a server that caps unauthenticated connections drops the second one mid-key-exchange; the proot client
	 * runs one process at a time), but the queue here is what keeps two framed outputs from interleaving in the answer,
	 * which `parseFrame` has no way to untangle.
	 */
	let queue: Promise<unknown> = Promise.resolve();

	const send = (request: ShellChannelRequest): Promise<ShellChannelResponse> => {
		const wrapped = transport.wrap({
			command: request.command,
			...(request.cwd ? { cwd: request.cwd } : {}),
			...(request.env ? { env: request.env } : {}),
		});
		const runRequest: ShellChannelRequest = {
			command: wrapped.command,
			timeoutMs: request.timeoutMs,
			...(wrapped.cwd ? { cwd: wrapped.cwd } : {}),
			...(wrapped.env ? { env: wrapped.env } : {}),
		};
		if (transport.kind !== "ssh") {
			return channel.run(runRequest);
		}
		return runWithSshRetry(() => channel.run(runRequest), request.timeoutMs ?? 0);
	};

	return {
		name: `${channel.name}:${transport.kind}`,
		run(request) {
			const result = queue.then(() => send(request));
			// A failed command must not poison the queue; it only has to keep its place in line.
			queue = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		},
		/**
		 * Start a job that outlives this call — on a distro workspace, **inside the guest**, which is the level the
		 * job itself runs at: upstream proot (what this app bundles) leaves its tracees running when the tracer
		 * exits, so a backgrounded job survives the command that started it, and the pid file lands in the guest's
		 * own job directory where the probe can read it back over the same channel.
		 *
		 * SSH workspaces deliberately do not get this. Nothing on a real server reaps an orphaned job, so a command that
		 * redirects its own output (`make > build.log 2>&1 &`) already survives there; what it lacks is only our answer
		 * before the job ends, and inventing a second delivery path for that is not this change's job.
		 */
		launchDetached:
			transport.kind === "ssh"
				? undefined
				: (request) =>
						launchDetachedOn((runRequest) => channel.run(runRequest), detachedJobBody(request.command), {
							...(request.cwd ? { cwd: request.cwd } : {}),
							...(request.env ? { env: request.env } : {}),
						}),
		dispose: () => channel.dispose?.(),
	};
}

