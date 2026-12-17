/**
 * Starting a command so that it outlives the tool call that started it.
 *
 * The agent asks for this with plain shell syntax — `make &`, `nohup npm run dev`, `setsid python -m http.server` — and
 * on Android every one of those attempts died within a second of the call returning. Two separate reapers do it, and
 * neither is reachable from inside the command:
 *
 *  - **A distro workspace reaps its whole tree.** Every command there runs under `proot-distro login <distro> -- sh -c …`,
 *    which starts `proot --kill-on-exit` (read out of `/proc/<pid>/args` on a device). proot traces everything below it
 *    and kills the lot when its main program exits, so `&`, `nohup`, `setsid` and `disown` all fail identically: they
 *    dodge SIGHUP and process-group signals, not a ptrace reaper. Measured on `emulator-5554` (API 35) — the child is
 *    alive for every second its launcher runs and gone in the snapshot taken the instant that launcher returns.
 *  - **A cached Termux gets frozen.** When Termux's task list empties it stops its own foreground service, and an app
 *    with nothing foreground left is frozen on Android 12+ (`com.termux` idles in `cpuset:/background`). A job that
 *    outlives its command is therefore also a job with nothing keeping Termux important.
 *
 * Both disappear with the shape stdio MCP servers already use here (see `exec/pipe.ts`): the launch is its **own**
 * `RUN_COMMAND` task, dispatched at native level rather than inside the dying proot, and it stays alive as long as the
 * job does. While that task runs Termux has something foreground, so nothing freezes; and there is no parent shell
 * above the job for a reaper to sweep with. The one cost of that shape is that the task answers only when the job ends
 * — far too late for a tool call — so the answer comes instead from a second, quick command that reads the pid file
 * the launcher writes the moment it holds the job's pid.
 *
 * What this deliberately leaves out: a job registry, output polling, RPCs, UI. A detached job's output is an ordinary
 * file and `kill -0` / `tail` are ordinary commands, so the feature is usable the moment this lands. The exit code
 * turned out to have a cheap answer after all: the task does not `exec` into the job — it backgrounds the job, records
 * *the job's* pid, waits it out, and appends `EXITED=<code> at <epoch>` to the log. A process cannot write down its
 * own status, but its parent can read it out of `wait`, and the recorded pid is still the job rather than the waiter
 * (the child execs its way through `proot-distro login` to proot). What remains honestly missing is everything a
 * registry would add: listing jobs, stopping them through an API, and telling anyone when one ends.
 */

import { randomBytes } from "node:crypto";
import { shq } from "./shell";

/**
 * Where a detached job's log and pid file live.
 *
 * Termux's home, not the workspace: the launcher runs at native level (that is the whole point), so this path has to
 * mean one thing to it and one thing to the probe — and inside a distro guest `$HOME` is a bind mount of exactly this
 * directory, which makes most other candidates ambiguous. Outside the workspace also keeps a dev server's log out of
 * the user's `git status`, for the same reason MCP logs live in `~/.cline/mcp`.
 */
export const DETACHED_JOB_DIR = "/data/data/com.termux/files/home/.cline/jobs";

/** How long to wait for the launcher to write its pid file before concluding it never started. */
export const DETACHED_PROBE_WAIT_MS = 5_000;

/** The budget asked of Termux for the probe itself: its own wait, plus the round trip around it. */
const PROBE_TIMEOUT_SLACK_MS = 4_000;

/**
 * The budget handed to the launch task. Nobody reads its answer — that is what makes it fire-and-forget — so this only
 * bounds how long the transport tracks a request it will never settle. It is the value stdio MCP launches use.
 *
 * That is only true because the launch carries `background: true` and Kotlin routes it around the persistent command
 * channel onto a `RUN_COMMAND` task of its own. On the channel this number would be a real kill: the daemon enforces
 * every request's `timeoutMs` with `timeout`, so a job launched there dies on its budget — and every command queued
 * behind it waits out that budget too. See `isFireAndForgetRequest` in `CommandClient.kt`.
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

/** The budget the probe asks Termux for. */
export function detachedProbeTimeoutMs(waitMs: number = DETACHED_PROBE_WAIT_MS): number {
	return waitMs + PROBE_TIMEOUT_SLACK_MS;
}

/** The budget the launch task asks for. See {@link LAUNCH_TASK_TIMEOUT_MS}. */
export function detachedLaunchTimeoutMs(): number {
	return LAUNCH_TASK_TIMEOUT_MS;
}

/**
 * The index of the last top-level `&` that actually backgrounds — not `&&`, not the `>&` of an fd duplication, and not
 * one inside quotes — or -1 when the command has none.
 *
 * Shared by the two questions asked of a command's shell syntax: whether it asked to outlive its call
 * ({@link wantsDetachedRun}) and whether it backgrounded something the detach path will not carry
 * ({@link unsupportedBackgroundingNote}). One scanner, so the two can never disagree about what a `&` means.
 */
function lastTopLevelBackground(command: string): number {
	let quote: '"' | "'" | null = null;
	let found = -1;
	for (let index = 0; index < command.length; index++) {
		const char = command[index] ?? "";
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
		const before = command[index - 1] ?? "";
		const after = command[index + 1] ?? "";
		// `&&` is a sequence and `>&` / `<&` is an fd duplication. Neither asks for anything to run in the background.
		if (before === "&" || after === "&" || before === ">" || before === "<") {
			continue;
		}
		found = index;
	}
	return found;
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
	// The text is trimmed, so "nothing real follows the `&`" means the `&` is the last character.
	return lastTopLevelBackground(text) === text.length - 1;
}

/**
 * A sentence for the model when a command backgrounded something this workspace cannot keep alive — and the failure
 * would otherwise be silent: the command itself exits 0, its output says nothing, and the backgrounded part is simply
 * gone by the next tool call. Measured in the field: a heartbeat canary died within ~33 ms of the call returning with
 * no trap firing, and the agent spent turns blaming its own command before the boundary was even suspected.
 *
 * Only the shapes the detach path will not carry are noted. A trailing `&` or a leading `nohup`/`setsid` is launched
 * as its own task and survives ({@link wantsDetachedRun}); `&&`, `>&`/`<&` and quoted `&` are not backgrounding at
 * all. What is left is a `&` with real work after it — the job is a child of the command's own shell, and on a distro
 * workspace proot's `--kill-on-exit` takes that whole tree down when the command returns.
 */
export function unsupportedBackgroundingNote(command: string): string | null {
	const text = command.trim();
	if (!text || wantsDetachedRun(text) || lastTopLevelBackground(text) === -1) {
		return null;
	}
	return (
		"cline: this command starts something in the background from inside a larger script, and on this workspace " +
		"that process is killed when the command returns — the command shell's whole process tree is reaped at the " +
		"call boundary, with no error. To start a job that outlives the call, give it a command of its own: one " +
		"ending in `&`, or one starting with `nohup` or `setsid`. Those are launched as their own task and survive; " +
		"the launch answer prints where the job's log goes."
	);
}

/**
 * The job itself, with the parts that asked for detachment removed.
 *
 * Leaving them in breaks the recipe: `exec make &` backgrounds the exec instead of running the job, and keeping
 * `setsid` puts its own fork between the pid we record and the process a later `kill` is meant to reach. The user's own
 * redirections stay exactly where they wrote them — someone who typed `>/dev/null 2>&1` meant it.
 *
 * A trailing pid grab goes too: `nohup apt-get install -y build-essential > log 2>&1 & echo $!` is the shape people
 * reach for when they want the pid, but under this recipe the launcher records the job's pid in the pid file and waits
 * it out — and a body that still backgrounds the work and echoes a pid exits at once, which is the death this whole
 * path exists to prevent (measured: the job's log was never even created). Anything else after the `&` is real work, so it
 * stays and the job's own answer speaks to what happened.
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
	const ampersand = lastTopLevelBackground(body);
	if (ampersand === -1) {
		return body.trim();
	}
	const tail = body.slice(ampersand + 1).trim();
	return tail === "" || isPidGrab(tail) ? body.slice(0, ampersand).trim() : body.trim();
}

/**
 * A trailing `echo $!` / `printf '%s\n' $?` — fetching the pid of a background job that, under this recipe, is the
 * launcher's own business now. Deliberately narrow: it must not match a tail that does real work (`echo hi`), and a
 * redirect after the `$!` (`echo $! > pid.txt`) means the caller wanted the pid somewhere, so that stays too.
 */
function isPidGrab(tail: string): boolean {
	return /^(?:echo|printf)\b[^&|;]*\$(?:!|\?)[;\s]*$/u.test(tail);
}

/**
 * The task that carries a detached job: record the job's pid, wait it out, write down its exit code.
 *
 * The job is backgrounded and `$!` recorded rather than `exec`'d into, because a process cannot write down its own
 * exit status but its parent can read it out of `wait`. The recorded pid is still the job rather than the waiter:
 * the child execs its way through `proot-distro login` to proot (verified on device — under the old exec shape the
 * task's pid was still the proot's pid minutes later), so one `kill` on the recorded pid reaches what the user meant.
 * What the waiter adds is a single shell alive for the job's duration — which is also what the old exec chain's task
 * was: Termux has something foreground while the job runs, either way.
 *
 * When the job ends the waiter appends `EXITED=<code> at <epoch>` to the log: the whole of the completion signal this
 * platform has without a registry. Signal deaths read as 128+N. A task killed by a signal the shell can trap — what a
 * forced stop usually delivers — writes `KILLED=<signal> at <epoch>` first and exits 128+N, because the waiter's death
 * does not kill the backgrounded job and the log must not read as if it did; only a kill that cannot be trapped
 * (SIGKILL) leaves no line at all, and the tool's messages say so rather than pretend.
 *
 * All three fds leave the pipe. Inheriting stdout or stderr is what keeps AppShell's gobblers from ever reaching EOF,
 * and a stdin inherited from a Binder pipe would hand the job SIGPIPE the moment it read.
 *
 * **`mkdir` runs outside the braces, and that ordering is not cosmetic.** Bash opens a group's redirections before it
 * executes anything inside it, so putting `mkdir -p` in front of the pid write *within* the group meant bash tried to
 * open a log file in a directory that did not exist yet: every detached launch died at once with
 * `/data/data/com.termux/files/home/.cline/jobs/<id>.log: No such file or directory` and no job directory created —
 * measured on device, and invisible in the tool result because nothing reads a background task's stderr.
 */
export function detachedLauncherScript(jobBody: string, paths: DetachedPaths): string {
	return [
		`mkdir -p ${shq(paths.dir)} || exit 1;`,
		"{",
		// `sh -c` rather than splicing the body in: it can be multi-line or hold `;`. Backgrounded, not exec'd:
		// `$!` is the job's own pid — the child execs through `proot-distro login` to proot — and the waiter below
		// reads its exit status out of `wait`, which only a parent can do.
		`sh -c ${shq(jobBody)} & jobpid=$!;`,
		// The pid file is written the moment the pid is known, before anything can end the job.
		`printf %s "$jobpid" > ${shq(paths.pidPath)} || exit 1;`,
		// A task killed by a signal the shell can trap says so before it goes. The waiter's death does not
		// kill the job — it was backgrounded — so a bare absence of the EXITED line cannot tell the model
		// whether the job is still running or died with its waiter; KILLED=<signal> says which happened.
		// Only a kill that cannot be trapped (SIGKILL) leaves the log without an answer.
		`trap 'printf "KILLED=TERM at %s\\n" "$(date +%s)"; exit 143' TERM;`,
		`trap 'printf "KILLED=INT at %s\\n" "$(date +%s)"; exit 130' INT;`,
		`trap 'printf "KILLED=HUP at %s\\n" "$(date +%s)"; exit 129' HUP;`,
		`wait "$jobpid"; rc=$?;`,
		`printf 'EXITED=%s at %s\\n' "$rc" "$(date +%s)";`,
		`exit "$rc";`,
		"}",
		`>>${shq(paths.logPath)} 2>&1 < /dev/null`,
	].join(" ");
}

/**
 * What to ask the target a moment later: did that launcher start, and is it still going?
 *
 * The pid file is the launcher's first act, so waiting for it separates "Termux has not started the task yet" from
 * "the task ran and nothing came of it". Once the pid is gone there is nothing further to ask: the log tail is the
 * whole story — and the waiter has appended `EXITED=<code> at <epoch>` to it, so a job that ended on its own carries
 * its exit code in that tail.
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
