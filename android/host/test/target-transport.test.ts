/**
 * Where a command actually lands once the workspace is a distro or a remote box.
 *
 * These assert on the delivered command line rather than on behaviour, because that line *is* the behaviour: a `cwd`
 * that survives wrapping makes Termux try to enter a path that only exists in the guest, and an unquoted host is
 * someone else's shell. The payload cases re-parse the composed line with a POSIX splitter so a quoting mistake fails
 * here instead of on a device running half a command.
 */

import { describe, expect, test } from "bun:test";
import type { ShellChannel, ShellChannelRequest, ShellChannelResponse } from "../src/exec/channel";
import {
	CWD_UNREACHABLE_EXIT,
	createTargetChannel,
	createTargetTransport,
	environmentLabel,
	isTransientSshFailure,
	prootRootfsPath,
} from "../src/exec/target-transport";
import { ExecutionTargetError, type ExecutionTargetProfile } from "../src/exec/types";

/** Split a command line the way `sh` would: whitespace apart, honouring single quotes with the `'\''` escape. */
function shellArgs(line: string): string[] {
	const args: string[] = [];
	let current = "";
	let quoted = false;
	for (let index = 0; index < line.length; index++) {
		const char = line[index] ?? "";
		if (quoted) {
			if (char === "'" && line.slice(index + 1, index + 4) === `\\''`) {
				current += "'";
				index += 3;
			} else if (char === "'") {
				quoted = false;
			} else {
				current += char;
			}
			continue;
		}
		if (char === "'") {
			quoted = true;
		} else if (/\s/.test(char)) {
			if (current !== "") {
				args.push(current);
				current = "";
			}
		} else {
			current += char;
		}
	}
	if (current !== "") {
		args.push(current);
	}
	return args;
}

/** The last argument, which is where both transports put the payload. Empty rather than undefined for a bare line. */
function lastArg(args: string[]): string {
	return args[args.length - 1] ?? "";
}

/** Records what the channel underneath a transport was asked to run. */
function recordingChannel(): { channel: ShellChannel; requests: ShellChannelRequest[] } {
	const requests: ShellChannelRequest[] = [];
	return {
		requests,
		channel: {
			name: "fake",
			async run(request) {
				requests.push(request);
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		},
	};
}

/** The script the far side is told to run — the last quoted argument of a wrapped command. */
function farSideScript(wrappedCommand: string): string {
	return lastArg(shellArgs(wrappedCommand));
}
/** The same script again when ssh wraps it in its own `sh -c`, which the far side needs either way. */
function deliveredScript(wrappedCommand: string): string {
	const last = farSideScript(wrappedCommand);
	return last.startsWith("sh -c ") ? (shellArgs(last)[2] ?? "") : last;
}

describe("createTargetTransport", () => {
	test("leaves a Termux workspace exactly as it was, cwd and env included", () => {
		const transport = createTargetTransport({ kind: "termux", workspaceRoot: "/home/claude/app" });
		const wrapped = transport.wrap({ command: "echo hi", cwd: "/home/claude/app", env: { PATH: "/usr/bin" } });

		expect(wrapped).toEqual({ command: "echo hi", cwd: "/home/claude/app", env: { PATH: "/usr/bin" } });
		expect(transport.describe()).toBe("Termux (/home/claude/app)");
	});

	test("treats a missing target as Termux rather than failing the boot", () => {
		expect(createTargetTransport(null).kind).toBe("termux");
		expect(createTargetTransport(undefined).wrap({ command: "pwd" }).command).toBe("pwd");
	});

	test("prefixes the distro launcher and hands the script to sh, not to a login shell", () => {
		const transport = createTargetTransport({ kind: "termux-proot", prootDistro: "debian" });
		const wrapped = transport.wrap({ command: "make test", cwd: "/root/app" }).command;

		expect(shellArgs(wrapped).slice(0, 6)).toEqual(["proot-distro", "login", "debian", "--", "sh", "-c"]);
		expect(deliveredScript(wrapped)).toBe(
			`cd '/root/app' || { printf 'cline: cannot enter workspace %s\\n' '/root/app' >&2; exit ${CWD_UNREACHABLE_EXIT}; }\nmake test`,
		);
	});

	test("runs as the chosen guest user when one is configured", () => {
		const transport = createTargetTransport({ kind: "termux-proot", prootDistro: "alpine", prootUser: "build" });

		expect(shellArgs(transport.wrap({ command: "id" }).command).slice(0, 8)).toEqual([
			"proot-distro",
			"login",
			"alpine",
			"--user",
			"build",
			"--",
			"sh",
			"-c",
		]);
	});

	test("never prompts, fails fast, and takes no tty over ssh", () => {
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "build-box.example.com" } });
		const args = shellArgs(transport.wrap({ command: "ls" }).command);

		expect(args[0]).toBe("ssh");
		expect(args).toContain("BatchMode=yes");
		expect(args).toContain("ConnectTimeout=10");
		expect(args).toContain("-T");
		// The host is an argument of its own: a value containing a space could otherwise become two.
		expect(args).toContain("build-box.example.com");
		// The far side runs `sh -c <script>`, so a fish or csh login shell cannot break the script.
		expect(deliveredScript(lastArg(args))).toContain("ls");
	});

	test("keeps a non-default port and user out of the host field", () => {
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "10.0.0.8", port: 2222, user: "dev" } });
		const args = shellArgs(transport.wrap({ command: "pwd" }).command);

		expect(args[args.indexOf("-p") + 1]).toBe("2222");
		expect(args).toContain("dev@10.0.0.8");
		expect(transport.describe()).toBe("ssh dev@10.0.0.8:2222");
	});

	test("hands the script to the app's own client when the connection is delivered natively", () => {
		const transport = createTargetTransport({
			kind: "ssh",
			workspaceRoot: "/srv/app",
			ssh: { host: "10.0.0.8", port: 2222, user: "dev", delivery: "native", connectionId: "box-1" },
		});
		const wrapped = transport.wrap({ command: "pwd", cwd: "/srv/app" }).command;

		// No `ssh`, no destination, no options: host, port and key are arguments of a Kotlin call (`NativeSsh.run`), so
		// there is no command line for them to be misquoted on. What this layer still owes the far side is rule 3 — an
		// explicit `sh -c` holding the workspace `cd`.
		const args = shellArgs(wrapped);
		expect(args.slice(0, 2)).toEqual(["sh", "-c"]);
		expect(args).not.toContain("ssh");
		expect(wrapped).not.toContain("10.0.0.8");
		expect(deliveredScript(wrapped)).toStartWith("cd '/srv/app' ||");
		expect(transport.describe()).toBe("ssh dev@10.0.0.8:2222 (in-app client)");
	});

	test("leaves an ssh target with no delivery on Termux's ssh binary", () => {
		// Every SSH workspace saved before the in-app client existed carries no `delivery`, and its key is the one in
		// Termux's `~/.ssh`. Defaulting those to the app's own (not yet authorized) client would switch them all off.
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });

		expect(shellArgs(transport.wrap({ command: "pwd" }).command)[0]).toBe("ssh");
	});

	test("refuses an ssh delivery that is neither of the two names", () => {
		// A typo here would otherwise send a remote script to the phone, or a local one to a socket. Read from JSON
		// rather than written as a literal: this is what a hand-edited target file can hold, and TypeScript cannot be
		// allowed to pretend the value is impossible just because its own type says so.
		const mislabeled = JSON.parse('{"kind":"ssh","ssh":{"host":"box","delivery":"natve"}}');

		expect(() => createTargetTransport(mislabeled)).toThrow(ExecutionTargetError);
	});

	test("refuses a distro name that is not a name, rather than passing it to a shell", () => {
		for (const prootDistro of ["debian; rm -rf /", "$(id)", "deb'ian", "-x"]) {
			expect(() => createTargetTransport({ kind: "termux-proot", prootDistro })).toThrow(ExecutionTargetError);
		}
	});

	test("refuses an ssh host that could be someone else's shell", () => {
		for (const host of ["host; id", "user@host", "-oProxyCommand=evil", ""]) {
			expect(() => createTargetTransport({ kind: "ssh", ssh: { host } })).toThrow(ExecutionTargetError);
		}
	});

	test("refuses a port outside the valid range and a user name with metacharacters", () => {
		expect(() => createTargetTransport({ kind: "ssh", ssh: { host: "h", port: 0 } })).toThrow(ExecutionTargetError);
		expect(() => createTargetTransport({ kind: "ssh", ssh: { host: "h", port: 70_000 } })).toThrow(ExecutionTargetError);
		expect(() => createTargetTransport({ kind: "ssh", ssh: { host: "h", user: "a b" } })).toThrow(ExecutionTargetError);
	});

	test("names the missing field, because 'unsupported' alone sends people to the wrong setting", () => {
		expect(() => createTargetTransport({ kind: "termux-proot" })).toThrow(/distro name/);
		expect(() => createTargetTransport({ kind: "ssh" })).toThrow(/needs a host/);
	});
});

describe("the wrapped payload", () => {
	test("carries a command containing single quotes to the far side unchanged", () => {
		const tricky = `printf '%s\\n' 'it'"'"'s here'`;
		for (const target of [
			{ kind: "termux-proot" as const, prootDistro: "debian" },
			{ kind: "ssh" as const, ssh: { host: "box" } },
		]) {
			const transport = createTargetTransport({ ...target, workspaceRoot: "/root/app" });

			expect(deliveredScript(transport.wrap({ command: tricky }).command)).toEndWith(tricky);
		}
	});

	test("enters the workspace as its own statement, so every line of a multi-line script runs there", () => {
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });
		const script = deliveredScript(transport.wrap({ command: "line one\nline two", cwd: "/srv/app" }).command);

		expect(script.split("\n")[0]).toStartWith("cd '/srv/app' ||");
		expect(script).toContain(`exit ${CWD_UNREACHABLE_EXIT}`);
		expect(script).toEndWith("line one\nline two");
	});

	test("turns env entries into export lines and drops a key that is not an identifier", () => {
		const transport = createTargetTransport({ kind: "termux-proot", prootDistro: "debian" });
		const script = deliveredScript(transport.wrap({ command: "true", env: { CI: "1", "BAD-KEY": "x" } }).command);

		expect(script).toContain("export CI='1'");
		expect(script).not.toContain("BAD-KEY");
	});

	test("leaves no cwd or env on the command Termux is handed", () => {
		// Both are folded into the script. Passing them through as well would make the Termux layer try to enter a path
		// that exists only in the guest or on the remote host, and it refuses before anything runs.
		const proot = createTargetTransport({ kind: "termux-proot", prootDistro: "debian" });
		const ssh = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });

		expect(proot.wrap({ command: "true", cwd: "/root/app", env: { A: "b" } })).toEqual({ command: expect.any(String) });
		expect(ssh.wrap({ command: "true", cwd: "/srv/app" })).toEqual({ command: expect.any(String) });
	});
});

describe("createTargetChannel", () => {
	test("returns the very same channel for a Termux workspace", () => {
		const { channel } = recordingChannel();

		expect(createTargetChannel(channel, createTargetTransport({ kind: "termux" }))).toBe(channel);
	});

	test("keeps the timeout while wrapping what runs, and names itself after the target", async () => {
		const { channel, requests } = recordingChannel();
		const wrapped = createTargetChannel(channel, createTargetTransport({ kind: "ssh", ssh: { host: "box" } }));

		await wrapped.run({ command: "ls", cwd: "/srv/app", timeoutMs: 1234 });

		expect(wrapped.name).toBe("fake:ssh");
		expect(requests).toHaveLength(1);
		const sent = requests[0];
		if (!sent) {
			throw new Error("the channel underneath was never asked to run anything");
		}
		expect(sent.timeoutMs).toBe(1234);
		expect(sent.command.startsWith("ssh ")).toBe(true);
		expect(sent.cwd).toBeUndefined();
	});

	test("forwards dispose to the channel underneath it", async () => {
		let disposed = false;
		const channel: ShellChannel = {
			name: "fake",
			async run() {
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			dispose: () => {
				disposed = true;
			},
		};

		await createTargetChannel(channel, createTargetTransport({ kind: "termux-proot", prootDistro: "debian" })).dispose?.();

		expect(disposed).toBe(true);
	});
});

describe("prootRootfsPath", () => {
	test("maps a guest path onto where Termux can read it", () => {
		// proot-distro 5.x keeps each container at `<containers>/<name>/rootfs`; an older installed-rootfs tree does
		// not exist on a current install, so mapping into one pointed at nothing.
		expect(prootRootfsPath("debian", "/root/app/notes.md")).toBe(
			"/data/data/com.termux/files/usr/var/lib/proot-distro/containers/debian/rootfs/root/app/notes.md",
		);
	});

	test("refuses to invent a path when the distro is missing or its name is not one", () => {
		expect(prootRootfsPath(undefined, "/root/app")).toBeUndefined();
		expect(prootRootfsPath("bad distro", "/root/app")).toBeUndefined();
		expect(prootRootfsPath("debian", "relative/path")).toBeUndefined();
	});
});

describe("the identity file of a saved connection", () => {
	/** The key the app generated for one saved connection, where Termux's `ssh` can read it. */
	const connectionKey = "/data/data/com.termux/files/home/.ssh/cline-work-7";

	test("is passed to ssh, which would never pick it up on its own", () => {
		// One key per saved connection (`cline-<id>`) is not a name ssh offers by default — it tries `~/.ssh/id_*`
		// and whatever an agent holds. Without `-i`, a key the picker's test just authorized stays invisible to work,
		// which reads as "the test works but every command fails".
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "box", user: "root", identityFile: connectionKey } });
		const args = shellArgs(transport.wrap({ command: "ls" }).command);

		expect(args[args.indexOf("-i") + 1]).toBe(connectionKey);
	});

	test("is left out when the connection has none, so ssh uses its own defaults", () => {
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });

		expect(shellArgs(transport.wrap({ command: "ls" }).command)).not.toContain("-i");
	});

	test("refuses a path that could be someone else's shell", () => {
		const build = (identityFile: string) => () =>
			createTargetTransport({ kind: "ssh", ssh: { host: "box", identityFile } }).wrap({ command: "true" });

		expect(build("/home/root key")).toThrow(ExecutionTargetError);
		expect(build("/home/key; rm -rf /")).toThrow(ExecutionTargetError);
	});
});

describe("a dropped ssh handshake", () => {
	const kexReset = { stdout: "", exitCode: 255, stderr: "kex_exchange_identification: read: Connection reset by peer" };
	const sshTarget = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });

	/** A channel that answers with canned results in order, recording every request it was sent. */
	function scriptedChannel(results: ShellChannelResponse[]): { channel: ShellChannel; requests: ShellChannelRequest[] } {
		const requests: ShellChannelRequest[] = [];
		return {
			requests,
			channel: {
				name: "fake",
				async run(request) {
					requests.push(request);
					return results[Math.min(requests.length - 1, results.length - 1)] ?? { stdout: "", stderr: "", exitCode: 0 };
				},
			},
		};
	}

	test("is retryable; a refusal the server actually answered is not", () => {
		expect(isTransientSshFailure(kexReset)).toBe(true);
		expect(isTransientSshFailure({ exitCode: 255, stderr: "Connection timed out during banner exchange" })).toBe(true);
		expect(isTransientSshFailure({ exitCode: 255, stderr: "ssh: connect to host box port 2227: Connection refused" })).toBe(
			true,
		);
		// The server got as far as authentication and said no. Re-asking buries that message under retry noise.
		expect(isTransientSshFailure({ exitCode: 255, stderr: "Permission denied (publickey)." })).toBe(false);
		expect(isTransientSshFailure({ exitCode: 255, stderr: "Host key verification failed." })).toBe(false);
		// A command that ran and exited 255 itself must never be re-sent: it could double a write.
		expect(isTransientSshFailure({ exitCode: 255, stderr: "" })).toBe(false);
		expect(isTransientSshFailure({ exitCode: 1, stderr: "kex_exchange_identification" })).toBe(false);
	});

	test("is re-sent, and the command's real result is what comes back", async () => {
		const { channel, requests } = scriptedChannel([kexReset, { stdout: "notes.md\n", stderr: "", exitCode: 0 }]);
		const wrapped = createTargetChannel(channel, sshTarget);

		const result = await wrapped.run({ command: "ls", timeoutMs: 30_000 });

		expect(requests).toHaveLength(2);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("notes.md\n");
	});

	test("is not retried after the server refused the key", async () => {
		const { channel, requests } = scriptedChannel([{ stdout: "", exitCode: 255, stderr: "Permission denied (publickey)." }]);
		const wrapped = createTargetChannel(channel, sshTarget);

		const result = await wrapped.run({ command: "ls", timeoutMs: 30_000 });

		expect(requests).toHaveLength(1);
		expect(result.stderr).toBe("Permission denied (publickey).");
	});

	test("gives up inside the caller's timeout and says the command never ran", async () => {
		const { channel, requests } = scriptedChannel([kexReset]);
		const wrapped = createTargetChannel(channel, sshTarget);

		const result = await wrapped.run({ command: "ls", timeoutMs: 1_500 });

		// One retry fits in 1.5s (800ms); the next would not, and waiting it out would blow the caller's budget.
		expect(requests).toHaveLength(2);
		expect(result.exitCode).toBe(255);
		expect(result.stderr).toContain("kex_exchange_identification");
		expect(result.stderr).toContain("could not open a session after 2 attempt(s)");
	});

	test("never overlaps another command on the same target", async () => {
		// Two handshakes at once is how a server with a cap on unauthenticated connections (sshd's MaxStartups,
		// sshguard, consumer NAT) ends up answering every agent command with `kex_exchange_identification` while the
		// picker's single test connection succeeds. Overlap is real: the fs shim reads rules mid-turn.
		const gates: Array<() => void> = [];
		let live = 0;
		let peak = 0;
		const channel: ShellChannel = {
			name: "fake",
			run: () =>
				new Promise<ShellChannelResponse>((resolve) => {
					live++;
					peak = Math.max(peak, live);
					gates.push(() => {
						live--;
						resolve({ stdout: "", stderr: "", exitCode: 0 });
					});
				}),
		};
		const wrapped = createTargetChannel(channel, sshTarget);

		const first = wrapped.run({ command: "one", timeoutMs: 5_000 });
		const second = wrapped.run({ command: "two", timeoutMs: 5_000 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(gates).toHaveLength(1);

		gates[0]?.();
		await first;
		// The queued command only starts once the queue has been handed it, on the task after this one settles.
		await new Promise((resolve) => setTimeout(resolve, 0));
		gates[1]?.();
		await second;

		expect(peak).toBe(1);
	});

	test("reports the connection as lost exactly once when the give-up fires", async () => {
		// A give-up inside the caller's timeout settles without sleeping out `SSH_RETRY_DELAYS_MS`: the
		// first transient failure cannot fit even one retry (800ms into a 100ms budget), which is exactly
		// the shape a real command's small budget produces against a dead target.
		const { channel, requests } = scriptedChannel([kexReset, kexReset]);
		const lost: string[] = [];
		const wrapped = createTargetChannel(channel, sshTarget, { onConnectionLost: (detail) => lost.push(detail) });

		const result = await wrapped.run({ command: "ls", timeoutMs: 100 });

		expect(requests).toHaveLength(1);
		// Exactly once, with the raw failure — the give-up note is ours, not the server's, and the caller
		// needs the server's words to tell the phone's network from the host from the key.
		expect(lost).toEqual([kexReset.stderr]);
		expect(result.stderr).toContain("could not open a session");
	});

	test("stays quiet when a retry recovers the command", async () => {
		// A dropped handshake that the retry clears is a blip, not a lost connection: the command ran and
		// answered, and stopping a turn on it would punish a working workspace.
		const { channel } = scriptedChannel([kexReset, { stdout: "notes.md\n", stderr: "", exitCode: 0 }]);
		const lost: string[] = [];
		const wrapped = createTargetChannel(channel, sshTarget, { onConnectionLost: (detail) => lost.push(detail) });

		const result = await wrapped.run({ command: "ls", timeoutMs: 30_000 });

		expect(result.exitCode).toBe(0);
		expect(lost).toEqual([]);
	});

	test("does not report a loss for a refusal the server answered", async () => {
		// "Permission denied" is the server answering, not a lost connection: the failure is real
		// information for the model, and calling it a lost connection would stop the turn on it.
		const { channel } = scriptedChannel([{ stdout: "", exitCode: 255, stderr: "Permission denied (publickey)." }]);
		const lost: string[] = [];
		const wrapped = createTargetChannel(channel, sshTarget, { onConnectionLost: (detail) => lost.push(detail) });

		await wrapped.run({ command: "ls", timeoutMs: 30_000 });

		expect(lost).toEqual([]);
	});
});
describe("environmentLabel", () => {
	const profile = (overrides: Partial<ExecutionTargetProfile>): ExecutionTargetProfile => ({
		id: "w1",
		name: "Workspace",
		kind: "termux",
		workspaceRoot: "/srv/app",
		createdAtMs: 0,
		updatedAtMs: 0,
		...overrides,
	});

	test("calls a raw Termux workspace Termux, and nothing else", () => {
		expect(environmentLabel(profile({}))).toBe("Termux");
	});

	test("names a distro for the distro, never for the tool hosting it", () => {
		const label = environmentLabel(profile({ kind: "termux-proot", prootDistro: "alpine", name: "Alpine" }));

		expect(label).toBe("alpine");
		// The whole point of the field: a model told "Termux" while inside an Alpine container reaches for a shell
		// that is not there, and runs commands the guest does not have.
		expect(label.toLowerCase()).not.toContain("termux");
	});

	test("falls back to the workspace name when a distro profile carries no distro", () => {
		expect(environmentLabel(profile({ kind: "termux-proot", name: "Distro" }))).toBe("Distro");
	});

	test("names an SSH workspace for the machine the commands run on", () => {
		const label = environmentLabel(profile({ kind: "ssh", ssh: { host: "build-box", user: "root" } }));

		expect(label).toBe("root@build-box");
		expect(label.toLowerCase()).not.toContain("termux");
	});

	test("shows an SSH port only when it is not the default", () => {
		expect(environmentLabel(profile({ kind: "ssh", ssh: { host: "h", user: "u", port: 2222 } }))).toBe("u@h:2222");
		expect(environmentLabel(profile({ kind: "ssh", ssh: { host: "h", user: "u", port: 22 } }))).toBe("u@h");
	});

	test("falls back to the workspace name when an SSH profile carries no host", () => {
		expect(environmentLabel(profile({ kind: "ssh", name: "Build box" }))).toBe("Build box");
	});
});

