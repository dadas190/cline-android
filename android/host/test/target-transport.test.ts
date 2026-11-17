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
import { CWD_UNREACHABLE_EXIT, createTargetChannel, createTargetTransport, prootRootfsPath } from "../src/exec/target-transport";
import { ExecutionTargetError } from "../src/exec/types";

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
		expect(prootRootfsPath("debian", "/root/app/notes.md")).toBe(
			"/data/data/com.termux/files/home/usr/var/lib/proot-distro/installed-rootfs/debian/root/app/notes.md",
		);
	});

	test("refuses to invent a path when the distro is missing or its name is not one", () => {
		expect(prootRootfsPath(undefined, "/root/app")).toBeUndefined();
		expect(prootRootfsPath("bad distro", "/root/app")).toBeUndefined();
		expect(prootRootfsPath("debian", "relative/path")).toBeUndefined();
	});
});

