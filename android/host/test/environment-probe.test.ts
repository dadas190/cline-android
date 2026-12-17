/**
 * The `Environment:` line the Android system prompt carries: what the probe parses, how the line is
 * composed from the workspace profile and whatever the probe learned, and the probe's own contract —
 * fire-and-forget, deduped, self-healing, and quiet about a target that will not answer.
 */

import { describe, expect, test } from "bun:test";
import {
	composeEnvironmentLine,
	createEnvironmentProbe,
	parseEnvironmentFacts,
} from "../src/exec/environment-probe";
import type { ExecResult, ExecutionTargetProfile } from "../src/exec/types";

const profile = (overrides: Partial<ExecutionTargetProfile>): ExecutionTargetProfile => ({
	id: "w1",
	name: "Workspace",
	kind: "termux",
	workspaceRoot: "/srv/app",
	createdAtMs: 0,
	updatedAtMs: 0,
	...overrides,
});

const answer = (stdout: string): ExecResult => ({
	stdout,
	stderr: "",
	exitCode: 0,
	truncated: false,
	durationMs: 1,
});

/**
 * Let the probe's `.then` handlers run. The exec promises these tests hand back are already settled, so
 * the handlers run on microtasks and one macrotask is enough to see their effects.
 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("parseEnvironmentFacts", () => {
	test("reads the kernel line and the quoted distribution name", () => {
		const facts = parseEnvironmentFacts(
			'Linux endma 6.6.87+ #1 SMP PREEMPT_DYNAMIC x86_64\nPRETTY_NAME="Ubuntu 24.04.2 LTS"\nNAME=Ubuntu\n',
		);

		expect(facts.uname).toBe("Linux endma 6.6.87+ #1 SMP PREEMPT_DYNAMIC x86_64");
		expect(facts.distro).toBe("Ubuntu 24.04.2 LTS");
	});

	test("keeps a uname-only answer, when the target has no os-release", () => {
		const facts = parseEnvironmentFacts("Linux localhost 5.10.0 aarch64 Android\n");

		expect(facts.uname).toBe("Linux localhost 5.10.0 aarch64 Android");
		expect(facts.distro).toBeUndefined();
	});

	test("accepts an unquoted PRETTY_NAME and ignores an empty one", () => {
		expect(parseEnvironmentFacts("Linux x\nPRETTY_NAME=Alpine Linux v3.20\n").distro).toBe("Alpine Linux v3.20");
		expect(parseEnvironmentFacts('Linux x\nPRETTY_NAME=""\n').distro).toBeUndefined();
	});

	test("trims the padding around every line it reads", () => {
		const facts = parseEnvironmentFacts('  Linux x  \n  PRETTY_NAME="Debian 12"  \n');

		expect(facts.uname).toBe("Linux x");
		expect(facts.distro).toBe("Debian 12");
	});

	test("answers with no facts at all for an empty answer", () => {
		expect(parseEnvironmentFacts("")).toEqual({});
		expect(parseEnvironmentFacts("\n  \n")).toEqual({});
	});
});

describe("composeEnvironmentLine", () => {
	test("names an SSH workspace for the machine, then what it reported", () => {
		const line = composeEnvironmentLine(
			profile({ kind: "ssh", ssh: { host: "endma.life", user: "root", port: 2229 } }),
			{ uname: "Linux endma 6.6.87 x86_64", distro: "Ubuntu 24.04.2 LTS" },
		);

		expect(line).toBe("SSH root@endma.life:2229 — Linux endma 6.6.87 x86_64 — Ubuntu 24.04.2 LTS");
	});

	test("calls a raw Termux workspace Termux, with or without facts", () => {
		expect(composeEnvironmentLine(profile({}), undefined)).toBe("Termux");
		expect(composeEnvironmentLine(profile({}), { uname: "Linux u0 aarch64" })).toBe("Termux — Linux u0 aarch64");
	});

	test("says proot distro, because a guest's uname is the phone's kernel", () => {
		const line = composeEnvironmentLine(
			profile({ kind: "termux-proot", prootDistro: "alpine", name: "Alpine" }),
			{ uname: "Linux localhost 5.10 aarch64 Android", distro: "Alpine Linux v3.20" },
		);

		expect(line).toBe("proot distro alpine — Linux localhost 5.10 aarch64 Android — Alpine Linux v3.20");
	});

	test("skips whatever the target did not report", () => {
		const ssh = profile({ kind: "ssh", ssh: { host: "h", user: "u" } });

		expect(composeEnvironmentLine(ssh, { uname: "Linux x" })).toBe("SSH u@h — Linux x");
		expect(composeEnvironmentLine(ssh, {})).toBe("SSH u@h");
		expect(composeEnvironmentLine(ssh, undefined)).toBe("SSH u@h");
	});
});

describe("createEnvironmentProbe", () => {
	test("answers a label-only line before anything lands, and never an empty one", () => {
		const probe = createEnvironmentProbe({
			backend: { exec: async () => answer("") },
			profile: profile({}),
		});

		expect(probe.line()).toBe("Termux");
	});

	test("carries the facts into the line once the probe lands, and says so in the log", async () => {
		const logs: string[] = [];
		const probe = createEnvironmentProbe({
			backend: { exec: async () => answer('Linux endma 6.6 x86_64\nPRETTY_NAME="Ubuntu 24.04"\n') },
			profile: profile({ kind: "ssh", ssh: { host: "h", user: "u" } }),
			log: (message) => logs.push(message),
		});
		probe.start();
		await settle();

		expect(probe.line()).toBe("SSH u@h — Linux endma 6.6 x86_64 — Ubuntu 24.04");
		expect(logs.join("\n")).toContain("[prompt] environment probe:");
	});

	test("runs the probe at most once: not twice in flight, not again after it lands", async () => {
		let calls = 0;
		let release: ((value: ExecResult) => void) | undefined;
		const probe = createEnvironmentProbe({
			backend: {
				exec: () => {
					calls += 1;
					return new Promise<ExecResult>((resolve) => {
						release = resolve;
					});
				},
			},
			profile: profile({}),
		});

		probe.start();
		probe.start();
		await settle();
		expect(calls).toBe(1);

		release?.(answer("Linux x"));
		await settle();
		expect(probe.line()).toBe("Termux — Linux x");

		probe.start();
		probe.start();
		await settle();
		expect(calls).toBe(1);
	});

	test("self-heals: line() nudges a probe while nothing has landed yet", async () => {
		let calls = 0;
		const probe = createEnvironmentProbe({
			backend: {
				exec: async () => {
					calls += 1;
					return answer("Linux x\nPRETTY_NAME=\"Debian 12\"");
				},
			},
			profile: profile({}),
		});

		// The first session's prompt is composed before the probe has answered: still label-only,
		// but the attempt has been made, so the next session reads the landed facts.
		expect(probe.line()).toBe("Termux");
		await settle();
		expect(calls).toBe(1);
		expect(probe.line()).toBe("Termux — Linux x — Debian 12");
		expect(probe.line()).toBe("Termux — Linux x — Debian 12");
		expect(calls).toBe(1);
	});

	test("keeps the label-only line when the target will not answer, and backs off instead of hammering it", async () => {
		let calls = 0;
		let fail = true;
		const logs: string[] = [];
		const probe = createEnvironmentProbe({
			backend: {
				exec: async () => {
					calls += 1;
					if (fail) {
						throw new Error("session connect timed out");
					}
					return answer("Linux x\nPRETTY_NAME=\"Debian 12\"");
				},
			},
			profile: profile({ kind: "ssh", ssh: { host: "h", user: "u" } }),
			log: (message) => logs.push(message),
			retryCooldownMs: 30,
		});

		probe.start();
		await settle();
		expect(probe.line()).toBe("SSH u@h");
		expect(logs.join("\n")).toContain("session connect timed out");

		// Inside the cooldown: no new dial, even though line() would otherwise nudge one.
		probe.line();
		probe.start();
		await settle();
		expect(calls).toBe(1);

		// Once it lapses the next attempt runs — and this time the facts land.
		fail = false;
		await new Promise((resolve) => setTimeout(resolve, 40));
		probe.start();
		await settle();
		expect(calls).toBe(2);
		expect(probe.line()).toBe("SSH u@h — Linux x — Debian 12");
	});
});