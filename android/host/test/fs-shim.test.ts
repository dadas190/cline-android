/**
 * Tests for the fs shim that stands in for `node:fs/promises` on Android.
 *
 * In Javet's runtime every real promise-returning fs call hangs forever, so the SDK's I/O is routed here;
 * a wrong wrapper would look like a stalled agent rather than a broken file call. These run against the
 * builtin sync API through the shim, which is exactly what the bundle does on device.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promises } from "../src/shims/fs-promises-impl";

type Call = (...args: unknown[]) => Promise<unknown>;

const api = (name: string): Call => {
	const fn = (promises as Record<string, Call | undefined>)[name];
	if (!fn) {
		throw new Error(`the fs shim exposes no "${name}"`);
	}
	return fn;
};

function scratch(): string {
	return mkdtempSync(path.join(tmpdir(), "cline-fs-shim-"));
}

describe("fs promises shim", () => {
	it("writes and reads a file back", async () => {
		const dir = scratch();
		try {
			const file = path.join(dir, "notes.txt");
			await api("writeFile")(file, "hello android", "utf8");
			expect(await api("readFile")(file, "utf8")).toBe("hello android");
			const info = (await api("stat")(file)) as { size: number };
			expect(info.size).toBe("hello android".length);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("creates nested directories and lists them", async () => {
		const dir = scratch();
		try {
			const nested = path.join(dir, "a", "b");
			await api("mkdir")(nested, { recursive: true });
			await api("writeFile")(path.join(nested, "leaf.txt"), "x", "utf8");
			expect(await api("readdir")(nested)).toEqual(["leaf.txt"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("removes a tree the way rm does", async () => {
		const dir = scratch();
		const nested = path.join(dir, "gone");
		await api("mkdir")(nested, { recursive: true });
		await api("writeFile")(path.join(nested, "f"), "1", "utf8");
		await api("rm")(nested, { recursive: true, force: true });
		expect(await api("readdir")(dir)).toEqual([]);
		rmSync(dir, { recursive: true, force: true });
	});

	it("makes a temp directory under a prefix", async () => {
		const dir = scratch();
		try {
			const created = (await api("mkdtemp")(path.join(dir, "t-"))) as string;
			expect(created.startsWith(path.join(dir, "t-"))).toBe(true);
			expect(await api("readdir")(created)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("gives open() a handle that writes and closes", async () => {
		const dir = scratch();
		try {
			const file = path.join(dir, "handle.txt");
			const handle = (await api("open")(file, "w")) as { fd: number; write: Call; close: Call };
			await handle.write("via handle");
			await handle.close();
			expect(await api("readFile")(file, "utf8")).toBe("via handle");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("still honours a callback instead of returning a promise", async () => {
		const dir = scratch();
		try {
			const file = path.join(dir, "cb.txt");
			await api("writeFile")(file, "callback", "utf8");
			const seen = await new Promise<string>((resolve, reject) => {
				(api("readFile") as (...args: unknown[]) => void)(file, "utf8", (error: unknown, value: unknown) => {
					if (error) reject(error);
					else resolve(String(value));
				});
			});
			expect(seen).toBe("callback");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses the loop-driven APIs with an explanation", () => {
		expect(() => api("watch")(scratch())).toThrow(/libuv/);
	});
});
