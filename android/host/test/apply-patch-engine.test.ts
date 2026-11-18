/**
 * The SDK's real patch engine, running against the phone's real filesystem adapter.
 *
 * Everything else in this package tests one side of the seam: `patch-fs.test.ts` proves the four byte-moving operations do
 * the right thing on a target, and `@cline/core`'s own suite proves the engine handles a patch. Only this file runs the
 * pair together — which is where the failure modes live that neither side can see alone: a UTF-8 or CRLF file surviving
 * the base64 round trip in both directions, a move leaving no temp file behind, a relative path never reaching the target
 * at all.
 *
 * The import is computed rather than literal for the reason `mcp-core-runtime.test.ts` documents: this package builds and
 * tests with no SDK linked, and here the engine belongs to the core bundle. Without a link the suite skips itself — so on
 * a machine that has one, "0 skipped" is the assertion that this actually ran.
 */

import { describe, expect, it } from "bun:test";
import { createTargetPatchFileSystem } from "../src/exec/patch-fs";
import type { ExecutionBackend } from "../src/exec/types";
import { makeBackend, TEST_WORKSPACE } from "./support/harness";
import { FakeTarget } from "./support/minishell";

type PatchExecutor = (input: { input: string }, cwd: string) => Promise<string>;

// Loaded through `core-entry`, not `@cline/core` directly: that is the function boot.js hands to the host on a device, and
// its exact argument shape is what broke in the field. See the note in `core-entry.ts`.
let createApplyPatchExecutorForTarget: ((fs: unknown) => PatchExecutor) | null = null;
try {
	const moduleId = "../src/core-entry";
	const coreEntry = (await import(moduleId)) as {
		createApplyPatchExecutorForTarget?: (fs: unknown) => PatchExecutor;
	};
	createApplyPatchExecutorForTarget = coreEntry.createApplyPatchExecutorForTarget ?? null;
} catch {
	// No `@cline/core` link here; on a device the engine ships inside cline-core.cjs.
	createApplyPatchExecutorForTarget = null;
}

const suite = createApplyPatchExecutorForTarget ? describe : describe.skip;

function decode(bytes: Uint8Array | undefined): string {
	return bytes === undefined ? "" : new TextDecoder().decode(bytes);
}

function harness(seed: Record<string, string> = {}) {
	const target = new FakeTarget();
	for (const [path, content] of Object.entries(seed)) {
		target.write(`${TEST_WORKSPACE}/${path}`, content);
	}
	const backend: ExecutionBackend = makeBackend(target);
	// The same pairing boot.js wires on a device: engine from the core bundle, filesystem from the execution target.
	const apply = createApplyPatchExecutorForTarget?.(createTargetPatchFileSystem(backend));
	if (!apply) {
		throw new Error("createApplyPatchExecutorForTarget was not loaded");
	}
	return { target, apply };
}

suite("apply_patch over an execution target", () => {
	it("updates a file that only exists inside the target", async () => {
		const { target, apply } = harness({ "src/notes.md": "# Notes\nintro\noutro\n" });

		const result = await apply(
			{
				input: ["*** Update File: src/notes.md", "@@", " # Notes", " intro", "+middle", " outro"].join("\n"),
			},
			TEST_WORKSPACE,
		);

		expect(decode(target.read(`${TEST_WORKSPACE}/src/notes.md`))).toBe("# Notes\nintro\nmiddle\noutro\n");
		expect(result).toContain("Successfully applied patch");
		expect(result).toContain("src/notes.md");
	});

	it("creates a file in a directory the target does not have yet", async () => {
		const { target, apply } = harness();

		await apply(
			{ input: ["*** Add File: pkg/deep/new.ts", "+export const ready = true;"].join("\n") },
			TEST_WORKSPACE,
		);

		expect(decode(target.read(`${TEST_WORKSPACE}/pkg/deep/new.ts`))).toContain("export const ready = true;");
	});

	it("moves a file and edits it in the same patch", async () => {
		const { target, apply } = harness({ "old/name.txt": "keep me\n" });

		await apply(
			{
				input: ["*** Update File: old/name.txt", "*** Move to: new/name.txt", "@@", "-keep me", "+changed"].join(
					"\n",
				),
			},
			TEST_WORKSPACE,
		);

		expect(decode(target.read(`${TEST_WORKSPACE}/new/name.txt`))).toContain("changed");
		expect(target.read(`${TEST_WORKSPACE}/old/name.txt`)).toBeUndefined();
	});

	it("deletes a file", async () => {
		const { target, apply } = harness({ "gone.txt": "bye\n", "stay.txt": "here\n" });

		await apply({ input: "*** Delete File: gone.txt" }, TEST_WORKSPACE);

		expect(target.read(`${TEST_WORKSPACE}/gone.txt`)).toBeUndefined();
		expect(decode(target.read(`${TEST_WORKSPACE}/stay.txt`))).toBe("here\n");
	});

	it("keeps a multi-file patch byte-faithful, including UTF-8 and CRLF", async () => {
		const { target, apply } = harness({
			"unicode.txt": "héllo — 日本語\nsecond\n",
			"crlf.txt": "one\r\ntwo\r\n",
		});

		await apply(
			{
				input: [
					"*** Begin Patch",
					"*** Update File: unicode.txt",
					"@@",
					"-héllo — 日本語",
					"+héllo — 日本語, again",
					" second",
					"*** Update File: crlf.txt",
					"@@",
					" one",
					"+two and a half",
					" two",
					"*** End Patch",
				].join("\n"),
			},
			TEST_WORKSPACE,
		);

		expect(decode(target.read(`${TEST_WORKSPACE}/unicode.txt`))).toBe("héllo — 日本語, again\nsecond\n");
		// The engine restores each file's own line endings; a patch that rewrote CRLF to LF would show up as a whole-file diff.
		expect(decode(target.read(`${TEST_WORKSPACE}/crlf.txt`))).toBe("one\r\ntwo and a half\r\ntwo\r\n");
	});

	it("leaves no transfer temp files in the workspace", async () => {
		const { target, apply } = harness({ "a.txt": "a\n" });

		await apply(
			{ input: ["*** Update File: a.txt", "@@", "-a", "+b", "*** Add File: b.txt", "+new"].join("\n") },
			TEST_WORKSPACE,
		);

		expect(target.list().filter((path) => path.includes(".cline-write-"))).toEqual([]);
	});

	it("refuses a patch that reaches outside the workspace without touching the target", async () => {
		const { target, apply } = harness();

		await expect(
			apply({ input: ["*** Update File: ../outside.txt", "@@", "+x"].join("\n") }, TEST_WORKSPACE),
		).rejects.toThrow(/Path must stay within cwd/);
		expect(target.execCalls).toBe(0);
	});

	it("reports a missing update target as a failure the model can act on", async () => {
		const { target, apply } = harness();

		await expect(
			apply({ input: ["*** Update File: absent.txt", "@@", "+x"].join("\n") }, TEST_WORKSPACE),
		).rejects.toThrow(/File not found: absent\.txt/);
		// One round trip to look, and nothing written — not even a temp file waiting to be renamed.
		expect(target.list()).toEqual([]);
	});
});
