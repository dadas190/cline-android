/**
 * `createUserFileLoader`: how an attached file becomes the text the model reads on Android.
 *
 * The SDK default resolves the composer's workspace-relative upload paths against the *process* cwd and reads
 * with the host's `fs` — on Android the cwd is `/` and the bytes live on the execution target, so every
 * attachment used to reach the model as an error. This loader resolves against the workspace root and reads
 * through the active target's `readBytes`, the same transport every tool call uses.
 */

import { describe, expect, test } from "bun:test";
import { createUserFileLoader, MAX_USER_FILE_BYTES } from "../src/agent/user-file-loader";
import type { ExecutionBackend } from "../src/exec/types";

const ROOT = "/data/data/com.termux/files/home/proj";

function fakeBackend(bytes: Uint8Array | null, captured?: { path: string; maxBytes: number | undefined }) {
	const backend = {
		readBytes: async (path: string, maxBytes?: number) => {
			if (captured) {
				captured.path = path;
				captured.maxBytes = maxBytes;
			}
			if (bytes === null) {
				throw new Error("ENOENT");
			}
			return bytes;
		},
	};
	return backend as unknown as ExecutionBackend;
}

function loaderWith(backend: ExecutionBackend | null, root = ROOT) {
	return createUserFileLoader({ target: () => backend, workspaceRoot: () => root });
}

describe("resolving the attached path", () => {
	test("resolves a workspace-relative path against the workspace root", async () => {
		const captured: { path: string; maxBytes: number | undefined } = { path: "", maxBytes: undefined };
		const content = await loaderWith(fakeBackend(new TextEncoder().encode("hi"), captured))(".cline/uploads/a.md");
		expect(content).toBe("hi");
		expect(captured.path).toBe(`${ROOT}/.cline/uploads/a.md`);
	});

	test("passes an absolute path through untouched", async () => {
		const captured: { path: string; maxBytes: number | undefined } = { path: "", maxBytes: undefined };
		await loaderWith(fakeBackend(new Uint8Array([104, 105]), captured))("/sdcard/notes.md");
		expect(captured.path).toBe("/sdcard/notes.md");
	});

	test("does not double a trailing slash on the root", async () => {
		const captured: { path: string; maxBytes: number | undefined } = { path: "", maxBytes: undefined };
		await loaderWith(fakeBackend(new Uint8Array(), captured), `${ROOT}/` )("a.md");
		expect(captured.path).toBe(`${ROOT}/a.md`);
	});

	test("reads relative to nothing when no workspace is attached yet, rather than inventing one", async () => {
		const captured: { path: string; maxBytes: number | undefined } = { path: "", maxBytes: undefined };
		await loaderWith(fakeBackend(new Uint8Array(), captured), "")("a.md");
		expect(captured.path).toBe("a.md");
	});

	test("reads through the target one byte past the ceiling, so truncation is detectable", async () => {
		const captured: { path: string; maxBytes: number | undefined } = { path: "", maxBytes: undefined };
		await loaderWith(fakeBackend(new Uint8Array(), captured))("a.md");
		expect(captured.maxBytes).toBe(MAX_USER_FILE_BYTES + 1);
	});
});

describe("refusing what the model must not read", () => {
	test("names the missing target instead of failing obscurely", async () => {
		await expect(loaderWith(null)("a.md")).rejects.toThrow("no execution target");
	});

	test("refuses a file over the ceiling", async () => {
		const tooBig = new Uint8Array(MAX_USER_FILE_BYTES + 1);
		await expect(loaderWith(fakeBackend(tooBig))("huge.log")).rejects.toThrow("too large");
	});

	test("refuses a binary file instead of filling the transcript with replacement characters", async () => {
		const binary = new Uint8Array([104, 105, 0, 33]);
		await expect(loaderWith(fakeBackend(binary))("blob.bin")).rejects.toThrow("binary");
	});
});