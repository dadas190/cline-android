/**
 * Starting a command so that it outlives the tool call that started it.
 *
 * The agent asks for this with plain shell syntax — `make &`, `nohup npm run dev`, `setsid python -m http.server` — and
 * on this app's channels the launch needs one shape: its **own** task, dispatched through the same transport as every
 * other command, with a pid file written before the job's output is redirected. The answer then comes from a second,
 * quick command that reads that pid file, because the launch task itself only answers when the job ends — far too late
 * for a tool call.
 *
 * Why the guest is the right level for a distro workspace: this app bundles **upstream** proot (v5.5.0), which leaves
 * its tracees running when the tracer exits — the `--kill-on-exit` reaper that made every backgrounded job die inside
 * a `proot-distro` workspace was a Termux-fork extension, and it is not here. A job backgrounded inside the guest
 * therefore outlives the command that started it, reparented to the guest's init, and one `kill` of the recorded pid
 * reaches exactly what the user meant.
 *
 * The honest gap, recorded for the plan's Phase 5 (`JobRegistry`): when Android caches this app, the cgroup freezer
 * stops everything in its cgroup — job included — until the app is used again. Jobs survive normal use (the app is
 * foreground or holding its keep-alive service through a turn); they do not survive a cached-app freeze yet.
 *
 * What this deliberately leaves out: a job registry, output polling, RPCs, UI. A detached job's output is an ordinary
 * file and `kill -0` / `tail` are ordinary commands, so the feature is usable the moment this lands. The other honest
 * gap is the exit code — `exec` is what makes the recorded pid *be* the job (so a later `kill` reaches the thing the
 * user meant rather than a wrapper), and a process cannot write down its own status.
 */

import { randomBytes } from "node:crypto";
import { shq } from "./shell";

/**
 * Where a detached job's log and pid file live.
 *
 * The guest's own root home, not the workspace: the launcher and the probe both run inside the guest at the level the
 * job runs at, so this path has to mean one thing to both — and the in-app runtime always runs the guest as its fake
 * root, which makes `/root` the one home that is always there. Outside the workspace also keeps a dev server's log out
 * of the user's `git status`, for the same reason MCP logs live in `~/.cline/mcp`.
 */
export const DETACHED_JOB_DIR = "/root/.cline/jobs";

/** How long to wait for the launcher to write its pid file before concluding it never started. */
export const DETACHED_PROBE_WAIT_MS = 5_000;

/** The budget asked of Termux for the probe itself: its own wait, plus the round trip around it. */
const PROBE_TIMEOUT_SLACK_MS = 4_000;

/**
 * The budget handed to the launch task. Nobody reads its answer — that is what makes it fire-and-forget — so this only
 * bounds how long the transport tracks a request it will never settle. It is the value stdio MCP launches use.
 */
const LAUNCH_TASK_TIMEOUT_MS = 30_000;

/** Where one detached job's files are. */
export interface DetachedPaths {
	dir: string;
	logPath: string;
	pidPath: string;
}

/** What the probe came back with. */
export interface DetachedOutcome {
	/** `running`: alive when checked. `exited`: it started and finished. `unknown`: no pid file ever appeared. */
	state: "running" | "exited" | "unknown";
	pid?: number;
	logPath: string;
	/** The tail of the job's log when it is not running — the only evidence there is of why a job ended at once. */
	output?: string;
}

/** A unique, shell-safe pair of paths for one launch: sortable, and never colliding with another launch. */
export function detachedJobPaths(dir: string = DETACHED_JOB_DIR): DetachedPaths {
	const id = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
	return { dir, logPath: `${dir}/${id}.log`, pidPath: `${dir}/${id}.pid` };
}

/** The budget the probe asks the target for. */
export function detachedProbeTimeoutMs(waitMs: number = DETACHED_PROBE_WAIT_MS): number {
	return waitMs + PROBE_TIMEOUT_SLACK_MS;
}

/** The budget the launch task asks for. See {@link LAUNCH_TASK_TIMEOUT_MS}. */
export function detachedLaunchTimeoutMs(): number {
	return LAUNCH_TASK_TIMEOUT_MS;
}

/**
 * Did this command ask to keep running after the call returns?
 *
 * Two shapes count, and only these:
 *
 *  - a **trailing top-level `&`** (`make &`, `a && b &`) — not one inside quotes, not part of `&&`, and not the `>&` of
 *    an fd duplication like `2>&1`. A `&` with more command after it (`sleep 5 & echo hi`) is a concurrent job that
 *    still ends on its own, so leaving that to the normal path keeps output where the caller expects it.
 *  - a leading **`nohup` / `setsid`**, which ask for exactly this and otherwise sit in the foreground until our
 *    watchdog gives up on them.
 *
 * Anything else runs the way it always has: guessing at backgrounding would quietly throw away the output of commands
 * that were never meant to lose it.
 */
export function wantsDetachedRun(command: string): boolean {
	const text = command.trim();
	if (!text) {
		return false;
	}
	if (/^(?:nohup|setsid)(?:\s|$)/u.test(text)) {
		return true;
	}
	let quote: '"' | "'" | null = null;
	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? "";
		if (quote) {
			if (char === "\\" && quote === '"') {
				index++;
			} else if (char === quote) {
				quote = null;
			}
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (char === "\\") {
			index++;
			continue;
		}
		if (char !== "&") {
			continue;
		}
		const before = text[index - 1] ?? "";
		const after = text[index + 1] ?? "";
		// `&&` is a sequence and `>&` / `<&` is an fd duplication. Neither asks for anything to run in the background.
		if (before === "&" || after === "&" || before === ">" || before === "<") {
			continue;
		}
		if (text.slice(index + 1).trim() === "") {
			return true;
		}
	}
	return false;
}

/**
 * The job itself, with the parts that asked for detachment removed.
 *
 * Leaving them in breaks the recipe: `exec make &` backgrounds the exec instead of running the job, and keeping
 * `setsid` puts its own fork between the pid we record and the process a later `kill` is meant to reach. The user's own
 * redirections stay exactly where they wrote them — someone who typed `>/dev/null 2>&1` meant it.
 */
export function detachedJobBody(command: string): string {
	let body = command.trim();
	for (;;) {
		const launcher = /^(?:nohup|setsid)(?:\s+-[^ \t]+)*\s+/u.exec(body);
		if (!launcher) {
			break;
		}
		body = body.slice(launcher[0].length);
	}
	const trimmed = body.replace(/\s+$/u, "");
	return trimmed.endsWith("&") && !trimmed.endsWith("&&") ? trimmed.slice(0, -1).trim() : trimmed;
}

/**
 * The task that carries a detached job: write the pid, then **become** the job.
 *
 * `exec` is load-bearing twice. It makes the recorded pid the job rather than a wrapper left holding it, and the guest
 * shell's own `exec sh -c` chain means one `kill` reaches what the user meant.
 *
 * All three fds leave the pipe. Inheriting stdout or stderr is what keeps the caller's capture threads from ever
 * reaching EOF, and a stdin inherited from the command's pipe would hand the job SIGPIPE the moment it read.
 *
 * **`mkdir` runs outside the braces, and that ordering is not cosmetic.** A shell opens a group's redirections before it
 * executes anything inside it, so putting `mkdir -p` in front of the pid write *within* the group meant the shell tried to
 * open a log file in a directory that did not exist yet: every detached launch died at once with
 * `/root/.cline/jobs/<id>.log: No such file or directory` and no job directory created —
 * measured on device, and invisible in the tool result because nothing reads a background task's stderr.
 */
export function detachedLauncherScript(jobBody: string, paths: DetachedPaths): string {
	return [
		`mkdir -p ${shq(paths.dir)} || exit 1;`,
		"{",
		// The pid file has to be written here: after `exec` there is no launcher left to write it.
		`printf %s $$ > ${shq(paths.pidPath)} || exit 1;`,
		// `sh -c` rather than splicing the body in: it can be multi-line or hold `;`, and `exec a; b` would exec `a`
		// and then run `b` in a shell that has already been replaced.
		`exec sh -c ${shq(jobBody)};`,
		"}",
		`>>${shq(paths.logPath)} 2>&1 < /dev/null`,
	].join(" ");
}

/**
 * What to ask the target a moment later: did that launcher start, and is it still going?
 *
 * The pid file is the launcher's first act, so waiting for it separates "the target has not started the task yet" from
 * "the task ran and nothing came of it". Once the pid is gone there is nothing further to ask: a detached process never
 * reports its own exit code, so the log tail is the whole story.
 */
export function detachedProbeScript(
	paths: DetachedPaths,
	options: { waitMs?: number; tailBytes?: number } = {},
): string {
	const waitMs = options.waitMs ?? DETACHED_PROBE_WAIT_MS;
	const tailBytes = options.tailBytes ?? 2_000;
	const tries = Math.max(1, Math.round(waitMs / 200));
	return [
		`i=0`,
		`while [ ! -s ${shq(paths.pidPath)} ] && [ "$i" -lt ${tries} ]; do sleep 0.2; i=$((i+1)); done`,
		`pid=$(cat ${shq(paths.pidPath)} 2>/dev/null)`,
		`if [ -z "$pid" ]; then echo "CLINE_DETACH unknown"; exit 0; fi`,
		`if kill -0 "$pid" 2>/dev/null; then echo "CLINE_DETACH running $pid"; exit 0; fi`,
		`echo "CLINE_DETACH exited $pid"`,
		`tail -c ${tailBytes} ${shq(paths.logPath)} 2>/dev/null`,
	].join("; ");
}

/** The probe's first line, and everything after it. An answer that is not ours to read is `unknown`, never a guess. */
export function parseDetachedProbe(stdout: string, paths: DetachedPaths): DetachedOutcome {
	const newline = stdout.indexOf("\n");
	const head = (newline === -1 ? stdout : stdout.slice(0, newline)).trim();
	const tail = newline === -1 ? "" : stdout.slice(newline + 1);
	const matched = /^CLINE_DETACH\s+(running|exited|unknown)(?:\s+(\d+))?$/u.exec(head);
	if (!matched) {
		return { state: "unknown", logPath: paths.logPath };
	}
	const state = matched[1] as "running" | "exited" | "unknown";
	const pid = matched[2] ? Number(matched[2]) : undefined;
	if (state === "running") {
		return { state, ...(pid ? { pid } : {}), logPath: paths.logPath };
	}
	return {
		state,
		...(pid ? { pid } : {}),
		logPath: paths.logPath,
		...(tail.trim() ? { output: tail.replace(/\s+$/u, "") } : {}),
	};
}
