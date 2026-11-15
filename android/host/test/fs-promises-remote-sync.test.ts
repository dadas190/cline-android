/**
 * The synchronous half of the workspace fallback (`shims/fs.ts` + the sync section of `fs-promises-impl.ts`).
 *
 * `existsSync`, `readFileSync` and friends have no promise to await, so the async reader cannot serve them — without
 * this half, every workspace path read synchronously reported "not there" even after the async reads started working.
 * The paths used here do not exist on the test machine either, which is the condition under test: a failed local call
 * under a configured root must ask the target, and one outside it must not.
 *
 * Everything is imported from `../src/shims/fs`, not the impl, because that module is what the SDK actually gets: it
 * re-exports `node:fs` wholesale and shadows seven names. A test that reached past it to the impl would pass even if the
 * shadowing itself were broken.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { setRemoteFsReader, type RemoteFsReaderSync } from "../src/shims/fs-promises-impl";
import fsDefault, {
	existsSync,
	mkdirSync,
	promises,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "../src/shims/fs";

const ROOT = "/data/data/com.termux/files/home/cline-workspace";
const RULES = `${ROOT}/.clinerules`;

interface FakeTarget {
	files: Record<string, string>;
	dirs: Record<string, Array<{ name: string; isDirectory: boolean }>>;
	calls: string[];
}

function fakeSync(target: FakeTarget): RemoteFsReaderSync {
	return {
		readFileSync: (path) => {
			target.calls.push(`read:${path}`);
			return target.files[path] ?? null;
		},
		readdirSync: (path) => {
			target.calls.push(`ls:${path}`);
			return target.dirs[path] ?? null;
		},
		statSync: (path) => {
			target.calls.push(`stat:${path}`);
			if (target.dirs[path]) {
				return { isDirectory: true, isFile: false };
			}
			return target.files[path] !== undefined ? { isDirectory: false, isFile: true } : null;
		},
	};
}

/** Install a reader whose sync half answers from the fake target. */
function withTarget(target: FakeTarget): void {
	setRemoteFsReader({ readFile: async () => null, readdir: async () => null, sync: fakeSync(target) }, [ROOT]);
}

function errorCode(error: unknown): string | undefined {
	return (error as { code?: string } | undefined)?.code;
}

afterEach(() => setRemoteFsReader(null));

describe("sync workspace existsSync", () => {
	it("says yes to a file the execution target can read", () => {
		const seen: FakeTarget = { files: { [`${RULES}/style.md`]: "Use bun." }, dirs: {}, calls: [] };
		withTarget(seen);

		expect(existsSync(`${RULES}/style.md`)).toBe(true);
		expect(seen.calls).toEqual([`stat:${RULES}/style.md`]);
	});

	it("says yes to a directory, from one kind probe rather than a read", () => {
		const seen: FakeTarget = { files: {}, dirs: { [RULES]: [{ name: "style.md", isDirectory: false }] }, calls: [] };
		withTarget(seen);

		expect(existsSync(RULES)).toBe(true);
		expect(seen.calls).toEqual([`stat:${RULES}`]);
	});

	it("says no to something neither side has, without chaining extra probes", () => {
		const seen: FakeTarget = { files: {}, dirs: {}, calls: [] };
		withTarget(seen);

		expect(existsSync(`${ROOT}/ghost.md`)).toBe(false);
		// One round trip per miss matters: rules discovery walks candidates, and three probes each would add seconds.
		expect(seen.calls).toEqual([`stat:${ROOT}/ghost.md`]);
	});

	it("never asks the target about a path outside the root", () => {
		const seen: FakeTarget = { files: { "/etc/passwd": "nope" }, dirs: {}, calls: [] };
		withTarget(seen);

		expect(existsSync("/definitely/not/here/file.txt")).toBe(false);
		expect(seen.calls).toEqual([]);
	});

	it("still answers for this process's own files without leaving the process", () => {
		const seen: FakeTarget = { files: {}, dirs: {}, calls: [] };
		withTarget(seen);

		expect(existsSync(import.meta.path)).toBe(true);
		expect(seen.calls).toEqual([]);
	});
});

describe("sync workspace readFileSync", () => {
	it("returns text when the local open fails under the root", () => {
		withTarget({ files: { [`${RULES}/style.md`]: "Always use bun in this repo." }, dirs: {}, calls: [] });

		expect(readFileSync(`${RULES}/style.md`, "utf8")).toBe("Always use bun in this repo.");
	});

	it("honours the options object form of encoding", () => {
		withTarget({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] });

		expect(readFileSync(`${ROOT}/AGENTS.md`, { encoding: "utf8" })).toBe("hi");
	});

	it("returns a Buffer when no encoding was asked for", () => {
		withTarget({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] });

		const value = readFileSync(`${ROOT}/AGENTS.md`);
		expect(Buffer.isBuffer(value)).toBe(true);
		expect((value as Buffer).toString("utf8")).toBe("hi");
	});

	it("rethrows the local error when the target has no such file either", () => {
		withTarget({ files: {}, dirs: {}, calls: [] });

		let caught: unknown;
		try {
			readFileSync(`${RULES}/missing.md`, "utf8");
		} catch (error) {
			caught = error;
		}
		expect(errorCode(caught)).toBe("ENOENT");
	});

	it("never consults the target for something that is not a path", () => {
		const seen: FakeTarget = { files: {}, dirs: {}, calls: [] };
		withTarget(seen);

		let caught: unknown;
		try {
			readFileSync({ notAPath: true } as unknown as string, "utf8");
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeDefined();
		expect(seen.calls).toEqual([]);
	});
});

describe("sync workspace readdirSync, statSync and realpathSync", () => {
	const entries = [
		{ name: "style.md", isDirectory: false },
		{ name: "workflows", isDirectory: true },
	];

	it("lists names for a directory this process cannot open", () => {
		withTarget({ files: {}, dirs: { [RULES]: entries }, calls: [] });

		expect(readdirSync(RULES)).toEqual(["style.md", "workflows"]);
	});

	it("hands back dirent-shaped objects when withFileTypes is set", () => {
		withTarget({ files: {}, dirs: { [RULES]: entries }, calls: [] });

		const listed = readdirSync(RULES, { withFileTypes: true }) as Array<{
			name: string;
			isDirectory(): boolean;
			isFile(): boolean;
		}>;
		expect(listed.map((entry) => entry.name)).toEqual(["style.md", "workflows"]);
		expect(listed[0]?.isFile()).toBe(true);
		expect(listed[1]?.isDirectory()).toBe(true);
	});

	it("reports kind from one stat round trip", () => {
		const seen: FakeTarget = { files: {}, dirs: { [RULES]: [] }, calls: [] };
		withTarget(seen);

		const info = statSync(RULES) as { isDirectory(): boolean; size: number };
		expect(info.isDirectory()).toBe(true);
		expect(seen.calls).toEqual([`stat:${RULES}`]);
	});

	it("resolves realpath to the path itself, since it is already absolute inside the target", () => {
		withTarget({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] });

		expect(realpathSync(`${ROOT}/AGENTS.md`)).toBe(`${ROOT}/AGENTS.md`);
	});
});

describe("sync fallbacks are opt-in", () => {
	it("changes nothing when the installed reader has no sync half", () => {
		setRemoteFsReader({ readFile: async () => "text", readdir: async () => [] }, [ROOT]);

		expect(existsSync(`${RULES}/style.md`)).toBe(false);
		expect(() => readFileSync(`${RULES}/style.md`, "utf8")).toThrow();
	});

	it("is removed along with the reader", () => {
		withTarget({ files: { [`${ROOT}/AGENTS.md`]: "hi" }, dirs: {}, calls: [] });
		expect(existsSync(`${ROOT}/AGENTS.md`)).toBe(true);
		setRemoteFsReader(null);

		expect(existsSync(`${ROOT}/AGENTS.md`)).toBe(false);
	});
});

describe("statSync throwIfNoEntry", () => {
	// `getCachedSettings()` in @cline/core probes an optional file with exactly this call shape. An override that drops
	// the options argument makes it throw ENOENT instead of returning undefined, which failed the whole session on
	// Android before a single request went out — so the contract is tested, not just the happy path.
	it("returns undefined for a missing path when asked not to throw", () => {
		setRemoteFsReader(null);

		expect(statSync("/definitely/not/here/settings.json", { throwIfNoEntry: false })).toBeUndefined();
	});

	it("still asks the target, and returns undefined only if neither side has it", () => {
		const seen: FakeTarget = { files: {}, dirs: {}, calls: [] };
		withTarget(seen);

		expect(statSync(`${ROOT}/nothing-here.json`, { throwIfNoEntry: false })).toBeUndefined();
		expect(seen.calls).toEqual([`stat:${ROOT}/nothing-here.json`]);
	});

	it("reports a workspace file the target can see, even with throwIfNoEntry set", () => {
		withTarget({ files: { [`${RULES}/style.md`]: "hi" }, dirs: {}, calls: [] });

		const info = statSync(`${RULES}/style.md`, { throwIfNoEntry: false }) as { isFile(): boolean };
		expect(info.isFile()).toBe(true);
	});

	it("keeps throwing without the option, so a plain stat still reports ENOENT", () => {
		withTarget({ files: {}, dirs: {}, calls: [] });

		expect(() => statSync(`${ROOT}/nothing-here.json`)).toThrow();
	});
});

describe("the fs module the SDK receives", () => {
	it("shadows the overridden sync names on the default export and leaves the rest real", () => {
		const fs = fsDefault as Record<string, unknown>;

		expect(fs.existsSync).toBe(existsSync);
		expect(fs.readFileSync).toBe(readFileSync);
		expect(fs.readdirSync).toBe(readdirSync);
		expect(fs.statSync).toBe(statSync);
		expect(fs.realpathSync).toBe(realpathSync);
		// Neighbours must still be present. Writes are shadowed too — they refuse workspace paths, which is what
		// `fs-workspace-writes.test.ts` covers — but they stay callable for everything else, so the API's shape is unchanged.
		expect(fs.writeFileSync).toBe(writeFileSync);
		expect(fs.mkdirSync).toBe(mkdirSync);
		expect(typeof (fs.promises as Record<string, unknown>).readFile).toBe("function");
	});
});

describe("remote stats carry size and mtime", () => {
	/** The shape `Stats` callers actually read: kind predicates, `size`, and an mtime in both forms. */
	interface StatsShaped {
		isFile(): boolean;
		isDirectory(): boolean;
		size: number;
		mtimeMs: number;
		mtime: Date;
		atimeMs: number;
	}

	function withSizedTarget(size: number, mtimeMs: number): void {
		setRemoteFsReader(
			{
				readFile: async () => null,
				readdir: async () => null,
				sync: {
					readFileSync: () => null,
					readdirSync: () => null,
					statSync: (path) =>
						path.endsWith(".md") ? { isDirectory: false, isFile: true, size, mtimeMs } : null,
				},
			},
			[ROOT],
		);
	}

	it("reports the file's real size instead of zero", () => {
		withSizedTarget(4213, 1_731_600_000_000);

		const info = statSync(`${ROOT}/style.md`) as StatsShaped;
		expect(info.isFile()).toBe(true);
		expect(info.size).toBe(4213);
	});

	it("reports mtime in both forms, so either one is usable", () => {
		withSizedTarget(7, 1_731_600_000_000);

		const info = statSync(`${ROOT}/style.md`) as StatsShaped;
		expect(info.mtimeMs).toBe(1_731_600_000_000);
		expect(info.mtime.getTime()).toBe(1_731_600_000_000);
	});

	it("leaves unmeasured fields at zero rather than inventing them", () => {
		// A target without `wc`/`stat` answers kind only. Copying mtime into atime would present a guess as a measurement.
		setRemoteFsReader(
			{
				readFile: async () => null,
				readdir: async () => null,
				sync: {
					readFileSync: () => null,
					readdirSync: () => null,
					statSync: () => ({ isDirectory: false, isFile: true }),
				},
			},
			[ROOT],
		);

		const info = statSync(`${ROOT}/style.md`) as StatsShaped;
		expect(info.isFile()).toBe(true);
		expect(info.size).toBe(0);
		expect(info.mtimeMs).toBe(0);
		expect(info.atimeMs).toBe(0);
	});

	it("carries the same numbers through the promise API", async () => {
		setRemoteFsReader(
			{
				readFile: async () => null,
				readdir: async () => null,
				stat: async () => ({ isDirectory: false, isFile: true, size: 99, mtimeMs: 1_700_000_000_000 }),
			},
			[ROOT],
		);

		const stat = promises.stat as (path: string) => Promise<StatsShaped>;
		const info = await stat(`${ROOT}/style.md`);
		expect(info.size).toBe(99);
		expect(info.mtimeMs).toBe(1_700_000_000_000);
	});
});

