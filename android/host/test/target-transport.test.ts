/**
 * Where a command actually lands once the workspace is an in-app distro or a remote box.
 *
 * These assert on the delivered command line rather than on behaviour, because that line *is* the behaviour: a `cwd`
 * that survives wrapping makes the app's command layer try to enter a path that only exists in the guest or on the
 * remote host, and an unquoted host is someone else's shell. The payload cases re-parse the composed line with a POSIX
 * splitter so a quoting mistake fails here instead of on a device running half a command.
 */

import { describe, expect, test } from "bun:test";
import type { ShellChannel, ShellChannelRequest, ShellChannelResponse } from "../src/exec/channel";
import {
	CWD_UNREACHABLE_EXIT,
	createTargetChannel,
	createTargetTransport,
	isTransientSshFailure,
} from "../src/exec/target-transport";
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
	test("folds the workspace cd and the script into one bare script for the guest", () => {
		const transport = createTargetTransport({ kind: "proot", prootDistro: "debian", workspaceRoot: "/root/app" });
		const wrapped = transport.wrap({ command: "make test", cwd: "/root/app" }).command;

		// No launcher line, no `sh -c` of its own: the Kotlin side (`ProotRuntime.buildArgv`) is the `sh -c` boundary
		// for a guest, and wrapping here would only add a shell layer inside the one already running it.
		expect(wrapped).toBe(
			`cd '/root/app' || { printf 'cline: cannot enter workspace %s\\n' '/root/app' >&2; exit ${CWD_UNREACHABLE_EXIT}; }\nmake test`,
		);
		expect(transport.describe()).toBe("in-app distro debian (/root/app)");
	});

	test("names a configured guest user in the description, though the runtime runs the guest as its fake root", () => {
		const transport = createTargetTransport({ kind: "proot", prootDistro: "alpine", prootUser: "build" });

		expect(transport.describe()).toBe("in-app distro alpine as build");
	});

	test("refuses kinds this build cannot run, including the two it used to", () => {
		// A saved workspace from before the in-app runtime is migrated on the Kotlin side (WorkspaceProfile.fromJson);
		// anything still arriving here under an old name must fail loudly rather than boot half a host.
		expect(() => createTargetTransport(null)).toThrow(ExecutionTargetError);
		expect(() => createTargetTransport(undefined)).toThrow(ExecutionTargetError);
		expect(() => createTargetTransport({ kind: "termux" as never })).toThrow(/cannot run/);
		expect(() => createTargetTransport({ kind: "termux-proot" as never })).toThrow(/cannot run/);
	});

	test("hands the script to the app's own ssh client, with no host on it", () => {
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

	test("treats an ssh target with no delivery as native — the only route this build has", () => {
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });

		expect(shellArgs(transport.wrap({ command: "pwd" }).command).slice(0, 2)).toEqual(["sh", "-c"]);
	});

	test("refuses the delivery route this build no longer has", () => {
		// Read from JSON rather than written as literals: this is what a hand-edited or stale target file can hold,
		// and TypeScript cannot be allowed to pretend the values are impossible just because its types say so.
		const termuxDelivery = JSON.parse('{"kind":"ssh","ssh":{"host":"box","delivery":"termux"}}');
		const mislabeled = JSON.parse('{"kind":"ssh","ssh":{"host":"box","delivery":"natve"}}');

		expect(() => createTargetTransport(termuxDelivery)).toThrow(/no longer exists/);
		expect(() => createTargetTransport(mislabeled)).toThrow(ExecutionTargetError);
	});

	test("refuses a distro name that is not a name, rather than passing it to a shell", () => {
		for (const prootDistro of ["debian; rm -rf /", "$(id)", "deb'ian", "-x"]) {
			expect(() => createTargetTransport({ kind: "proot", prootDistro })).toThrow(ExecutionTargetError);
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
		expect(() => createTargetTransport({ kind: "proot" })).toThrow(/distro name/);
		expect(() => createTargetTransport({ kind: "ssh" })).toThrow(/needs a host/);
	});
});

describe("the wrapped payload", () => {
	test("carries a command containing single quotes to the far side unchanged", () => {
		const tricky = `printf '%s\\n' 'it'\"'\"'s here'`;
		// The in-app distro: the bare folded script *is* the payload — Kotlin's buildArgv hands it to the guest's `sh -c`.
		const proot = createTargetTransport({ kind: "proot", prootDistro: "debian", workspaceRoot: "/root/app" });
		expect(proot.wrap({ command: tricky }).command).toEndWith(tricky);
		// SSH: the script travels inside one `sh -c` argument.
		const ssh = createTargetTransport({ kind: "ssh", ssh: { host: "box" }, workspaceRoot: "/root/app" });
		expect(deliveredScript(ssh.wrap({ command: tricky }).command)).toEndWith(tricky);
	});

	test("enters the workspace as its own statement, so every line of a multi-line script runs there", () => {
		const transport = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });
		const script = deliveredScript(transport.wrap({ command: "line one\nline two", cwd: "/srv/app" }).command);

		expect(script.split("\n")[0]).toStartWith("cd '/srv/app' ||");
		expect(script).toContain(`exit ${CWD_UNREACHABLE_EXIT}`);
		expect(script).toEndWith("line one\nline two");
	});

	test("turns env entries into export lines and drops a key that is not an identifier", () => {
		const transport = createTargetTransport({ kind: "proot", prootDistro: "debian" });
		const script = transport.wrap({ command: "true", env: { CI: "1", "BAD-KEY": "x" } }).command;

		expect(script).toContain("export CI='1'");
		expect(script).not.toContain("BAD-KEY");
	});

	test("leaves no cwd or env fields on the command the channel is handed", () => {
		// Both are folded into the script. Passing them through as well would make the app's command layer try to enter
		// a path that exists only in the guest or on the remote host, and it refuses before anything runs.
		const proot = createTargetTransport({ kind: "proot", prootDistro: "debian" });
		const ssh = createTargetTransport({ kind: "ssh", ssh: { host: "box" } });

		expect(proot.wrap({ command: "true", cwd: "/root/app", env: { A: "b" } })).toEqual({ command: expect.any(String) });
		expect(ssh.wrap({ command: "true", cwd: "/srv/app" })).toEqual({ command: expect.any(String) });
	});
});

describe("createTargetChannel", () => {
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
		expect(sent.command.startsWith("sh -c ")).toBe(true);
		expect(sent.cwd).toBeUndefined();
	});

	test("hands the guest script through unwrapped, because the guest's sh is already the boundary", async () => {
		const { channel, requests } = recordingChannel();
		const wrapped = createTargetChannel(channel, createTargetTransport({ kind: "proot", prootDistro: "alpine" }));

		await wrapped.run({ command: "ls", timeoutMs: 999 });

		expect(wrapped.name).toBe("fake:proot");
		expect(requests[0]?.command).toBe("ls");
		expect(requests[0]?.timeoutMs).toBe(999);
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

		await createTargetChannel(channel, createTargetTransport({ kind: "proot", prootDistro: "debian" })).dispose?.();

		expect(disposed).toBe(true);
	});
});describe("a dropped ssh handshake", () => {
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
});

