/**
 * Opening a file depends on where the workspace is — and in this build, on what the phone can honestly do about it.
 *
 * A distro's file lives in app-private storage no Android viewer can read yet, and a remote file is not on this phone
 * at all. Both must produce a sentence explaining that, not a tap that appears to do nothing and not a "no app can open
 * this" for a file Android never sees.
 */

import { describe, expect, test } from "bun:test";
import { createFileOpener, openCommandFor } from "../src/exec/open-file";
import type { ExecutionBackend, ExecutionTargetProfile } from "../src/exec/types";

function profile(overrides: Partial<ExecutionTargetProfile>): ExecutionTargetProfile {
	return {
		id: "w",
		name: "workspace",
		kind: "proot",
		workspaceRoot: "/root/app",
		createdAtMs: 0,
		updatedAtMs: 0,
		...overrides,
	};
}

/** The pieces of a backend these tests touch; anything else is a mistake worth failing on. */
function fakeBackend(target: ExecutionTargetProfile, calls: string[]): ExecutionBackend {
	const unsupported = async (name: string): Promise<never> => {
		throw new Error(`${name} is not part of these tests`);
	};
	return {
		profile: target,
		capabilities: {
			kind: target.kind,
			streaming: false,
			persistentSession: false,
			backgroundCommands: false,
			maxOutputBytes: 1024,
			maxInputBytes: 1024,
			coreutils: true,
		},
		exec: async (request) => {
			calls.push(request.command);
			return { stdout: "", stderr: "", exitCode: 0, truncated: false, durationMs: 0 };
		},
		stat: () => unsupported("stat"),
		listDirectory: () => unsupported("listDirectory"),
		readText: () => unsupported("readText"),
		readBytes: () => unsupported("readBytes"),
		writeBytes: () => unsupported("writeBytes"),
		search: () => unsupported("search"),
		dispose: async () => {},
	};
}

describe("openCommandFor", () => {
	test("says where a distro's file actually is, and why no viewer can read it yet", () => {
		const plan = openCommandFor(profile({ kind: "proot", prootDistro: "alpine" }), "/root/app/notes.md");

		expect("error" in plan).toBe(true);
		expect("error" in plan ? plan.error : "").toContain("/root/app/notes.md");
		expect("error" in plan ? plan.error : "").toContain("alpine");
		expect("error" in plan ? plan.error : "").toContain("private storage");
	});

	test("says so when a distro workspace has no distro to name", () => {
		const plan = openCommandFor(profile({ kind: "proot" }), "/root/app/notes.md");

		expect("error" in plan && plan.error).toContain("private storage");
	});

	test("refuses to pretend a remote file is on the phone", () => {
		const plan = openCommandFor(profile({ kind: "ssh", ssh: { host: "build-box" } }), "/srv/app/notes.md");

		expect("error" in plan ? plan.error : "").toContain("on build-box");
		expect("error" in plan ? plan.error : "").toContain("scp");
	});
});

describe("createFileOpener", () => {
	test("throws the explanatory sentence for a distro file, and never runs anything", async () => {
		const calls: string[] = [];
		const workspace = fakeBackend(profile({ kind: "proot", prootDistro: "alpine" }), calls);

		await expect(createFileOpener({ backend: () => workspace })("/root/app/notes.md")).rejects.toThrow(
			/private storage/,
		);
		expect(calls).toEqual([]);
	});

	test("throws the explanatory sentence for a remote file, and never runs anything", async () => {
		const calls: string[] = [];
		const workspace = fakeBackend(profile({ kind: "ssh", ssh: { host: "build-box" } }), calls);

		await expect(createFileOpener({ backend: () => workspace })("/srv/app/notes.md")).rejects.toThrow(/not on this phone/);
		expect(calls).toEqual([]);
	});

	test("answers clearly when this build has no execution target at all", async () => {
		await expect(createFileOpener({ backend: () => undefined })("/tmp/x")).rejects.toThrow(/no execution target/);
	});
});
