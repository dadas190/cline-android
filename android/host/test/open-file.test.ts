/**
 * Opening a file depends on where the workspace is.
 *
 * `termux-open` is an Android command, so it has to run on the phone even when the project lives in a distro or on
 * another machine — and a path that only exists on the far side must produce a sentence explaining that, not a
 * "no app can open this" for a file Android never sees.
 */

import { describe, expect, test } from "bun:test";
import { createFileOpener, createRawOpener, openCommandFor } from "../src/exec/open-file";
import type { ExecutionBackend, ExecutionTargetProfile } from "../src/exec/types";

function profile(overrides: Partial<ExecutionTargetProfile>): ExecutionTargetProfile {
	return {
		id: "w",
		name: "workspace",
		kind: "termux",
		workspaceRoot: "/home/claude/app",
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
	test("names the file itself for a Termux workspace", () => {
		expect(openCommandFor(profile({ kind: "termux" }), "/home/claude/app/notes.md")).toEqual({
			command: `termux-open '/home/claude/app/notes.md'`,
		});
	});

	test("maps a distro's guest path to where Termux can read it, and says which path was shown", () => {
		const plan = openCommandFor(profile({ kind: "termux-proot", prootDistro: "debian" }), "/root/app/notes.md");

		expect(plan).toEqual({
			command: `termux-open '/data/data/com.termux/files/usr/var/lib/proot-distro/containers/debian/rootfs/root/app/notes.md'`,
			shownAs: "/data/data/com.termux/files/usr/var/lib/proot-distro/containers/debian/rootfs/root/app/notes.md",
		});
	});

	test("says so when a distro workspace has no distro to map through", () => {
		const plan = openCommandFor(profile({ kind: "termux-proot" }), "/root/app/notes.md");

		expect("error" in plan && plan.error).toContain("distro is not configured");
	});

	test("refuses to pretend a remote file is on the phone", () => {
		const plan = openCommandFor(profile({ kind: "ssh", ssh: { host: "build-box" } }), "/srv/app/notes.md");

		expect("error" in plan ? plan.error : "").toContain("on build-box");
		expect("error" in plan ? plan.error : "").toContain("scp");
	});
});

describe("createFileOpener", () => {
	test("runs the open command on the device, not through the workspace transport", async () => {
		const projectCalls: string[] = [];
		const deviceCalls: string[] = [];
		const project = fakeBackend(profile({ kind: "termux-proot", prootDistro: "debian" }), projectCalls);
		const device = fakeBackend(profile({ kind: "termux" }), deviceCalls);

		await createFileOpener({ backend: () => project, device: () => device })("/root/app/notes.md");

		expect(projectCalls).toEqual([]);
		expect(deviceCalls).toHaveLength(1);
		expect(deviceCalls[0]).toContain("containers/debian/rootfs/root/app/notes.md");
	});

	test("uses the workspace backend when there is no separate device one — the Termux case", async () => {
		const calls: string[] = [];
		const workspace = fakeBackend(profile({ kind: "termux" }), calls);

		await createFileOpener({ backend: () => workspace })("/home/claude/app/notes.md");

		expect(calls).toEqual([`termux-open '/home/claude/app/notes.md'`]);
	});

	test("throws the explanatory sentence for a remote file, and never runs anything", async () => {
		const calls: string[] = [];
		const workspace = fakeBackend(profile({ kind: "ssh", ssh: { host: "build-box" } }), calls);

		await expect(createFileOpener({ backend: () => workspace })("/srv/app/notes.md")).rejects.toThrow(/not on this phone/);
		expect(calls).toEqual([]);
	});

	test("turns a failing termux-open into an error carrying Termux's own first line", async () => {
		const workspace: ExecutionBackend = {
			...fakeBackend(profile({ kind: "termux" }), []),
			exec: async () => ({
				stdout: "",
				stderr: "no activity found to handle intent\nextra noise\n",
				exitCode: 1,
				truncated: false,
				durationMs: 0,
			}),
		};

		await expect(createFileOpener({ backend: () => workspace })("/home/claude/app/x.pdf")).rejects.toThrow(
			"no activity found to handle intent",
		);
	});

	test("answers clearly when this build has no execution target at all", async () => {
		await expect(createFileOpener({ backend: () => undefined })("/tmp/x")).rejects.toThrow(/no execution target/);
	});
});

describe("createRawOpener", () => {
	const STAGED = "/data/data/com.termux/files/usr/tmp/cline-open-images/temp_image_1700000000000.png";

	test("hands a phone-local path to the viewer without any profile mapping", async () => {
		const deviceCalls: string[] = [];
		const device = fakeBackend(profile({ kind: "termux" }), deviceCalls);

		await createRawOpener({ backend: () => device, device: () => device })(STAGED);

		expect(deviceCalls).toEqual([`termux-open '${STAGED}'`]);
	});

	test("opens a staged phone path even when the workspace is a remote one", async () => {
		// The regression this opener exists for: an SSH workspace's paths are refused by `openCommandFor`, but a
		// staged image was never a workspace path — the bytes came from the phone and are staged on it.
		const calls: string[] = [];
		const remote = fakeBackend(profile({ kind: "ssh", ssh: { host: "build-box" } }), calls);

		await createRawOpener({ backend: () => remote })(STAGED);

		expect(calls).toEqual([`termux-open '${STAGED}'`]);
	});

	test("turns a failing termux-open into an error carrying Termux's own first line", async () => {
		const device: ExecutionBackend = {
			...fakeBackend(profile({ kind: "termux" }), []),
			exec: async () => ({
				stdout: "",
				stderr: "no activity found to handle intent\n",
				exitCode: 1,
				truncated: false,
				durationMs: 0,
			}),
		};

		await expect(createRawOpener({ backend: () => device })(STAGED)).rejects.toThrow(
			"no activity found to handle intent",
		);
	});

	test("answers clearly when this build has no channel to open with", async () => {
		await expect(createRawOpener({ backend: () => undefined })(STAGED)).rejects.toThrow(/no execution target/);
	});
});
