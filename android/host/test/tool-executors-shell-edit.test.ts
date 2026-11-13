/**
 * Tests for the shell/editor half of the ToolExecutors adapter.
 */

import { describe, expect, test } from "bun:test";
import { createRemoteToolExecutors } from "../src/exec/tool-executors";
import { FakeTarget } from "./support/minishell";
import { TEST_WORKSPACE, makeBackend } from "./support/harness";

const ctx = {};

describe("bash executor", () => {
	test("returns stdout", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/hi.txt`, "greetings\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.bash("cat hi.txt", TEST_WORKSPACE, ctx);

		expect(result).toBe("greetings");
	});

	test("quotes structured command input", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/sp ace.txt`, "quoted\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.bash({ command: "cat", args: ["sp ace.txt"] }, TEST_WORKSPACE, ctx);

		expect(result).toBe("quoted");
	});

	test("reports non-zero exits and stderr", async () => {
		const executors = createRemoteToolExecutors(makeBackend(new FakeTarget()));

		const result = await executors.bash("cat missing-file-xyz", TEST_WORKSPACE, ctx);

		expect(result).toContain("stderr:");
		expect(result).toMatch(/exited with code 1/);
	});

	test("says (no output) for a silent success", async () => {
		const executors = createRemoteToolExecutors(makeBackend(new FakeTarget()));

		const result = await executors.bash(`mkdir -p ${TEST_WORKSPACE}/built`, TEST_WORKSPACE, ctx);

		expect(result).toBe("(no output)");
	});
});

describe("editor executor", () => {
	test("replaces a unique match", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/code.ts`, "const a = 1;\nconst b = 2;\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.editor(
			{ path: `${TEST_WORKSPACE}/code.ts`, old_text: "const b = 2;", new_text: "const b = 3;" },
			TEST_WORKSPACE,
			ctx,
		);

		expect(result).toContain("Edited");
		expect(new TextDecoder().decode(target.read(`${TEST_WORKSPACE}/code.ts`))).toBe(
			"const a = 1;\nconst b = 3;\n",
		);
	});

	test("rejects an ambiguous match without writing", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/dup.txt`, "same\nsame\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.editor(
			{ path: `${TEST_WORKSPACE}/dup.txt`, old_text: "same", new_text: "different" },
			TEST_WORKSPACE,
			ctx,
		);

		expect(result).toContain("more than once");
		expect(new TextDecoder().decode(target.read(`${TEST_WORKSPACE}/dup.txt`))).toBe("same\nsame\n");
	});

	test("reports when old_text is absent", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/x.txt`, "alpha\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.editor(
			{ path: `${TEST_WORKSPACE}/x.txt`, old_text: "beta", new_text: "gamma" },
			TEST_WORKSPACE,
			ctx,
		);

		expect(result).toContain("not found");
	});

	test("inserts at a line boundary and keeps the trailing newline", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/list.txt`, "one\nthree\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		await executors.editor(
			{ path: `${TEST_WORKSPACE}/list.txt`, new_text: "two", insert_line: 2 },
			TEST_WORKSPACE,
			ctx,
		);

		expect(new TextDecoder().decode(target.read(`${TEST_WORKSPACE}/list.txt`))).toBe("one\ntwo\nthree\n");
	});

	test("creates a missing file including its parent directory", async () => {
		const target = new FakeTarget();
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.editor(
			{ path: `${TEST_WORKSPACE}/new/fresh.md`, new_text: "# Fresh\n" },
			TEST_WORKSPACE,
			ctx,
		);

		expect(result).toContain("Created");
		expect(new TextDecoder().decode(target.read(`${TEST_WORKSPACE}/new/fresh.md`))).toBe("# Fresh\n");
	});

	test("refuses to clobber an existing file with no old_text", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/keep.txt`, "important\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.editor(
			{ path: `${TEST_WORKSPACE}/keep.txt`, new_text: "gone" },
			TEST_WORKSPACE,
			ctx,
		);

		expect(result).toContain("Refusing to overwrite");
		expect(new TextDecoder().decode(target.read(`${TEST_WORKSPACE}/keep.txt`))).toBe("important\n");
	});
});
