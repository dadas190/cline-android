/**
 * Tests for the read/search half of the ToolExecutors adapter.
 */

import { describe, expect, test } from "bun:test";
import { createRemoteToolExecutors } from "../src/exec/tool-executors";
import { FakeTarget } from "./support/minishell";
import { TEST_WORKSPACE, makeBackend } from "./support/harness";

const ctx = {};

describe("readFile executor", () => {
	test("returns whole-file content", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "one\ntwo\nthree\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/a.txt` }, ctx);

		expect(result).toBe("one\ntwo\nthree");
	});

	test("honours the line range", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "1\n2\n3\n4\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile(
			{ path: `${TEST_WORKSPACE}/a.txt`, start_line: 2, end_line: 3 },
			ctx,
		);

		expect(result).toBe("2\n3");
	});

	test("treats null bounds as unbounded", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "x\ny\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile(
			{ path: `${TEST_WORKSPACE}/a.txt`, start_line: null, end_line: null },
			ctx,
		);

		expect(result).toBe("x\ny");
	});

	test("explains a missing file instead of throwing", async () => {
		const executors = createRemoteToolExecutors(makeBackend(new FakeTarget()));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/ghost.txt` }, ctx);

		expect(result).toContain("File not found");
	});

	test("flags binary files", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/b.bin`, Uint8Array.from([1, 0, 2, 3]));
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/b.bin` }, ctx);

		expect(result).toContain("binary file");
	});

	test("tells the model where to resume after truncation", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/big.txt`, "aaaa\nbbbb\ncccc\ndddd\neeee\n");
		// A budget far below the file size forces the read to hit the transport cap.
		const executors = createRemoteToolExecutors(makeBackend(target, { maxOutputBytes: 8 }));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/big.txt` }, ctx);

		expect(result).toContain("truncated");
		expect(result).toMatch(/start_line=\d+ of 5 total lines/);
	});
});

describe("search executor", () => {
	test("returns matches", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/src/a.ts`, "const needle = 7;\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.search("needle", TEST_WORKSPACE, ctx);

		expect(result).toContain("./src/a.ts:1:const needle = 7;");
	});

	test("reports no matches in words", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "nothing\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.search("absent", TEST_WORKSPACE, ctx);

		expect(result).toContain("No matches found");
	});
});
