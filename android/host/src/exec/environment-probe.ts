/**
 * The prompt's `Environment:` line, built from what the execution target reports about itself.
 *
 * The host knows the target's *name* from the workspace profile (see `environmentLabel`), but a
 * name says nothing about architecture or distribution — and those decide whether a downloaded
 * binary runs, whether a package manager exists, and which shell to reach for. So once per
 * workspace one read-only command asks the target for `uname -a` and its `/etc/os-release` name,
 * and the answer rides into the system prompt as an extra `<env>` line:
 *
 *   5. Environment: SSH root@endma.life:2229 — Linux endma 6.6.87+ … x86_64 GNU/Linux — Ubuntu 24.04.2 LTS
 *
 * The probe is fire-and-forget on purpose. The system prompt is composed synchronously at session
 * start (`buildTurnConfig`), and parking a turn on a shell round trip to learn the kernel would
 * tax every message for a fact that changes about as often as the workspace does. A probe that
 * has not landed yet leaves the line label-only; the next session picks the facts up. A failed
 * attempt is retried at most once per cooldown, so an unreachable SSH host is not re-dialled on
 * every new task.
 *
 * Nothing here may mutate: the command reads two files and prints. It runs through the workspace
 * backend like any other command, so a distro's guest sees its own `/etc/os-release` while `uname`
 * reports the phone's kernel — accurate, because proot shares it, and the "proot distro" descriptor
 * below is what stops that reading as the guest's own.
 */

import { environmentLabel } from "./target-transport";
import type { ExecutionBackend, ExecutionTargetProfile } from "./types";

/** One round trip, two facts: the kernel line, then the distribution name if the file exists. */
const PROBE_COMMAND =
	"uname -a 2>/dev/null | head -n 1; grep -m1 '^PRETTY_NAME=' /etc/os-release 2>/dev/null";

/** Long enough for a cold SSH dial (the session connect timeout is 6 s), short enough that a dead host does not linger. */
const PROBE_TIMEOUT_MS = 10_000;

/** How long a failed attempt disables the next one, so a downed target is not hammered once per session start. */
const DEFAULT_RETRY_COOLDOWN_MS = 60_000;

/** What one probe learned about the target. Both optional: the target may answer with neither. */
export interface TargetEnvironmentFacts {
	/** `uname -a` as the target reported it, when the command answered. */
	uname?: string;
	/** `/etc/os-release` `PRETTY_NAME`, quotes stripped — the distribution's own name for itself. */
	distro?: string;
}

/** Parse the probe's stdout: line one is uname, a later line may be `PRETTY_NAME="…"`. */
export function parseEnvironmentFacts(stdout: string): TargetEnvironmentFacts {
	const facts: TargetEnvironmentFacts = {};
	const lines = stdout.split("\n").map((line) => line.trim());
	const uname = lines[0];
	if (uname) {
		facts.uname = uname;
	}
	const osRelease = lines.find((line) => line.startsWith("PRETTY_NAME="));
	if (osRelease) {
		const distro = osRelease.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "");
		if (distro) {
			facts.distro = distro;
		}
	}
	return facts;
}

/** How the prompt should name the target itself, per kind — the mechanism matters as much as the name. */
function targetDescriptor(profile: ExecutionTargetProfile): string {
	switch (profile.kind) {
		case "ssh":
			return `SSH ${environmentLabel(profile)}`;
		case "termux-proot":
			// proot shares the phone's kernel, so the uname line this probe collects is the *phone's* kernel;
			// saying "proot distro" is what stops that being read as the guest's own.
			return `proot distro ${environmentLabel(profile)}`;
		default:
			return "Termux";
	}
}

/** The full `Environment:` line: where commands run, then what they run on. Label-only until the probe lands. */
export function composeEnvironmentLine(
	profile: ExecutionTargetProfile,
	facts: TargetEnvironmentFacts | undefined,
): string {
	const parts = [targetDescriptor(profile), facts?.uname, facts?.distro].filter(
		(part): part is string => typeof part === "string" && part.length > 0,
	);
	return parts.join(" — ");
}

/** A running (or landed) probe: `line()` is safe to call from the synchronous prompt builder. */
export interface EnvironmentProbe {
	/** Attempt a probe unless one is running, one has landed, or a recent failure is cooling down. */
	start(): void;
	/**
	 * The composed line — label-only until facts land, never empty. Calling it while nothing has
	 * landed nudges another attempt, so the first session (which can start before a slow SSH dial
	 * answers) does not cost later sessions their facts.
	 */
	line(): string;
}

export function createEnvironmentProbe(options: {
	backend: Pick<ExecutionBackend, "exec">;
	profile: ExecutionTargetProfile;
	log?(message: string): void;
	retryCooldownMs?: number;
}): EnvironmentProbe {
	const cooldownMs = options.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS;
	let facts: TargetEnvironmentFacts | undefined;
	let inFlight = false;
	let failedAt = 0;

	function start(): void {
		if (facts || inFlight) return;
		if (failedAt && Date.now() - failedAt < cooldownMs) return;
		inFlight = true;
		options.backend
			.exec({ command: PROBE_COMMAND, timeoutMs: PROBE_TIMEOUT_MS })
			.then(
				(result) => {
					facts = parseEnvironmentFacts(result.stdout ?? "");
					options.log?.(
						`[prompt] environment probe: ${facts.uname ?? "no uname"}; ${facts.distro ?? "no os-release"}`,
					);
					inFlight = false;
				},
				(error: unknown) => {
					failedAt = Date.now();
					options.log?.(
						`[prompt] environment probe failed (${String((error as Error)?.message ?? error)}); the prompt keeps the target label only`,
					);
					inFlight = false;
				},
			);
	}

	return {
		start,
		line(): string {
			// Self-heal for the first session: a probe slower than the first message would otherwise cost
			// every later session its facts, since nothing else re-triggers it. `start` dedupes.
			if (!facts) start();
			return composeEnvironmentLine(options.profile, facts);
		},
	};
}