/**
 * The workspace fallback inside the Android fs shim (`shims/fs-promises-impl.ts`).
 *
 * The rules loader in `@cline/core` reads `.clinerules` through `node:fs/promises`, which on Android is this shim. The
 * workspace lives in Termux's home — another UID's files — so the local read always fails and a reader installed by the
 * app answers instead. These paths do not exist on the test machine either, which is exactly the condition under test:
 * a failed local read under a configured root must consult the reader, and one outside it must not.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { promises, setRemoteFsReader, type RemoteFsReader } from "../src/shims/fs-promises-impl";

const ROOT = "/data/data/com.termux/files/home/cline-workspace";
const RULES = `${ROOT}/.clinerules`;

interface FakeTarget {
	files: Record<string, string>;
	dirs: Record<string, Array<{ name: string; isDirectory: boolean }>>;
	calls: string[];
}

function fakeReader(target: FakeTarget): RemoteFsReader {
	return {
		readFile: async (path) => {
			target.calls.push(`read:${path}`);
			return target.files[path] ?? null;
		},
		readdir: async (path) => {
			target.calls.push(`ls:${path}`);
			return target.dirs[path] ?? null;
		},
	};
}

const readFile = promises.readFile as (path: string, options?: unknown) => Promise<unknown>;
const readdir = promises.readdir as (path: string, options?: unknown) => Promise<unknown>;
const stat = promises.stat as (path: string) => Promise<{ isDirectory(): boolean; isFile(): boolean }>;
const access = promises.access as (path: string) => Promise<void>;
const realpath = promises.realpath as (path: string) => Promise<unknown>;

function errorCode(error: unknown): string | undefined {
	return (error as { code?: string } | undefined)?.code;
}

afterEach(() => setRemoteFsReader(null));

describe("workspace fallback readFile", () => {
	it("returns the target's text when the local read fails under a configured root", async () => {
		const seen: FakeTarget = { files: { [`${RULES}/style.md`]: "Always use bun in this repo." }, dirs: {}, calls: [] };
		setRemoteFsReader(fakeReader(seen), [ROOT]);

		await expect(readFile(`${RULES}/style.md`, "utf8")).resolves.toBe("Always use bun in this repo.");
		expect(seen.calls).toEqual([`read:${RULES}/style.md`]);
	});

	it("honours the options object form of encoding", async () => {
		setRemoteFsReader(fakeReader({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] }), [ROOT]);

		await expect(readFile(`${ROOT}/AGENTS.md`, { encoding: "utf8" })).resolves.toBe("hi");
	});

	it("returns a Buffer when no encoding was asked for", async () => {
		setRemoteFsReader(fakeReader({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] }), [ROOT]);

		const value = await readFile(`${ROOT}/AGENTS.md`);
		expect(Buffer.isBuffer(value)).toBe(true);
		expect((value as Buffer).toString("utf8")).toBe("hi");
	});

	it("leaves paths outside the root alone", async () => {
		const seen: FakeTarget = { files: { "/definitely/not/here/file.txt": "nope" }, dirs: {}, calls: [] };
		setRemoteFsReader(fakeReader(seen), [ROOT]);

		await expect(readFile("/definitely/not/here/file.txt", "utf8")).rejects.toBeDefined();
		expect(seen.calls).toEqual([]);
	});

	it("rethrows the local error when the target has no such file either", async () => {
		const seen: FakeTarget = { files: {}, dirs: {}, calls: [] };
		setRemoteFsReader(fakeReader(seen), [ROOT]);

		const error = await readFile(`${RULES}/missing.md`, "utf8").catch((e) => e);
		expect(errorCode(error)).toBe("ENOENT");
		expect(seen.calls.length).toBe(1);
	});

	it("stops consulting the reader once it is removed", async () => {
		const target = fakeReader({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] });
		setRemoteFsReader(target, [ROOT]);
		await readFile(`${ROOT}/AGENTS.md`, "utf8");
		setRemoteFsReader(null);

		await expect(readFile(`${ROOT}/AGENTS.md`, "utf8")).rejects.toBeDefined();
	});
});

describe("workspace fallback readdir", () => {
	const entries = [
		{ name: "style.md", isDirectory: false },
		{ name: "workflows", isDirectory: true },
	];

	it("lists a workspace directory the process cannot open", async () => {
		setRemoteFsReader(fakeReader({ files: {}, dirs: { [RULES]: entries }, calls: [] }), [ROOT]);

		await expect(readdir(RULES)).resolves.toEqual(["style.md", "workflows"]);
	});

	it("hands back dirent-shaped objects when withFileTypes is set", async () => {
		setRemoteFsReader(fakeReader({ files: {}, dirs: { [RULES]: entries }, calls: [] }), [ROOT]);

		const listed = (await readdir(RULES, { withFileTypes: true })) as Array<{
			name: string;
			isDirectory(): boolean;
			isFile(): boolean;
		}>;
		expect(listed.map((entry) => entry.name)).toEqual(["style.md", "workflows"]);
		expect(listed[0]?.isFile()).toBe(true);
		expect(listed[1]?.isDirectory()).toBe(true);
	});

	it("rejects when neither this process nor the target has the directory", async () => {
		setRemoteFsReader(fakeReader({ files: {}, dirs: {}, calls: [] }), [ROOT]);

		const error = await readdir(`${ROOT}/nope`).catch((e) => e);
		expect(errorCode(error)).toBe("ENOENT");
	});
});

describe("workspace fallback stat, access and realpath", () => {
	it("reports a workspace directory as a directory", async () => {
		setRemoteFsReader(fakeReader({ files: {}, dirs: { [RULES]: [] }, calls: [] }), [ROOT]);

		const info = await stat(RULES);
		expect(info.isDirectory()).toBe(true);
		expect(info.isFile()).toBe(false);
	});

	it("reports a workspace file as a file, discovered by reading it", async () => {
		setRemoteFsReader(fakeReader({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] }), [ROOT]);

		const info = await stat(`${ROOT}/AGENTS.md`);
		expect(info.isFile()).toBe(true);
	});

	it("resolves access for something the target can see", async () => {
		setRemoteFsReader(fakeReader({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] }), [ROOT]);

		await expect(access(`${ROOT}/AGENTS.md`)).resolves.toBeUndefined();
	});

	it("rejects access for something neither side can see", async () => {
		setRemoteFsReader(fakeReader({ files: {}, dirs: {}, calls: [] }), [ROOT]);

		await expect(access(`${ROOT}/ghost`)).rejects.toBeDefined();
	});

	it("answers realpath with the path itself rather than another round trip", async () => {
		setRemoteFsReader(fakeReader({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] }), [ROOT]);

		await expect(realpath(`${ROOT}/AGENTS.md`)).resolves.toBe(`${ROOT}/AGENTS.md`);
	});
});
