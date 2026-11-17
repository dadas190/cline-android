/**
 * Where a command actually runs.
 *
 * The workspace a user picks is not necessarily on the shell this app can reach directly: it may live inside a
 * proot-distro userspace distro, or on a machine reachable only over SSH. Both are the *same* problem — one POSIX
 * shell that is not the one `com.termux.RUN_COMMAND` gives us — and both are solved without installing anything on
 * the far side: prefix the composed script with the launcher that gets us into that shell.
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

import type { ShellChannel } from "./channel";
import { shq } from "./shell";
import { ExecutionTargetError, type ExecutionTargetKind } from "./types";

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

/** Fail the connection rather than wait forever on an unreachable host or a dead network. */
export const SSH_CONNECT_TIMEOUT_SECONDS = 10;
export const SSH_KEEPALIVE_SECONDS = 15;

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

function sshTransport(host: string, port: number | undefined, user: string | undefined): TargetTransport {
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
	return sshTransport(host, port, user || undefined);
}

/**
 * A `ShellChannel` that runs every request through a transport.
 *
 * This is what lets `TermuxRunCommandBackend` — which composes POSIX scripts and parses their framed output — work
 * unchanged against a distro or a remote host: only the delivery of the script changes. A termux transport returns
 * the channel untouched, so the common case keeps the exact call path it had before this file existed.
 */
export function createTargetChannel(channel: ShellChannel, transport: TargetTransport): ShellChannel {
	if (transport.kind === "termux") {
		return channel;
	}
	return {
		name: `${channel.name}:${transport.kind}`,
		async run(request) {
			const wrapped = transport.wrap({
				command: request.command,
				...(request.cwd ? { cwd: request.cwd } : {}),
				...(request.env ? { env: request.env } : {}),
			});
			return channel.run({
				command: wrapped.command,
				timeoutMs: request.timeoutMs,
				...(wrapped.cwd ? { cwd: wrapped.cwd } : {}),
				...(wrapped.env ? { env: wrapped.env } : {}),
			});
		},
		dispose: () => channel.dispose?.(),
	};
}

/**
 * Where a proot distro's filesystem sits from Termux's side.
 *
 * proot-distro installs each rootfs under a fixed path in Termux's home, so a guest path maps onto a real Termux
 * path by prefixing it. Only one thing needs this: opening a file for the user has to name it where Android's viewer
 * can read it, and inside the guest there is nothing that can hand a file to Android.
 */
export const PROOT_ROOTFS_PREFIX = "/data/data/com.termux/files/home/usr/var/lib/proot-distro/installed-rootfs";

/** Translate a guest path to its Termux-side location, or undefined when the distro name is unusable. */
export function prootRootfsPath(distro: string | undefined, guestPath: string): string | undefined {
	if (!distro || !DISTRO_NAME.test(distro) || !guestPath.startsWith("/")) {
		return undefined;
	}
	return `${PROOT_ROOTFS_PREFIX}/${distro}${guestPath}`;
}

