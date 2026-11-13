/**
 * Behavioural tests for Termux writes and byte reads.
 */

import { describe, expect, test } from "bun:test";
import { FakeTarget } from "./support/minishell";
import { TEST_WORKSPACE, makeBackend } from "./support/harness";

describe("TermuxRunCommandBackend.writeBytes", () => {
	test("round-trips unicode content exactly and cleans up temp files", async () => {
		const target = new FakeTarget();
		const backend = makeBackend(target);
		const path = `${TEST_WORKSPACE}/i18n.txt`;
		const content = "héllo wörld — 日本語\nsecond line with 'quotes' and \"doubles\"\n";

		const written = await backend.writeBytes(path, new TextEncoder().encode(content));

		expect(written.bytesWritten).toBe(new TextEncoder().encode(content).byteLength);
		expect(new TextDecoder().decode(target.read(path))).toBe(content);
		expect(target.list().filter((entry) => entry.includes(".cline-write-"))).toEqual([]);
	});

	test("creates missing parent directories on write", async () => {
		const target = new FakeTarget();
		const backend = makeBackend(target);

		await backend.writeBytes(`${TEST_WORKSPACE}/deep/nested/file.ts`, new TextEncoder().encode("ok\n"));

		expect(new TextDecoder().decode(target.read(`${TEST_WORKSPACE}/deep/nested/file.ts`))).toBe("ok\n");
	});

	test("writes multi-chunk payloads without losing or duplicating bytes", async () => {
		const target = new FakeTarget();
		const backend = makeBackend(target, { maxInputBytes: 4096 });
		const path = `${TEST_WORKSPACE}/multi.txt`;
		const content = "abcdefghij".repeat(500);

		await backend.writeBytes(path, new TextEncoder().encode(content));

		expect(new TextDecoder().decode(target.read(path))).toBe(content);
	});

	test("overwrites an existing file rather than appending", async () => {
		const target = new FakeTarget();
		const path = `${TEST_WORKSPACE}/overwrite.txt`;
		target.write(path, "the original contents that are quite long\n");
		const backend = makeBackend(target);

		await backend.writeBytes(path, new TextEncoder().encode("new\n"));

		expect(new TextDecoder().decode(target.read(path))).toBe("new\n");
	});
});

describe("TermuxRunCommandBackend.readBytes", () => {
	test("pages large reads and reassembles them byte-exactly", async () => {
		const target = new FakeTarget();
		const path = `${TEST_WORKSPACE}/large.bin`;
		const payload = Uint8Array.from({ length: 3000 }, (_, index) => (index * 7) % 251);
		target.write(path, payload);
		const backend = makeBackend(target, { maxOutputBytes: 4096 });

		const before = target.execCalls;
		const bytes = await backend.readBytes(path);
		const calls = target.execCalls - before;

		expect([...bytes]).toEqual([...payload]);
		// stat plus at least two paged reads.
		expect(calls).toBeGreaterThanOrEqual(3);
	});

	test("reads small files in a single transfer", async () => {
		const target = new FakeTarget();
		const path = `${TEST_WORKSPACE}/small.bin`;
		target.write(path, Uint8Array.from([1, 2, 3, 4, 5]));
		const backend = makeBackend(target);

		const before = target.execCalls;
		const bytes = await backend.readBytes(path);

		expect([...bytes]).toEqual([1, 2, 3, 4, 5]);
		expect(target.execCalls - before).toBe(2); // stat + one base64 read
	});
});
