/**
 * The filesystem `apply_patch` runs against on Android: copy the file off the target, let the SDK's engine patch it in
 * memory, copy it back.
 *
 * These run the composed scripts through the in-memory shell (`test/support/minishell.ts`) rather than asserting on
 * command strings, because the interesting failure modes are things a string check cannot see: whether the base64 round
 * trip preserves a non-ASCII file, whether a write leaves its temp file behind, whether `rm -f --` parses under the `sh`
 * the backend actually uses. Containment gets equal weight — this is the one place the host deletes files, and the engine
 * hands it absolute paths having checked them only against cwd.
 */

import { describe, expect, it } from "bun:test";
import type { ShellChannel } from "../src/exec/channel";
import { createTargetPatchFileSystem } from "../src/exec/patch-fs";
import { TermuxRunCommandBackend } from "../src/exec/termux";
import type { ExecutionTargetProfile } from "../src/exec/types";
import { makeBackend, TEST_WORKSPACE } from "./support/harness";
import { FakeTarget } from "./support/minishell";

const NOTES = `${TEST_WORKSPACE}/src/notes.md`;

function decode(bytes: Uint8Array | undefined): string {
	return bytes === undefined ? "" : new TextDecoder().decode(bytes);
}

/** A target whose shell answers nonzero to everything, the way a read-only mount or a dead Termux does. */
function brokenBackend(): TermuxRunCommandBackend {
	const profile: ExecutionTargetProfile = {
		id: "broken",
		name: "Broken (test)",
		kind: "termux",
		workspaceRoot: TEST_WORKSPACE,
		createdAtMs: 0,
		updatedAtMs: 0,
	};
	const channel: ShellChannel = {
		name: "broken",
		run: async () => ({ stdout: "", stderr: "Read-only file system", exitCode: 1 }),
	};
	return new TermuxRunCommandBackend({ profile, channel });
}

describe("createTargetPatchFileSystem", () => {
	it("reads a workspace file through the target, bytes intact", async () => {
		const target = new FakeTarget();
		target.write(NOTES, "# Notes\nhéllo wörld — 日本語\n");
		const patchFs = createTargetPatchFileSystem(makeBackend(target));

		expect(await patchFs.readFile(NOTES)).toBe("# Notes\nhéllo wörld — 日本語\n");
	});

	it("reports a path the target does not have as null", async () => {
		const patchFs = createTargetPatchFileSystem(makeBackend(new FakeTarget()));

		// Null, not an error: the engine reads an ADD target to decide whether it would overwrite something.
		expect(await patchFs.readFile(`${TEST_WORKSPACE}/absent.txt`)).toBeNull();
	});

	it("writes through the atomic transfer and leaves no temp file behind", async () => {
		const target = new FakeTarget();
		const patchFs = createTargetPatchFileSystem(makeBackend(target));

		await patchFs.writeFile(NOTES, "one\ntwo\n");

		expect(decode(target.read(NOTES))).toBe("one\ntwo\n");
		expect(target.list().filter((path) => path.includes(".cline-write-"))).toEqual([]);
	});

	it("creates the parent directories a nested write needs", async () => {
		const target = new FakeTarget();
		const patchFs = createTargetPatchFileSystem(makeBackend(target));

		await patchFs.mkdirp(`${TEST_WORKSPACE}/deep/nested/dir`);
		await patchFs.writeFile(`${TEST_WORKSPACE}/deep/nested/dir/file.txt`, "made here\n");

		expect(decode(target.read(`${TEST_WORKSPACE}/deep/nested/dir/file.txt`))).toBe("made here\n");
	});

	it("deletes a file, and treats an absent one as success", async () => {
		const target = new FakeTarget();
		target.write(NOTES, "obsolete\n");
		const patchFs = createTargetPatchFileSystem(makeBackend(target));

		await patchFs.remove(NOTES);
		expect(target.read(NOTES)).toBeUndefined();

		// `*** Delete File:` on something already gone must not fail the rest of the patch.
		await patchFs.remove(`${TEST_WORKSPACE}/never-existed.txt`);
	});

	it("refuses anything outside the workspace before composing a command", async () => {
		const target = new FakeTarget();
		target.write("/data/data/com.termux/files/home/.ssh/authorized_keys", "ssh-ed25519 AAAA\n");
		const patchFs = createTargetPatchFileSystem(makeBackend(target));

		await expect(patchFs.readFile("/data/data/com.termux/files/home/.ssh/authorized_keys")).rejects.toThrow(
			/outside the workspace root/,
		);
		await expect(patchFs.remove("/etc/passwd")).rejects.toThrow(/outside the workspace root/);
		await expect(patchFs.mkdirp("/data/local/tmp")).rejects.toThrow(/outside the workspace root/);

		// Rejected here rather than in the target: nothing was ever sent to Termux.
		expect(target.execCalls).toBe(0);
	});

	it("surfaces a failing command instead of reporting success", async () => {
		const patchFs = createTargetPatchFileSystem(brokenBackend());

		await expect(patchFs.mkdirp(`${TEST_WORKSPACE}/sub`)).rejects.toThrow(/Could not create .*Read-only file system/);
		await expect(patchFs.remove(`${TEST_WORKSPACE}/gone.txt`)).rejects.toThrow(
			/Could not delete .*Read-only file system/,
		);
	});

	it("keeps a transport failure distinct from a missing file", async () => {
		const patchFs = createTargetPatchFileSystem(brokenBackend());

		// Returning null here would tell the engine "no such file", and an ADD would overwrite a file that is only
		// unreadable. The backend's error has to reach the model instead.
		await expect(patchFs.readFile(NOTES)).rejects.toThrow();
	});

	it("logs each change so Logcat shows what a patch did", async () => {
		const target = new FakeTarget();
		const lines: string[] = [];
		const patchFs = createTargetPatchFileSystem(makeBackend(target), { log: (message) => lines.push(message) });

		await patchFs.writeFile(NOTES, "content\n");
		await patchFs.remove(NOTES);

		expect(lines.some((line) => line.includes("apply_patch wrote") && line.includes(NOTES))).toBe(true);
		expect(lines.some((line) => line.includes("apply_patch deleted") && line.includes(NOTES))).toBe(true);
	});
});
