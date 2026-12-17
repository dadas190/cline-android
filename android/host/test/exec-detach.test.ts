/**
 * Whether a command that asks to run in the background really does.
 *
 * The device behaviour this encodes was measured, not assumed: inside a proot distro a `setsid`'d child is alive for
 * every second its launcher runs and gone in the snapshot taken the instant after (`proot --kill-on-exit`), which is why
 * `&`, `nohup`, `setsid` and `disown` all failed identically. The fix launches the job as its own task at native level —
 * so these tests are mostly about **which level a script was handed to, and what was never awaited**, neither of which
 * a fake that only answers commands can catch by accident.
 */

import { describe, expect, test } from "bun:test";
import {
	createTermuxChannel,
	type ShellChannel,
	type ShellChannelRequest,
	type ShellChannelResponse,
	type TermuxRunCommandBridge,
} from "../src/exec/channel";
import {
	detachedJobBody,
	detachedJobPaths,
	detachedLauncherScript,
	parseDetachedProbe,
	unsupportedBackgroundingNote,
	wantsDetachedRun,
} from "../src/exec/detach";
import { createTargetChannel, createTargetTransport } from "../src/exec/target-transport";
import { TermuxRunCommandBackend } from "../src/exec/termux";
import { ExecutionTargetError, type ExecutionTargetProfile, type ExecutionTargetKind } from "../src/exec/types";
import { FakeTarget } from "./support/minishell";

function profile(kind: ExecutionTargetKind = "termux"): ExecutionTargetProfile {
	return {
		id: `${kind}-test`,
		name: kind,
		kind,
		workspaceRoot: "/root/cline-workspace",
		createdAtMs: 0,
		updatedAtMs: 0,
	};
}

/** What the transport was asked to run, in order. */
interface Sent {
	command: string;
	cwd?: string;
	timeoutMs: number;
	/** The fire-and-forget marker, when the request carried one. */
	background?: boolean;
}

/** Is this the launcher task, as opposed to the probe that reads its pid file? */
function isLauncher(command: string): boolean {
	// The launcher captures the job's pid off `$!` — the `printf %s $$` marker it used to carry is gone.
	return command.includes("jobpid=$!");
}

/**
 * A Termux bridge that records every request and answers with `probeAnswer`.
 *
 * The launcher's answer is withheld by default — a promise that never settles — because that is the real shape: Termux
 * replies when the job ends. Any test that completes has therefore proven the launch was not waited on.
 */
function scriptedBridge(probeAnswer: string, options: { unavailable?: boolean; hangLaunch?: boolean } = {}) {
	const sent: Sent[] = [];
	const bridge: TermuxRunCommandBridge = {
		runCommand(request) {
			sent.push({
				command: request.command,
				...(request.cwd ? { cwd: request.cwd } : {}),
				timeoutMs: request.timeoutMs,
				...(request.background ? { background: true } : {}),
			});
			if (options.hangLaunch !== false && isLauncher(request.command)) {
				return new Promise<Awaited<ReturnType<TermuxRunCommandBridge["runCommand"]>>>(() => undefined);
			}
			return Promise.resolve({
				stdout: probeAnswer,
				stderr: options.unavailable ? "Termux refused this app" : "",
				exitCode: 0,
				...(options.unavailable ? { unavailable: true } : {}),
			});
		},
	};
	return { sent, channel: createTermuxChannel(bridge) };
}

describe("wantsDetachedRun", () => {
	test("reads a trailing background operator as a request to keep running", () => {
		expect(wantsDetachedRun("npm run dev &")).toBe(true);
		expect(wantsDetachedRun("make && make test &")).toBe(true);
		expect(wantsDetachedRun("cd server && node index.js &   ")).toBe(true);
	});

	test("reads nohup and setsid as the same request, since they only mean that", () => {
		expect(wantsDetachedRun("nohup npm install")).toBe(true);
		expect(wantsDetachedRun("setsid python -m http.server")).toBe(true);
		expect(wantsDetachedRun("setsid -f ./worker.sh > /dev/null 2>&1")).toBe(true);
	});

	test("does not mistake sequencing, redirection or a word for backgrounding", () => {
		expect(wantsDetachedRun("make && make test")).toBe(false);
		expect(wantsDetachedRun("build > out.log 2>&1")).toBe(false);
		expect(wantsDetachedRun("echo 'a & b'")).toBe(false);
		expect(wantsDetachedRun(`grep "x&y" notes.txt`)).toBe(false);
		// A job that starts something and then finishes on its own still has an answer to return.
		expect(wantsDetachedRun("sleep 5 & echo started")).toBe(false);
		expect(wantsDetachedRun("nohupy --help")).toBe(false);
	});
});

describe("detachedJobBody", () => {
	test("removes the parts that asked for detachment, keeping the job and its own redirections", () => {
		expect(detachedJobBody("npm run dev &")).toBe("npm run dev");
		expect(detachedJobBody("make && make test &")).toBe("make && make test");
		expect(detachedJobBody("setsid sleep 600 >/dev/null 2>&1 </dev/null")).toBe("sleep 600 >/dev/null 2>&1 </dev/null");
		expect(detachedJobBody("nohup npm install")).toBe("npm install");
	});

	test("removes a trailing pid grab too — the launcher records the job's pid and waits it out", () => {
		// The shape people reach for when they want the pid, and the one that died silently on device: with the `&`
		// left in, the job backgrounds the work, echoes a pid and exits at once — the job's log is never even created.
		expect(detachedJobBody("nohup apt-get install -y build-essential > /tmp/apt.log 2>&1 & echo $!")).toBe(
			"apt-get install -y build-essential > /tmp/apt.log 2>&1",
		);
		expect(detachedJobBody("setsid npm run dev & echo $?")).toBe("npm run dev");
		// A quoted `&` inside the job is the job's business, not the detach path's.
		expect(detachedJobBody("nohup grep 'a & b' notes.txt & echo $!")).toBe("grep 'a & b' notes.txt");
	});

	test("keeps anything else that follows the background operator", () => {
		// `echo started` is real work, not a pid grab — dropping it would quietly change what the job does, so it
		// stays and the job's own answer speaks to what happened.
		expect(detachedJobBody("nohup sleep 5 & echo started")).toBe("sleep 5 & echo started");
	});
});

describe("unsupportedBackgroundingNote", () => {
	test("stays silent for the shapes the detach path carries", () => {
		expect(unsupportedBackgroundingNote("npm run dev &")).toBeNull();
		expect(unsupportedBackgroundingNote("nohup npm install")).toBeNull();
		expect(unsupportedBackgroundingNote("")).toBeNull();
		expect(unsupportedBackgroundingNote("echo hello")).toBeNull();
	});

	test("stays silent for sequencing, redirection and quoted operators", () => {
		expect(unsupportedBackgroundingNote("make && make test")).toBeNull();
		expect(unsupportedBackgroundingNote("build > out.log 2>&1")).toBeNull();
		expect(unsupportedBackgroundingNote("echo 'a & b'")).toBeNull();
	});

	test("notes a mid-script background job, which dies at the call boundary in silence", () => {
		// The field report's shape: a heartbeat loop backgrounded inside a larger script. The command itself exits 0,
		// nothing in the output says the job is gone, and the next tool call finds it dead — the agent spends turns
		// blaming its own command before the boundary is even suspected.
		const note = unsupportedBackgroundingNote(
			"rm -f /tmp/hb; nohup setsid --fork sh -c 'while :; do sleep 1; done' & sleep 3; ps aux | grep sleep",
		);
		expect(note).not.toBeNull();
		expect(note).toContain("killed when the command returns");
		expect(note).toContain("their own task");
		// The near-miss shape too: a `&` with real work after it is not the trailing-detach the path carries.
		expect(unsupportedBackgroundingNote("sleep 5 & echo started")).not.toBeNull();
	});
});

describe("detachedLauncherScript", () => {
	const paths = detachedJobPaths("/tmp/jobs");

	test("records the job's pid, waits it out, and writes its exit code to the log", () => {
		const script = detachedLauncherScript("sleep 600", paths);
		expect(script).toContain("mkdir -p '/tmp/jobs' || exit 1");
		// Backgrounded, not exec'd: `$!` is the job's own pid (the child execs through `proot-distro login` to
		// proot), so the pid file names the job rather than the waiter — a later `kill` reaches the job either way.
		expect(script.indexOf("sh -c 'sleep 600' & jobpid=$!")).toBeLessThan(script.indexOf(`printf %s "$jobpid" >`));
		// The code comes out of `wait` — a process cannot write down its own exit status, its parent can read it.
		expect(script.indexOf(`wait "$jobpid"; rc=$?;`)).toBeLessThan(script.indexOf("EXITED=%s at %s"));
		expect(script).toContain(`exit "$rc";`);
		// The trapped-signal handlers sit between the pid write and the wait: a task killed by TERM/INT/HUP
		// writes KILLED=<signal> before it goes, so "no EXITED line" never has to mean "unknown what happened".
		expect(script).toContain(`KILLED=TERM at %s`);
		expect(script).toContain(`KILLED=INT at %s`);
		expect(script).toContain(`KILLED=HUP at %s`);
		const trapIndex = script.indexOf("KILLED=TERM");
		expect(script.indexOf(`printf %s "$jobpid" >`)).toBeLessThan(trapIndex);
		expect(trapIndex).toBeLessThan(script.indexOf(`wait "$jobpid"`));
		expect(script).toMatch(/>>'\/tmp\/jobs\/[a-z0-9]+\.log' 2>&1 < \/dev\/null$/u);
	});

	test("makes the log's directory before opening it, or bash fails before anything runs", () => {
		// Bash sets up a group's redirections *before* executing its body, so a `mkdir -p` inside the braces never gets
		// to run: on device this killed every detached launch with "No such file or directory" and left no jobs
		// directory behind. The mkdir must be the first statement, outside the `{`.
		const script = detachedLauncherScript("sleep 600", paths);
		expect(script.startsWith("mkdir -p '/tmp/jobs' || exit 1; {")).toBe(true);
	});

	test("hands a multi-line or semicolon-bearing body to one shell, not to the launcher's own", () => {
		const script = detachedLauncherScript("cd server; node index.js", paths);
		expect(script).toContain(`sh -c 'cd server; node index.js' &`);
	});

	test("the launcher really runs: the job's pid in the pid file, its output and the EXITED line in the log", () => {
		// String assertions cannot show that `wait` hands the job's status to `rc`, that `$!` names the job rather
		// than the waiter, or that the group's redirect lands the job's output *and* the EXITED line in the log —
		// so run the exact script a device gets through the fake shell.
		const target = new FakeTarget();
		const result = target.run(detachedLauncherScript("echo job-output", paths));

		expect(result.exitCode).toBe(0);
		// Everything the job and the waiter print went to the log, not to the task's own stdout.
		expect(result.stdout).toBe("");
		expect(new TextDecoder().decode(target.read(paths.logPath) ?? new Uint8Array())).toBe(
			"job-output\nEXITED=0 at 1700000000\n",
		);
		// The pid file holds the job's pid — the fake hands out 4242 to the first backgrounded job.
		expect(new TextDecoder().decode(target.read(paths.pidPath) ?? new Uint8Array())).toBe("4242");
	});

	test("a failing job's exit code reaches the log and the task's own status", () => {
		// The report that started this: "the process exits and nothing records the code." On a device a signal
		// death reads as 128+N; here a plain `exit 3` stands in for any non-zero ending.
		const target = new FakeTarget();
		const result = target.run(detachedLauncherScript("exit 3", paths));

		expect(result.exitCode).toBe(3);
		expect(new TextDecoder().decode(target.read(paths.logPath) ?? new Uint8Array())).toBe(
			"EXITED=3 at 1700000000\n",
		);
	});
});

describe("parseDetachedProbe", () => {
	const paths = detachedJobPaths("/tmp/jobs");

	test("reads each answer the probe can give", () => {
		expect(parseDetachedProbe("CLINE_DETACH running 4242\n", paths)).toMatchObject({ state: "running", pid: 4242 });
		expect(parseDetachedProbe("CLINE_DETACH exited 7\nboom\n", paths)).toMatchObject({
			state: "exited",
			pid: 7,
			output: "boom",
		});
		expect(parseDetachedProbe("CLINE_DETACH unknown\n", paths).state).toBe("unknown");
		// A Termux error page or a half-written line is not evidence of anything, so it is never read as "started".
		expect(parseDetachedProbe("", paths).state).toBe("unknown");
		expect(parseDetachedProbe("bash: syntax error near `['", paths).state).toBe("unknown");
	});

	test("an ended job's tail carries the exit code the waiter recorded", () => {
		// The probe's "exited" answer tails the log, and the waiter has appended the code to it — the whole
		// completion signal this platform has without a registry.
		expect(parseDetachedProbe("CLINE_DETACH exited 7\nboom\nEXITED=3 at 1700000000\n", paths)).toMatchObject({
			state: "exited",
			pid: 7,
			output: "boom\nEXITED=3 at 1700000000",
		});
	});
});

describe("a backgrounded run_commands call", () => {
	test("answers from the probe without waiting for the job it started", async () => {
		const { sent, channel } = scriptedBridge("CLINE_DETACH running 4242\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "sleep 600 &" });

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("pid 4242");
		expect(result.stdout).toContain(".cline/jobs/");
		// The answer has to carry how to check on the job and how to stop it: with no registry or RPCs, that text is the
		// whole interface, and a model left guessing spends turns discovering that proot keeps the job alive behind it.
		expect(result.stdout).toContain("kill -0 4242");
		expect(result.stdout).toContain("and its children");
		// The completion signal and orphan discovery are part of that interface too: where the exit code will
		// appear, what a killed task leaves instead, and the directory that lists every job this app has launched.
		expect(result.stdout).toContain("EXITED=");
		expect(result.stdout).toContain("KILLED=");
		expect(result.stdout).toContain("~/.cline/jobs");
		// The launcher's answer was withheld and the call still returned: that is the whole point of the shape.
		expect(sent.filter((request) => isLauncher(request.command))).toHaveLength(1);
		expect(sent.filter((request) => !isLauncher(request.command))).toHaveLength(1);
	});

	test("does not put a backgrounded job inside the timeout wrapper that would kill it", async () => {
		const { sent, channel } = scriptedBridge("CLINE_DETACH running 9\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		await backend.exec({ command: "npm run dev &", timeoutMs: 5_000 });

		expect(sent[0]?.command.startsWith("timeout ")).toBe(false);
		expect(sent[0]?.command).toContain("npm run dev");
	});

	test("shows the log when the job died immediately, because that is all there is to go on", async () => {
		const { channel } = scriptedBridge("CLINE_DETACH exited 12\nsh: npm: not found\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "nohup npm run dev" });

		expect(result.stdout).toContain("exited");
		expect(result.stdout).toContain("sh: npm: not found");
	});

	test("reports the exit code the waiter recorded, when the log's tail has one", async () => {
		const { channel } = scriptedBridge("CLINE_DETACH exited 12\nsh: npm: not found\nEXITED=127 at 1700000000\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "nohup npm run dev" });

		expect(result.stdout).toContain("exit code 127");
		expect(result.stdout).toContain("sh: npm: not found");
	});

	test("says what a KILLED line means: the task died by signal, the job with it, no code recorded", async () => {
		// A trapped TERM/INT/HUP writes KILLED before the waiter goes. `exited` means the probe found the job's
		// pid dead too — both died, and the difference from a bare absence is that the signal is known.
		const { channel } = scriptedBridge("CLINE_DETACH exited 12\nKILLED=TERM at 1700000000\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "nohup npm run dev" });

		expect(result.stdout).toContain("killed (TERM)");
		expect(result.stdout).not.toContain("was not recorded");
	});

	test("says the code was not recorded when the log has no EXITED line", async () => {
		// A kill the shell cannot trap (SIGKILL) — or a waiter that never ran — leaves no line at all; absence is
		// a fact to report, not a gap to paper over.
		const { channel } = scriptedBridge("CLINE_DETACH exited 12\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "nohup npm run dev" });

		expect(result.stdout).toContain("was not recorded");
	});

	test("turns a refusal into channel_unavailable rather than a job that never was", async () => {
		const { channel } = scriptedBridge("", { unavailable: true });
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const error = await backend.exec({ command: "sleep 600 &" }).catch((caught) => caught);
		expect(error).toBeInstanceOf(ExecutionTargetError);
		expect((error as ExecutionTargetError).code).toBe("channel_unavailable");
	});

	test("leaves an ordinary command on the ordinary path, with its output", async () => {
		const { sent, channel } = scriptedBridge("hello\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "echo hello" });

		expect(result.stdout.trim()).toBe("hello");
		expect(sent).toHaveLength(1);
		expect(sent[0]?.command.startsWith("timeout ")).toBe(true);
	});

	test("marks the launch fire-and-forget, and only the launch", async () => {
		const { sent, channel } = scriptedBridge("CLINE_DETACH running 4242\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		await backend.exec({ command: "sleep 600 &" });

		// Kotlin routes `background: true` around the persistent command channel — onto a `RUN_COMMAND` task of its
		// own, where the request's timeout is a tracking budget and not a kill, and where nothing queues behind it.
		// The probe is an ordinary command that needs an answer, so it stays on the channel.
		expect(sent.find((request) => isLauncher(request.command))?.background).toBe(true);
		expect(sent.find((request) => !isLauncher(request.command))?.background).toBeUndefined();
	});
});

describe("where a distro job is launched", () => {
	/** A raw Termux channel under a proot transport, recording what reached the phone's own shell. */
	function distroSetup(probeAnswer: string): { sent: Sent[]; backend: TermuxRunCommandBackend } {
		const sent: Sent[] = [];
		const raw: ShellChannel = {
			name: "fake-termux",
			async run(request: ShellChannelRequest): Promise<ShellChannelResponse> {
				sent.push({
					command: request.command,
					timeoutMs: request.timeoutMs,
					...(request.background ? { background: true } : {}),
				});
				return { stdout: probeAnswer, stderr: "", exitCode: 0 };
			},
		};
		const transport = createTargetTransport({ kind: "termux-proot", prootDistro: "alpine" });
		const backend = new TermuxRunCommandBackend({
			profile: profile("termux-proot"),
			channel: createTargetChannel(raw, transport),
		});
		return { sent, backend };
	}

	test("starts the task above the guest, so proot's kill-on-exit cannot sweep it", async () => {
		const { sent, backend } = distroSetup("CLINE_DETACH running 77\n");

		const result = await backend.exec({ command: "node server.js &" });

		expect(result.stdout).toContain("pid 77");
		const launcher = sent.find((request) => isLauncher(request.command));
		expect(launcher?.command).toContain("proot-distro login alpine -- sh -c");
		expect(launcher?.command).toContain("node server.js");
	});

	test("keeps the background operator out of the guest, where it would kill the job", async () => {
		// The `&` has to be gone before the command is wrapped for the distro: inside the guest it means "start this and
		// let the shell exit", and a proot that exits takes its whole traced tree with it. This is the bug the device run
		// caught — the tool said "running" and the pid was dead two seconds later.
		const { sent, backend } = distroSetup("CLINE_DETACH running 77\n");

		await backend.exec({ command: "sleep 600 &" });

		const launcher = sent.find((request) => isLauncher(request.command))?.command ?? "";
		expect(launcher).toContain("sleep 600");
		expect(launcher).not.toContain("sleep 600 &");
	});

	test("does the same for nohup, which would otherwise be run inside the guest too", async () => {
		const { sent, backend } = distroSetup("CLINE_DETACH running 78\n");

		await backend.exec({ command: "nohup npm run dev" });

		const launcher = sent.find((request) => isLauncher(request.command))?.command ?? "";
		expect(launcher).toContain("npm run dev");
		expect(launcher).not.toContain("nohup");
	});

	test("a launch never holds the lane: the probe and everything after it still answer", async () => {
		// The transport queue serialises commands so framed outputs cannot interleave — but a launch's answer only
		// arrives when the job ends (or its watchdog gives up), so chaining it would park the probe, and every command
		// after it, behind a job that runs for minutes. That is the ~30 s lane stall measured on device, and this test
		// stands guard over the hang: the launcher below never settles, and the call still answers.
		const sent: Sent[] = [];
		const raw: ShellChannel = {
			name: "fake-termux",
			async run(request: ShellChannelRequest): Promise<ShellChannelResponse> {
				sent.push({
					command: request.command,
					timeoutMs: request.timeoutMs,
					...(request.background ? { background: true } : {}),
				});
				if (isLauncher(request.command)) {
					// The job runs for minutes. Nobody reads this answer — that is what makes it fire-and-forget.
					return new Promise<ShellChannelResponse>(() => undefined);
				}
				if (request.command.includes("echo second")) {
					return { stdout: "second\n", stderr: "", exitCode: 0 };
				}
				return { stdout: "CLINE_DETACH running 77\n", stderr: "", exitCode: 0 };
			},
		};
		const backend = new TermuxRunCommandBackend({
			profile: profile("termux-proot"),
			channel: createTargetChannel(raw, createTargetTransport({ kind: "termux-proot", prootDistro: "alpine" })),
		});

		const launched = await backend.exec({ command: "sleep 600 &" });
		expect(launched.stdout).toContain("pid 77");
		// The marker survived the target channel's field-by-field rebuild, so Kotlin can route the launch around the
		// channel instead of letting it ride — where the request's own budget is a real kill.
		expect(sent.find((request) => isLauncher(request.command))?.background).toBe(true);

		const second = await backend.exec({ command: "echo second" });
		expect(second.stdout.trim()).toBe("second");
		expect(sent.find((request) => request.command.includes("echo second"))?.background).toBeUndefined();
	});

	test("says so when a mid-script background job cannot survive the call, instead of letting it die silently", async () => {
		// The field report's shape, end to end: the command exits 0, nothing in the output says the job is gone, and
		// the next tool call finds it dead. The note turns that silence into an instruction the model can act on.
		const { backend } = distroSetup("ok\n");

		const result = await backend.exec({
			command: "rm -f /tmp/hb; nohup sh -c 'sleep 30' & sleep 1; echo done",
		});

		expect(result.stdout.trim()).toBe("ok");
		expect(result.stderr).toContain("killed when the command returns");
		expect(result.stderr).toContain("their own task");
	});

	test("stays quiet about backgrounding on bare Termux, where the job is not reaped", async () => {
		// The note is scoped to the distro kind, where the reaper is measured. Bare Termux reparents the child under a
		// task that keeps running — warning there would be wrong, not just noisy.
		const { channel } = scriptedBridge("ok\n");
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "rm -f /tmp/hb; sleep 30 & sleep 1; echo done" });

		expect(result.stderr).toBe("");
		expect(result.stdout.trim()).toBe("ok");
	});

	test("advertises backgrounding per channel, so an SSH workspace does not promise it", async () => {
		const distro = distroSetup("CLINE_DETACH running 1\n");
		expect(distro.backend.capabilities.backgroundCommands).toBe(true);

		const sshSent: Sent[] = [];
		const raw: ShellChannel = {
			name: "fake-ssh",
			async run(request) {
				sshSent.push({ command: request.command, timeoutMs: request.timeoutMs });
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const ssh = new TermuxRunCommandBackend({
			profile: profile("ssh"),
			channel: createTargetChannel(raw, createTargetTransport({ kind: "ssh", ssh: { host: "build-box" } })),
		});

		expect(ssh.capabilities.backgroundCommands).toBe(false);
		await ssh.exec({ command: "make &" });
		// No launcher task there: the command went out as a normal wrapped call, exactly as it did before.
		expect(sshSent.some((request) => isLauncher(request.command))).toBe(false);
		expect(sshSent[0]?.command).toContain("make &");
	});
});
