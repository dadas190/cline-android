/**
 * Writes into a workspace path are refused rather than attempted (`fs-promises-impl.ts`, "writes are not bridged").
 *
 * The reason is not that writing there is inconvenient — it is that attempting it produces a *half-true* result. This
 * process cannot open Termux's home (another UID), so the builtin fails with EACCES/ENOENT, and some options swallow that:
 * `rmSync(root, { recursive: true, force: true })` returns success while every file remains in the target, and
 * `mkdirSync(root, { recursive: true })` really does create a directory here — at a path that also names a Termux one —
 * after which local reads succeed and answer "empty", permanently shadowing the fallback that made rules visible.
 *
 * So the guard is proactive, and these tests pin both halves of that decision: a workspace path must be refused before the
 * syscall runs (with a message naming the way out), and everything outside an installed root must behave exactly like
 * Node — the app's private dir and `CLINE_DIR` are where the host legitimately writes.
 *
 * Assertions about what really happened on disk use the untouched builtin, imported as `nativeFs`: in a test run the shim is
 * just another module, so `node:fs` is still the real thing, which makes it an honest witness.
 */

import { afterEach, describe, expect, it } from "bun:test";
import nativeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRemoteFsReader } from "../src/shims/fs-promises-impl";
import { mkdirSync, promises, renameSync, rmSync, unlinkSync, writeFileSync } from "../src/shims/fs";

const ROOT = "/data/data/com.termux/files/home/cline-workspace";

// `promises` is a `Record<string, unknown>` on purpose (it mirrors whatever `node:fs` exports), so name the entries
// under test before calling them — same convention as `fs-promises-remote.test.ts`.
const writeFile = promises.writeFile as (path: string, data: string, callback?: (error: unknown) => void) => unknown;
const makeDir = promises.mkdir as (path: string, options?: unknown) => Promise<unknown>;
const remove = promises.rm as (path: string, options?: unknown) => Promise<unknown>;

function withRoot(): void {
	setRemoteFsReader({ readFile: async () => null, readdir: async () => null }, [ROOT]);
}

function asError(error: unknown): Error & { code?: string; path?: string } {
	return error as Error & { code?: string; path?: string };
}

/** A scratch directory of this process's own, for proving the guard leaves it alone. */
function scratch(): string {
	return nativeFs.mkdtempSync(join(tmpdir(), "cline-fs-write-"));
}

afterEach(() => setRemoteFsReader(null));

describe("workspace writes are refused", () => {
	it("refuses writeFileSync before attempting it, and says what to do instead", () => {
		withRoot();
		const path = `${ROOT}/notes.md`;

		expect(() => writeFileSync(path, "hello")).toThrow(/execution target/);
		try {
			writeFileSync(path, "hello");
		} catch (error) {
			expect(asError(error).code).toBe("EACCES");
			expect(asError(error).path).toBe(path);
			// The message has to name the way out; a bare EACCES is what the syscall said, and it sent the model hunting.
			expect(asError(error).message).toContain("editor");
		}
	});

	it("refuses mkdirSync, so no shadowing directory appears under the root", () => {
		withRoot();

		expect(() => mkdirSync(`${ROOT}/.clinerules`, { recursive: true })).toThrow(/execution target/);
		// The point of refusing up front: had the builtin run, this would now exist locally and answer "empty" forever.
		expect(nativeFs.existsSync(ROOT)).toBe(false);
	});

	it("refuses rmSync even with force, which would otherwise report success having deleted nothing", () => {
		withRoot();

		// `force` swallows ENOENT, so the builtin's answer here is "done" — for a tree that is untouched in the target.
		expect(() => rmSync(ROOT, { recursive: true, force: true })).toThrow(/execution target/);
		expect(() => unlinkSync(`${ROOT}/style.md`)).toThrow(/execution target/);
	});

	it("refuses rename when either side is a workspace path", () => {
		withRoot();
		const dir = scratch();
		try {
			const local = join(dir, "source.txt");
			nativeFs.writeFileSync(local, "x");

			expect(() => renameSync(local, `${ROOT}/dest.txt`)).toThrow(/execution target/);
			expect(() => renameSync(`${ROOT}/source.txt`, local)).toThrow(/execution target/);
			// Neither attempt moved anything.
			expect(nativeFs.existsSync(local)).toBe(true);
		} finally {
			nativeFs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses writes when the reader has no sync half, because this is policy and not transport", () => {
		// Reads need a transport to fall back through; a refusal needs only the root. An app built without `runCommandSync`
		// must still not create directories in the workspace or report a deletion that never happened.
		setRemoteFsReader({ readFile: async () => "text", readdir: async () => [] }, [ROOT]);

		expect(() => writeFileSync(`${ROOT}/x.txt`, "x")).toThrow(/execution target/);
	});

	it("reports each blocked function once, so a retrying model does not flood the log", () => {
		const lines: string[] = [];
		setRemoteFsReader({ readFile: async () => null, readdir: async () => null }, [ROOT], (message) => lines.push(message));

		expect(() => writeFileSync(`${ROOT}/a.txt`, "a")).toThrow();
		expect(() => writeFileSync(`${ROOT}/b.txt`, "b")).toThrow();
		expect(lines.filter((line) => line.includes("writeFileSync refused"))).toHaveLength(1);
	});
});

describe("writes outside an installed root are untouched", () => {
	it("writes, renames and removes normally in this process's own filesystem", () => {
		withRoot();
		const dir = scratch();
		try {
			const file = join(dir, "a.txt");
			writeFileSync(file, "written by the host");
			expect(nativeFs.readFileSync(file, "utf8")).toBe("written by the host");

			mkdirSync(join(dir, "sub", "deep"), { recursive: true });
			expect(nativeFs.existsSync(join(dir, "sub", "deep"))).toBe(true);

			renameSync(file, join(dir, "b.txt"));
			expect(nativeFs.existsSync(file)).toBe(false);

			unlinkSync(join(dir, "b.txt"));
			rmSync(join(dir, "sub"), { recursive: true, force: true });
			expect(nativeFs.existsSync(join(dir, "sub"))).toBe(false);
		} finally {
			nativeFs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does nothing at all when no root is installed", () => {
		const dir = scratch();
		try {
			writeFileSync(join(dir, "a.txt"), "x");
			expect(nativeFs.existsSync(join(dir, "a.txt"))).toBe(true);
		} finally {
			nativeFs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the promise API refuses the same writes", () => {
	it("rejects writeFile and mkdir for workspace paths", async () => {
		withRoot();

		await expect(writeFile(`${ROOT}/a.txt`, "x")).rejects.toThrow(/execution target/);
		await expect(makeDir(`${ROOT}/.clinerules`, { recursive: true })).rejects.toThrow(/execution target/);
	});

	it("rejects a forced rm that would have resolved successfully", async () => {
		withRoot();

		// The builtin resolves this one — silently, and with nothing deleted — which is the failure mode being closed.
		await expect(remove(ROOT, { recursive: true, force: true })).rejects.toThrow(/execution target/);
	});

	it("keeps callback callers informed of the refusal", () => {
		withRoot();

		let failure: unknown;
		const returned = writeFile(`${ROOT}/a.txt`, "x", (error: unknown) => {
			failure = error;
		});
		// Callback style must not also hand back a promise nobody awaits, or the rejection goes unhandled.
		expect(returned).toBeUndefined();
		expect(asError(failure).message).toContain("execution target");
	});

	it("writes files outside the root through the same promise API", async () => {
		withRoot();
		const dir = scratch();
		try {
			const file = join(dir, "a.txt");
			await writeFile(file, "ok");
			expect(nativeFs.readFileSync(file, "utf8")).toBe("ok");
			await makeDir(join(dir, "sub"));
			expect(nativeFs.existsSync(join(dir, "sub"))).toBe(true);
		} finally {
			nativeFs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

