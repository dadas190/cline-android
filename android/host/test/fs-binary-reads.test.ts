/**
 * Byte-exact reads of workspace files (`readFileBase64` / `readFileSyncBase64` in `shims/fs-promises-impl.ts`).
 *
 * The plain reader carries a file as command output decoded as UTF-8, which is fine for the rules and settings this bridge
 * was built for and wrong for everything else: a PNG's bytes do not survive a UTF-8 decode, so re-encoding them yields a
 * different length and content than the file in Termux. The base64 channel exists to make `readFileSync(path)` honest when
 * the caller asked for bytes — and `{ encoding: "base64" | "latin1" }` correct rather than garbage.
 *
 * Paths do not exist on the test machine, which is what puts them on the fallback.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { setRemoteFsReader, type RemoteFsReader } from "../src/shims/fs-promises-impl";
import { promises, readFileSync } from "../src/shims/fs";

const ROOT = "/data/data/com.termux/files/home/cline-workspace";
const PNG = `${ROOT}/assets/logo.png`;
/** The shim mirrors Node's loose `readFile` signature, so the shape is named once here rather than cast at every call. */
const readFile = promises.readFile as (path: string, options?: unknown) => Promise<unknown>;

/** A file no UTF-8 round trip survives: NUL, a lone continuation byte, and a high-bit sequence. */
const BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0x41, 0x00, 0x7f]);
const B64 = Buffer.from(BYTES).toString("base64");

interface FakeBinary {
	base64?: Record<string, string>;
	text?: Record<string, string>;
	calls: string[];
}

function fakeReader(target: FakeBinary): RemoteFsReader {
	return {
		readFile: async (path) => {
			target.calls.push(`text:${path}`);
			return target.text?.[path] ?? null;
		},
		...(target.base64
			? {
					readFileBase64: async (path: string) => {
						target.calls.push(`b64:${path}`);
						return target.base64?.[path] ?? null;
					},
				}
			: {}),
		readdir: async () => null,
		sync: {
			readFileSync: (path) => {
				target.calls.push(`syncText:${path}`);
				return target.text?.[path] ?? null;
			},
			...(target.base64
				? {
						readFileSyncBase64: (path: string) => {
							target.calls.push(`syncB64:${path}`);
							return target.base64?.[path] ?? null;
						},
					}
				: {}),
			readdirSync: () => null,
			statSync: (path) =>
				target.base64?.[path] !== undefined || target.text?.[path] !== undefined
					? { isDirectory: false, isFile: true }
					: null,
		},
	};
}

function withBinary(target: FakeBinary): void {
	setRemoteFsReader(fakeReader(target), [ROOT]);
}

afterEach(() => setRemoteFsReader(null));

describe("sync byte reads", () => {
	it("returns the file's exact bytes through the base64 channel", () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: {}, calls: [] };
		withBinary(target);

		const read = readFileSync(PNG) as Buffer;

		expect(Buffer.isBuffer(read)).toBe(true);
		expect(Array.from(read)).toEqual(Array.from(BYTES));
		// The text channel must not be consulted for a byte read: it would have mangled these bytes.
		expect(target.calls).toEqual([`syncB64:${PNG}`]);
	});

	it("answers a base64 request with the base64 of the real file, not of a mangled decode", () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: {}, calls: [] };
		withBinary(target);

		expect(readFileSync(PNG, "base64")).toBe(B64);
	});

	it("answers an explicit encoding from the bytes it was given", () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: {}, calls: [] };
		withBinary(target);

		expect(readFileSync(PNG, "latin1")).toBe(Buffer.from(BYTES).toString("latin1"));
	});

	it("keeps using the text channel when the caller asked for utf8", () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: { [PNG]: "text answer" }, calls: [] };
		withBinary(target);

		expect(readFileSync(PNG, "utf8")).toBe("text answer");
		expect(target.calls).toEqual([`syncText:${PNG}`]);
	});

	it("accepts utf-8 spelled with a hyphen as the text request", () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: { [PNG]: "text answer" }, calls: [] };
		withBinary(target);

		expect(readFileSync(PNG, { encoding: "utf-8" })).toBe("text answer");
		expect(target.calls).toEqual([`syncText:${PNG}`]);
	});

	it("rethrows the local error when the target has no such file, rather than inventing one", () => {
		const target: FakeBinary = { base64: {}, text: {}, calls: [] };
		withBinary(target);

		expect(() => readFileSync(`${ROOT}/absent.png`)).toThrow();
	});

	it("falls back to utf8 bytes when the reader offers no binary channel, and says so by being lossy", () => {
		// Documents the boundary this change removes only where a reader implements the channel: without it, invalid UTF-8
		// arrives as replacement characters and the length is no longer the file's.
		const mangled = Buffer.from(BYTES).toString("utf8");
		const target: FakeBinary = { text: { [PNG]: mangled }, calls: [] };
		withBinary(target);

		const read = readFileSync(PNG) as Buffer;

		expect(Array.from(read)).not.toEqual(Array.from(BYTES));
		expect(target.calls).toEqual([`syncText:${PNG}`]);
	});
});

describe("async byte reads", () => {
	it("returns exact bytes for promises.readFile with no encoding", async () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: {}, calls: [] };
		withBinary(target);

		const read = (await readFile(PNG)) as Buffer;

		expect(Array.from(read)).toEqual(Array.from(BYTES));
		expect(target.calls).toEqual([`b64:${PNG}`]);
	});

	it("honours an encoding over the bytes", async () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: {}, calls: [] };
		withBinary(target);

		expect(await readFile(PNG, { encoding: "hex" })).toBe(Buffer.from(BYTES).toString("hex"));
	});

	it("uses the text channel for utf8 and never pays for a base64 round trip", async () => {
		const target: FakeBinary = { base64: { [PNG]: B64 }, text: { [PNG]: "text answer" }, calls: [] };
		withBinary(target);

		expect(await readFile(PNG, "utf8")).toBe("text answer");
		expect(target.calls).toEqual([`text:${PNG}`]);
	});

	it("rejects when the target cannot deliver the file", async () => {
		const target: FakeBinary = { base64: {}, text: {}, calls: [] };
		withBinary(target);

		await expect(readFile(`${ROOT}/absent.png`)).rejects.toThrow();
	});
});

describe("byte reads outside an installed root", () => {
	it("never reach the target, so Node answers them and fails like Node does", async () => {
		const target: FakeBinary = { base64: {}, text: {}, calls: [] };
		withBinary(target);

		expect(() => readFileSync("/definitely/not/a/real/path.bin")).toThrow();
		await expect(readFile("/definitely/not/a/real/path.bin")).rejects.toThrow();
		expect(target.calls).toEqual([]);
	});
});
