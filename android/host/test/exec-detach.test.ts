/**
 * Whether a command that asks to run in the background really does.
 *
 * The device behaviour this encodes was measured, not assumed: inside a proot-distro workspace every backgrounded job
 * died within a second of the call returning — that proot was a Termux fork that traced with `--kill-on-exit` and took
 * its whole tree with it. The app bundles **upstream** proot (v5.5.0), which leaves tracees running when the tracer
 * exits, so the job is launched as its own task **inside the guest** and survives the command that started it. These
 * tests are mostly about **which level a script was handed to, and what was never awaited**, neither of which a fake
 * that only answers commands can catch by accident.
 */

import { describe, expect, test } from "bun:test";
import {
	type CommandBridge,
	createAppCommandChannel,
	type ShellChannel,
	type ShellChannelRequest,
	type ShellChannelResponse,
} from "../src/exec/channel";
import {
	detachedJobBody,
	detachedJobPaths,
	detachedLauncherScript,
	parseDetachedProbe,
	wantsDetachedRun,
} from "../src/exec/detach";
import { createTargetChannel, createTargetTransport } from "../src/exec/target-transport";
import { ShellChannelBackend } from "../src/exec/shell-backend";
import { ExecutionTargetError, type ExecutionTargetProfile, type ExecutionTargetKind } from "../src/exec/types";

function profile(kind: ExecutionTargetKind = "proot"): ExecutionTargetProfile {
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
}

/** Is this the launcher task, as opposed to the probe that reads its pid file? */
function isLauncher(command: string): boolean {
	return command.includes("printf %s $$ >");
}

/**
 * A bridge that records every request and answers with `probeAnswer`.
 *
 * The launcher's answer is withheld by default — a promise that never settles — because that is the real shape: the
 * channel replies when the job ends. Any test that completes has therefore proven the launch was not waited on.
 */
function scriptedBridge(probeAnswer: string, options: { unavailable?: boolean; hangLaunch?: boolean } = {}) {
	const sent: Sent[] = [];
	const bridge: CommandBridge = {
		runCommand(request) {
			sent.push({
				command: request.command,
				...(request.cwd ? { cwd: request.cwd } : {}),
				timeoutMs: request.timeoutMs,
			});
			if (options.hangLaunch !== false && isLauncher(request.command)) {
				return new Promise<Awaited<ReturnType<CommandBridge["runCommand"]>>>(() => undefined);
			}
			return Promise.resolve({
				stdout: probeAnswer,
				stderr: options.unavailable ? "the distro is not available" : "",
				exitCode: 0,
				...(options.unavailable ? { unavailable: true } : {}),
			});
		},
	};
	return { sent, channel: createAppCommandChannel(bridge) };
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
});

describe("detachedLauncherScript", () => {
	const paths = detachedJobPaths("/tmp/jobs");

	test("records the pid, then becomes the job, with all three fds out of the pipe", () => {
		const script = detachedLauncherScript("sleep 600", paths);
		expect(script).toContain("mkdir -p '/tmp/jobs' || exit 1");
		// The pid file has to be written by the launcher: after `exec` there is nothing left of it to write anything.
		expect(script.indexOf("printf %s $$ >")).toBeLessThan(script.indexOf("exec sh -c"));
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
		expect(script).toContain(`exec sh -c 'cd server; node index.js';`);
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
		// An error page or a half-written line is not evidence of anything, so it is never read as "started".
		expect(parseDetachedProbe("", paths).state).toBe("unknown");
		expect(parseDetachedProbe("bash: syntax error near `['", paths).state).toBe("unknown");
	});
});

describe("a backgrounded run_commands call", () => {
	test("answers from the probe without waiting for the job it started", async () => {
		const { sent, channel } = scriptedBridge("CLINE_DETACH running 4242\n");
		const backend = new ShellChannelBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "sleep 600 &" });

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("pid 4242");
		expect(result.stdout).toContain(".cline/jobs/");
		// The answer has to carry how to check on the job and how to stop it: with no registry or RPCs, that text is the
		// whole interface, and a model left guessing spends turns discovering that proot keeps the job alive behind it.
		expect(result.stdout).toContain("kill -0 4242");
		expect(result.stdout).toContain("and its children");
		// The launcher is fire-and-forget and the call still returned: that is the whole point of the shape.
		expect(sent.filter((request) => isLauncher(request.command))).toHaveLength(1);
		expect(sent.filter((request) => !isLauncher(request.command))).toHaveLength(1);
	});

	test("does not put a backgrounded job inside the timeout wrapper that would kill it", async () => {
		const { sent, channel } = scriptedBridge("CLINE_DETACH running 9\n");
		const backend = new ShellChannelBackend({ profile: profile(), channel });

		await backend.exec({ command: "npm run dev &", timeoutMs: 5_000 });

		expect(sent[0]?.command.startsWith("timeout ")).toBe(false);
		expect(sent[0]?.command).toContain("npm run dev");
	});

	test("shows the log when the job died immediately, because that is all there is to go on", async () => {
		const { channel } = scriptedBridge("CLINE_DETACH exited 12\nsh: npm: not found\n");
		const backend = new ShellChannelBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "nohup npm run dev" });

		expect(result.stdout).toContain("exited");
		expect(result.stdout).toContain("sh: npm: not found");
	});

	test("turns a refusal into channel_unavailable rather than a job that never was", async () => {
		const { channel } = scriptedBridge("", { unavailable: true });
		const backend = new ShellChannelBackend({ profile: profile(), channel });

		const error = await backend.exec({ command: "sleep 600 &" }).catch((caught) => caught);
		expect(error).toBeInstanceOf(ExecutionTargetError);
		expect((error as ExecutionTargetError).code).toBe("channel_unavailable");
	});

	test("leaves an ordinary command on the ordinary path, with its output", async () => {
		const { sent, channel } = scriptedBridge("hello\n");
		const backend = new ShellChannelBackend({ profile: profile(), channel });

		const result = await backend.exec({ command: "echo hello" });

		expect(result.stdout.trim()).toBe("hello");
		expect(sent).toHaveLength(1);
		expect(sent[0]?.command.startsWith("timeout ")).toBe(true);
	});
});

describe("where a distro job is launched", () => {
	/** The app channel under a proot transport, recording what reached the guest. */
	function distroSetup(probeAnswer: string): { sent: Sent[]; backend: ShellChannelBackend } {
		const sent: Sent[] = [];
		const raw: ShellChannel = {
			name: "fake-app",
			async run(request: ShellChannelRequest): Promise<ShellChannelResponse> {
				sent.push({ command: request.command, timeoutMs: request.timeoutMs });
				return { stdout: probeAnswer, stderr: "", exitCode: 0 };
			},
		};
		const transport = createTargetTransport({ kind: "proot", prootDistro: "alpine" });
		const backend = new ShellChannelBackend({
			profile: profile("proot"),
			channel: createTargetChannel(raw, transport),
		});
		return { sent, backend };
	}

	test("launches inside the guest, where upstream proot leaves the job running", async () => {
		const { sent, backend } = distroSetup("CLINE_DETACH running 77\n");

		const result = await backend.exec({ command: "node server.js &" });

		expect(result.stdout).toContain("pid 77");
		const launcher = sent.find((request) => isLauncher(request.command));
		expect(launcher?.command).toContain("node server.js");
		// No launcher line, no `sh -c` of its own around the folded script: the guest's `sh -c` comes from
		// `ProotRuntime.buildArgv` on the Kotlin side, so the launcher script is the bare guest command.
		expect(launcher?.command).not.toContain("proot-distro");
	});

	test("keeps the background operator out of the job body, which exec would run in the foreground", async () => {
		// `detachedJobBody` still strips the `&` and any `nohup`/`setsid`: `exec make &` backgrounds the exec instead
		// of running the job, and keeping `setsid` would put its own fork between the pid we record and the process a
		// later `kill` is meant to reach.
		const { sent, backend } = distroSetup("CLINE_DETACH running 77\n");

		await backend.exec({ command: "sleep 600 &" });

		const launcher = sent.find((request) => isLauncher(request.command))?.command ?? "";
		expect(launcher).toContain("sleep 600");
		expect(launcher).not.toContain("sleep 600 &");
	});

	test("does the same for nohup, whose fork would break `kill` on the recorded pid", async () => {
		const { sent, backend } = distroSetup("CLINE_DETACH running 78\n");

		await backend.exec({ command: "nohup npm run dev" });

		const launcher = sent.find((request) => isLauncher(request.command))?.command ?? "";
		expect(launcher).toContain("npm run dev");
		expect(launcher).not.toContain("nohup");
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
		const ssh = new ShellChannelBackend({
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