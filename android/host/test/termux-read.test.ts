/**
 * Behavioural tests for Termux reads. These do not assert on command strings —
 * they run the composed scripts through `FakeTarget`, a POSIX-subset
 * interpreter, so quoting bugs and off-by-one ranges fail here rather than on a
 * device.
 */

import { describe, expect, test } from "bun:test";
import { TermuxRunCommandBackend } from "../src/exec/termux";
import { ExecutionTargetError } from "../src/exec/types";
import { FakeTarget } from "./support/minishell";
import { TEST_WORKSPACE, makeBackend } from "./support/harness";

const SAMPLE = "line one\nline two\nline three\n";

describe("TermuxRunCommandBackend.exec", () => {
	test("returns stdout, exit code and duration for a plain command", async () => {
		const target = new FakeTarget();
		const backend = makeBackend(target);

		const result = await backend.exec({ command: "echo hello" });

		expect(result.stdout.trim()).toBe("hello");
		expect(result.exitCode).toBe(0);
		expect(result.truncated).toBe(false);
		expect(target.execCalls).toBe(1);
	});

	test("passes cwd through to the target", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/marker.txt`, "here\n");
		const backend = makeBackend(target);

		const result = await backend.exec({ command: "cat marker.txt", cwd: TEST_WORKSPACE });

		expect(result.stdout.trim()).toBe("here");
	});

	test("surfaces a refusal from Termux as channel_unavailable", async () => {
		const refused = new TermuxRunCommandBackend({
			profile: {
				id: "t",
				name: "Termux",
				kind: "termux",
				workspaceRoot: "/",
				createdAtMs: 0,
				updatedAtMs: 0,
			},
			channel: {
				name: "refusing",
				run: async () => ({ stdout: "", stderr: "Permission denied", exitCode: 1, unavailable: true }),
			},
		});

		const error = await refused.exec({ command: "echo hi" }).catch((caught) => caught);
		expect(error).toBeInstanceOf(ExecutionTargetError);
		expect((error as ExecutionTargetError).code).toBe("channel_unavailable");
	});
});

describe("TermuxRunCommandBackend.readText", () => {
	test("reads a whole file and reports the line count", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/notes.md`, SAMPLE);
		const backend = makeBackend(target);

		const result = await backend.readText(`${TEST_WORKSPACE}/notes.md`);

		expect(result.content).toBe("line one\nline two\nline three");
		expect(result.totalLines).toBe(3);
		expect(result.binary).toBe(false);
		expect(result.sizeBytes).toBe(SAMPLE.length);
	});

	test("counts a final line that has no trailing newline", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/partial.txt`, "alpha\nbeta");
		const backend = makeBackend(target);

		const result = await backend.readText(`${TEST_WORKSPACE}/partial.txt`);

		expect(result.totalLines).toBe(2);
		expect(result.content).toBe("alpha\nbeta");
	});

	test("honours an inclusive one-based line range", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "1\n2\n3\n4\n5\n");
		const backend = makeBackend(target);

		const result = await backend.readText(`${TEST_WORKSPACE}/a.txt`, { startLine: 2, endLine: 3 });

		expect(result.content).toBe("2\n3");
		expect(result.totalLines).toBe(5);
	});

	test("reads to the end when only a start line is given", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "1\n2\n3\n4\n5\n");
		const backend = makeBackend(target);

		const result = await backend.readText(`${TEST_WORKSPACE}/a.txt`, { startLine: 4 });

		expect(result.content).toBe("4\n5");
	});

	test("reports missing files instead of returning empty content", async () => {
		const backend = makeBackend(new FakeTarget());

		const error = await backend.readText(`${TEST_WORKSPACE}/nope.txt`).catch((caught) => caught);
		expect(error).toBeInstanceOf(ExecutionTargetError);
		expect((error as ExecutionTargetError).code).toBe("not_found");
	});

	test("rejects files above the byte ceiling", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/big.txt`, "x".repeat(500));
		const backend = makeBackend(target);

		const error = await backend
			.readText(`${TEST_WORKSPACE}/big.txt`, { maxBytes: 100 })
			.catch((caught) => caught);
		expect((error as ExecutionTargetError).code).toBe("too_large");
	});

	test("detects binary files by NUL bytes and does not dump them", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/blob.bin`, new Uint8Array([104, 105, 0, 33]));
		const backend = makeBackend(target);

		const result = await backend.readText(`${TEST_WORKSPACE}/blob.bin`);

		expect(result.binary).toBe(true);
		expect(result.content).toBe("");
	});

	test("survives paths containing quotes and spaces", async () => {
		const target = new FakeTarget();
		const path = `${TEST_WORKSPACE}/it's a trap.txt`;
		target.write(path, "quoted\n");
		const backend = makeBackend(target);

		const result = await backend.readText(path);

		expect(result.content).toBe("quoted");
	});

	test("flags content that exceeds the broadcast budget as truncated", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/long.txt`, `${"y".repeat(5000)}\n`);
		const backend = makeBackend(target, { maxOutputBytes: 2048 });

		const result = await backend.readText(`${TEST_WORKSPACE}/long.txt`);

		expect(result.truncated).toBe(true);
		expect(result.content.length).toBeLessThan(5001);
	});
});
