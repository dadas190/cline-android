/**
 * Where a command actually runs.
 *
 * The workspace a user picks is not necessarily on the shell this app can reach directly: it may live inside a
 * proot-distro userspace distro, or on a machine reachable only over SSH. Both are the *same* problem — one POSIX
 * shell that is not the one `com.termux.RUN_COMMAND` gives us — and both are solved without installing anything on
 * the far side: prefix the composed script with the launcher that gets us into that shell.
 *
 * An SSH workspace has two delivery paths and only one of them needs Termux. `sshTransport` prefixes the script with an
 * `ssh` command run inside Termux; `nativeSshTransport` hands it to the app's own SSH client (JSch, in
 * `app/src/main/kotlin/ai/cline/host/NativeSsh.kt`), which is what lets a phone with no Termux at all work on a remote
 * project. Which one runs is the caller's decision, recorded on `TargetDescriptor.ssh.delivery`.
 *
 * Three rules shape this file:
 *
 *  1. **Nothing runs on the far side but a shell plus coreutils.** No helper binary, no daemon, no agent. Every
 *     operation the backend composes (read, write, search) is already plain shell, so it travels as text.
 *  2. **Everything the user typed is data.** Distro names and SSH hosts land in a command line, so they are matched
 *     against an allow-pattern *and* quoted. A name that fails the pattern throws rather than being passed through —
 *     an SSH host is the one field where "unexpected characters" means someone else's shell.
 *  3. **The far side runs `sh`, not whatever the user's login shell is.** `ssh host cmd` executes through
 *     `$SHELL -c`, so a fish or csh default would choke on our POSIX script; and a `.bashrc` that echoes would
 *     corrupt a framed stdout. Both transports therefore hand the script to an explicit `sh -c`.
 */

import { detachedJobBody } from "./detach";
import { launchDetachedOn, type ShellChannel, type ShellChannelRequest, type ShellChannelResponse } from "./channel";
import { shq } from "./shell";
import { ExecutionTargetError, type ExecutionTargetKind, type ExecutionTargetProfile } from "./types";

/** The fields of an `ExecutionTargetProfile` that decide where commands run. */
export interface TargetDescriptor {
	kind?: ExecutionTargetKind;
	workspaceRoot?: string;
	/** proot-distro name or alias, e.g. "debian". Only for kind === "termux-proot". */
	prootDistro?: string;
	/** Guest user to run as; proot-distro defaults to the distro's root. */
	prootUser?: string;
	ssh?: {
		host?: string;
		port?: number;
		user?: string;
		/**
		 * The private key to authenticate with, **as a path Termux can read** —
		 * `<Termux home>/.ssh/cline-<connection id>` for a connection saved in the app. Only meaningful when `delivery`
		 * is `"termux"`: the native client keeps its own keys in app-private storage and needs no path.
		 *
		 * It has to travel with the workspace. ssh only offers its *default* identities (`~/.ssh/id_*`) unless told
		 * otherwise, and the key this app generates is deliberately named per connection so forgetting one cannot
		 * silently orphan another — which means a transport that leaves `-i` out authenticates with nothing and fails
		 * every command, while the screens keep working.
		 */
		identityFile?: string;
		/**
		 * How the composed script reaches the far side.
		 *
		 * `"termux"` (the default) builds an `ssh …` command line for Termux to run, using [identityFile] — or the
		 * account's own `~/.ssh` when that is absent. `"native"` emits a bare `sh -c '<script>'` with **no host on it**
		 * and relies on the app to deliver it over its own SSH client (JSch, `NativeSsh`), which needs [connectionId] to
		 * know which key: the Kotlin side only takes that path when both are present, so a half-filled descriptor can
		 * never run a remote script on the phone.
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
 * script — leaving them set would make the Termux layer try to enter a path that only exists inside the guest or on
 * the remote host, which it refuses before anything runs.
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
/**
 * An identity file, as an absolute path with nothing a shell could re-interpret in it. `shq` still quotes it —
 * this is the belt: a path that needs quoting beyond `'…'` (a newline, a `$`) is a misconfiguration, not something
 * to pass through and hope over.
 */
const IDENTITY_FILE = /^\/[A-Za-z0-9._/-]{1,255}$/;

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
 *
 * When even the retries run out, [TargetChannelOptions.onConnectionLost] is reported with the raw failure: the
 * connection is not coming back within this command's budget, and the host stops the turn on it rather than
 * letting the model keep stepping over a dead target.
 */
async function runWithSshRetry(
	run: () => Promise<ShellChannelResponse>,
	timeoutMs: number,
	onConnectionLost?: (detail: string) => void,
): Promise<ShellChannelResponse> {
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
			// Give-up, not an ordinary failure: the retries are spent and the connection is gone. Reported before
			// the caller receives what looks like a command result, and with the raw failure — the note below is
			// ours, not the server's.
			onConnectionLost?.(result.stderr ?? "");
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

/** The identity transport: the command already runs where the project is. */
function termuxTransport(root: string | undefined): TargetTransport {
	return {
		kind: "termux",
		wrap: (request) => ({
			command: request.command,
			...(request.cwd ? { cwd: request.cwd } : {}),
			...(request.env ? { env: request.env } : {}),
		}),
		describe: () => `Termux${root ? ` (${root})` : ""}`,
	};
}

function prootTransport(distro: string, user: string | undefined, root: string | undefined): TargetTransport {
	const launcher = ["proot-distro", "login", distro];
	if (user) {
		launcher.push("--user", user);
	}
	// `--` is what tells proot-distro the rest is the guest command rather than its own options.
	launcher.push("--", "sh", "-c");
	return {
		kind: "termux-proot",
		wrap: (request) => ({ command: `${launcher.join(" ")} ${shq(farSideScript(request))}` }),
		describe: () => `proot-distro ${distro}${user ? ` as ${user}` : ""}${root ? ` (${root})` : ""}`,
	};
}

/**
 * The SSH transport that needs nothing installed: hand the composed script to the app's own client.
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

function sshTransport(
	host: string,
	port: number | undefined,
	user: string | undefined,
	identityFile: string | undefined,
): TargetTransport {
	const options = [
		// Never prompt: a password or host-key question inside RUN_COMMAND has no terminal to answer on, so the
		// command would hang until Termux's watchdog killed it. Failing fast with "BatchMode" in the message is what
		// points a user at `ssh-copy-id` in Termux.
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`,
		"-o",
		`ServerAliveInterval=${SSH_KEEPALIVE_SECONDS}`,
		// No tty: with one, the server prints a motd and translates newlines to CRLF, and both land inside a frame
		// the backend parses byte for byte.
		"-T",
	];
	if (identityFile) {
		// The key this app generated for the connection is named per connection (`cline-<id>`), so it is not one of
		// the identities ssh offers by itself. Without this flag an SSH workspace authenticates with nothing and every
		// tool call fails — even minutes after the app's own connection test succeeded, because that test builds its
		// own command line (`SshTarget.command`) and passes the key. See `TargetDescriptor.ssh`.
		options.push("-i", shq(identityFile));
	}
	if (port !== undefined) {
		options.push("-p", String(port));
	}
	const target = user ? `${user}@${host}` : host;
	return {
		kind: "ssh",
		wrap: (request) => ({
			// Two levels of quoting, both from `shq`: the outer one carries the script across Termux's `bash -c`, the
			// inner one makes the remote run it with `sh` rather than with the user's login shell.
			command: `ssh ${options.join(" ")} ${shq(target)} ${shq(`sh -c ${shq(farSideScript(request))}`)}`,
		}),
		describe: () => `ssh ${target}${port !== undefined ? `:${port}` : ""}`,
	};
}
/**
 * Build the transport for a workspace.
 *
 * Throws `ExecutionTargetError("unsupported")` when a target names a kind it cannot run — a proot workspace with no
 * distro, an SSH workspace with no host, or a name that is not a name. Callers must treat that as "this device has
 * no usable execution target" rather than booting half a host: tools would otherwise fail later, somewhere that
 * reads like a bug in the tool instead of a missing setting.
 */
export function createTargetTransport(target?: TargetDescriptor | null): TargetTransport {
	const kind = target?.kind ?? "termux";
	const root = target?.workspaceRoot;
	if (kind === "termux") {
		return termuxTransport(root);
	}
	if (kind === "termux-proot") {
		const distro = (target?.prootDistro ?? "").trim();
		if (!distro) {
			throw new ExecutionTargetError(
				"unsupported",
				"A proot workspace needs a distro name (`proot-distro list` shows them); none was configured.",
			);
		}
		if (!DISTRO_NAME.test(distro)) {
			throw new ExecutionTargetError(
				"unsupported",
				`"${distro}" is not a usable proot-distro name: letters, digits, dot, dash and underscore only.`,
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
	const delivery = (target?.ssh?.delivery ?? "termux").trim().toLowerCase();
	if (delivery !== "native" && delivery !== "termux") {
		throw new ExecutionTargetError(
			"unsupported",
			`SSH delivery must be "native" or "termux"; "${delivery}" is neither.`,
		);
	}
	if (delivery === "native") {
		return nativeSshTransport(host, port, user || undefined);
	}
	const identity = (target?.ssh?.identityFile ?? "").trim();
	if (identity && !IDENTITY_FILE.test(identity)) {
		throw new ExecutionTargetError(
			"unsupported",
			`"${identity}" is not a usable SSH identity file: an absolute path of letters, digits, dot, dash, underscore and slash.`,
		);
	}
	return sshTransport(host, port, user || undefined, identity || undefined);
}

/**
 * A `ShellChannel` that runs every request through a transport.
 *
 * This is what lets `TermuxRunCommandBackend` — which composes POSIX scripts and parses their framed output — work
 * unchanged against a distro or a remote host: only the delivery of the script changes. A termux transport returns
 * the channel untouched, so the common case keeps the exact call path it had before this file existed.
 */
/** Knobs for the wrapped channel. A termux target ignores them entirely — it returns the channel untouched. */
export interface TargetChannelOptions {
	/**
	 * Called exactly once when an ssh command could not be delivered even after the retries in
	 * [SSH_RETRY_DELAYS_MS] ran out: the connection to the workspace is gone, and this is no longer a command
	 * failure the model can work around. The host uses it to stop the current turn with a retryable error.
	 * The detail is the raw failure text from the last attempt, before the give-up note is appended.
	 */
	onConnectionLost?: (detail: string) => void;
}

export function createTargetChannel(
	channel: ShellChannel,
	transport: TargetTransport,
	options?: TargetChannelOptions,
): ShellChannel {
	if (transport.kind === "termux") {
		return channel;
	}

	/**
	 * One command in flight per target.
	 *
	 * Each call is a fresh `ssh` handshake, and callers do overlap: the fs shim reads rules and
	 * `AGENTS.md` off the target while a tool call runs, and the SDK can issue tool calls concurrently. A
	 * server that caps unauthenticated connections (`MaxStartups`, sshguard, a port forward through
	 * consumer NAT) answers the second handshake by dropping it during key exchange —
	 * `kex_exchange_identification: read: Connection reset by peer` — which reads like an authentication
	 * problem and makes every agent command fail while a single hand-checked "Test" from the picker
	 * succeeds. One at a time also keeps two framed outputs from interleaving in the Termux answer, which
	 * `parseFrame` has no way to untangle.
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
			// Rebuilt field by field like everything else here, so the launch marker has to be listed by name:
			// dropped here it would ride the daemon channel, where the request's own budget is a real `timeout`
			// kill — and the distro workspace the detach path exists for would keep losing its jobs to it.
			...(request.background ? { background: true } : {}),
		};
		if (transport.kind !== "ssh") {
			return channel.run(runRequest);
		}
		return runWithSshRetry(() => channel.run(runRequest), request.timeoutMs ?? 0, options?.onConnectionLost);
	};

	return {
		name: `${channel.name}:${transport.kind}`,
		run(request) {
			// Fire-and-forget launches skip the queue: nobody reads their answer, and the answer only arrives when
			// the job ends (or the launch task's watchdog gives up on it) — chaining it would park every command
			// behind it for exactly as long as the job runs, which is the lane stall the launch routing removes.
			// Nothing is lost by dropping the ordering: the probe polls the job's pid file for seconds, and the
			// pid/log paths carry a random suffix, so concurrent launches cannot collide.
			if (request.background) {
				return send(request);
			}
			const result = queue.then(() => send(request));
			// A failed command must not poison the queue; it only has to keep its place in line.
			queue = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		},
		/**
		 * Start a job that outlives this call — on a distro workspace, **outside** the guest, because proot's
		 * `--kill-on-exit` takes down everything below it when the command that started the job returns (measured: the
		 * child is alive for every second its launcher runs and gone the moment after). So the wrapped line —
		 * `proot-distro login <distro> -- sh -c …` — goes to Termux's own shell as a task of its own, exactly as a stdio
		 * MCP dial-in does, and the probe asks that same level how it went, since that is where the pid file lives.
		 *
		 * SSH workspaces deliberately do not get this. Nothing on a real server reaps an orphaned job, so a command that
		 * redirects its own output (`make > build.log 2>&1 &`) already survives there; what it lacks is only our answer
		 * before the job ends, and inventing a second delivery path for that is not this change's job.
		 */
		launchDetached:
			transport.kind === "ssh"
				? undefined
				: (request) =>
						launchDetachedOn(
							(runRequest) => channel.run(runRequest),
							// Strip the `&` / `nohup` **before** wrapping, not after. Left in, the guest shell backgrounds
							// the job and exits at once — and a proot that exits kills everything it traced, which is the
							// very reaper this whole path exists to get above. Verified on device: with the `&` inside the
							// guest script, the launched pid was dead within two seconds of the tool answering "running".
							transport.wrap({ ...request, command: detachedJobBody(request.command) }).command,
						),
		dispose: () => channel.dispose?.(),
	};
}

/**
 * Where a proot distro's filesystem sits from Termux's side.
 *
 * proot-distro 5.x assembles each container from OCI layers under `$PREFIX/var/lib/proot-distro/containers/<name>/`
 * and the guest root is the `rootfs` directory inside it. Read off a device rather than assumed: that path holds
 * `cache`, `containers`, `locks` and `sessions`, while upstream documents the older `installed-rootfs/<name>` tree as
 * something it re-roots into this layout on restore. The base used to be `files/home/usr/.../installed-rootfs`, which
 * exists on no install — so anything naming a distro path through it pointed at nothing.
 *
 * What needs this: transferring a file out of a guest (`exec/transfer.ts`) has to name it where the phone can read
 * it. A tapped file no longer does — its bytes are fetched over the transport, which already speaks guest paths,
 * and the viewer hand-off happens on the phone with a copy.
 */
export const PROOT_CONTAINERS_DIR = "/data/data/com.termux/files/usr/var/lib/proot-distro/containers";

/** Translate a guest path to its Termux-side location, or undefined when the distro name is unusable. */
export function prootRootfsPath(distro: string | undefined, guestPath: string): string | undefined {
	if (!distro || !DISTRO_NAME.test(distro) || !guestPath.startsWith("/")) {
		return undefined;
	}
	return `${PROOT_CONTAINERS_DIR}/${distro}/rootfs${guestPath}`;
}

/**
 * What the system prompt should call this workspace's environment.
 *
 * Mirrors `TargetCommands.label` on the Kotlin side, because the two name the same three things and a model told
 * "Termux" while inside an Alpine container reaches for a shell that is not there. A distro is named for the distro and
 * not for the tool hosting it: nothing in a guest's `/etc/os-release` is Termux's, and calling it Termux invites
 * commands that only exist on the phone. SSH names the far end the way `SshConnection.destination` does — that machine,
 * not this app, is where the commands run.
 */
export function environmentLabel(profile: ExecutionTargetProfile): string {
	if (profile.kind === "termux-proot") {
		// The name the picker recorded, which is what the distro is called everywhere else in the app.
		return profile.prootDistro || profile.name;
	}
	if (profile.kind === "ssh") {
		const ssh = profile.ssh;
		if (ssh?.host) {
			const user = ssh.user ? `${ssh.user}@` : "";
			// An absent port means ssh's own default, so it is not worth spending the model's attention on.
			const port = ssh.port !== undefined && ssh.port !== 22 ? `:${String(ssh.port)}` : "";
			return `${user}${ssh.host}${port}`;
		}
		return profile.name;
	}
	return "Termux";
}

