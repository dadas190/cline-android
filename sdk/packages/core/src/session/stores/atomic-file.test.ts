import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The atomic write, and the fallback for hosts whose `fs/promises` hands back an incomplete
 * `FileHandle`. Javet (the Android runtime) is the reason the fallback exists: its `open()`
 * succeeds with a handle that has no `writeFile`, and every compaction sidecar write died on
 * `handle.writeFile is not a function` while the compaction itself had already succeeded.
 */
describe("writeFileAtomic", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "atomic-file-"));
		vi.resetModules();
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		// `doMock` registrations outlive the module registry reset; without this the throwing
		// `open` of one test is still installed for the next.
		vi.doUnmock("node:fs/promises");
		vi.resetModules();
	});

	it("writes through the temp file and renames when the handle is complete", async () => {
		const calls: string[] = [];
		const handle = {
			writeFile: vi.fn(async () => {
				calls.push("writeFile");
			}),
			sync: vi.fn(async () => {
				calls.push("sync");
			}),
			close: vi.fn(async () => {
				calls.push("close");
			}),
		};
		const rename = vi.fn(async () => {
			calls.push("rename");
		});
		const real =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		vi.doMock("node:fs/promises", async () => ({
			...real,
			open: vi.fn(async () => handle),
			rename,
		}));
		const { writeFileAtomic } = await import("./atomic-file");

		const target = join(dir, "nested", "state.json");
		await writeFileAtomic(target, '{"ok":true}');

		expect(handle.writeFile).toHaveBeenCalledWith('{"ok":true}', {
			encoding: "utf8",
		});
		expect(rename.mock.calls[0]?.[1]).toBe(target);
		// The temp write, the flush, the close, the rename — then the best-effort directory fsync,
		// which reopens through the same (mocked) `open` and syncs/closes again.
		expect(calls).toEqual([
			"writeFile",
			"sync",
			"close",
			"rename",
			"sync",
			"close",
		]);
	});

	it("falls back to a direct write when the handle has no writeFile (Javet)", async () => {
		const real =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		const openSpy = vi.fn(async () => ({}) as never);
		vi.doMock("node:fs/promises", async () => ({
			...real,
			open: openSpy,
		}));
		const { writeFileAtomic } = await import("./atomic-file");

		const target = join(dir, "sidecar.json");
		// Must not throw: the compaction flow logs this write as an error when it fails, after the
		// compaction it serves has already succeeded.
		await writeFileAtomic(target, "fallback contents");

		expect(openSpy).toHaveBeenCalled();
		expect(readFileSync(target, "utf8")).toBe("fallback contents");
		// Nothing but the target in the directory: the fallback's sync cleanup owns the temp file.
		expect(readdirSync(dir)).toEqual(["sidecar.json"]);
	});

	it("cleans up a created temp file before falling back", async () => {
		// The Javet shape above never creates the temp file (the mocked `open` does not touch the
		// disk), so this covers the other half: a host whose `open` really creates the file but
		// whose handle is partial must not leave the temp file next to the target.
		const real =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		vi.doMock("node:fs/promises", async () => ({
			...real,
			open: vi.fn(async (path: unknown, flags: unknown) => {
				const { openSync, closeSync } = await import("node:fs");
				const fd = openSync(path as string, flags as never);
				closeSync(fd);
				return {} as never;
			}),
		}));
		const { writeFileAtomic } = await import("./atomic-file");

		const target = join(dir, "sidecar.json");
		await writeFileAtomic(target, "fallback contents");

		expect(readFileSync(target, "utf8")).toBe("fallback contents");
		expect(readdirSync(dir)).toEqual(["sidecar.json"]);
	});

	it("still throws when the real open fails", async () => {
		const real =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		vi.doMock("node:fs/promises", async () => ({
			...real,
			open: vi.fn(async () => {
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			}),
		}));
		const { writeFileAtomic } = await import("./atomic-file");

		await expect(writeFileAtomic(join(dir, "nope.json"), "x")).rejects.toThrow(
			"EACCES",
		);
	});

	it("writes the file for real when nothing is mocked (regression guard)", async () => {
		const { writeFileAtomic } = await import("./atomic-file");

		const target = join(dir, "real", "file.json");
		await writeFileAtomic(target, "real contents");

		expect(readFileSync(target, "utf8")).toBe("real contents");
		expect(existsSync(target)).toBe(true);
	});
});
