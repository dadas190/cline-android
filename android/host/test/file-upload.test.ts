/**
 * `FileService/uploadFiles`: the rules for turning bytes off a phone's file sheet into a file the agent can open.
 *
 * The interesting parts are the ones a happy path hides — what a picker's name becomes, and what happens when two
 * picks share it. Replacing an earlier attachment would lose data silently, and writing to a path built straight out
 * of a `content://` URI would let a filename choose a destination outside the uploads directory.
 */

import { describe, expect, it } from "bun:test";
import { RpcRouter } from "../src/rpc/router";
import {
	DIRECT_WRITE_LIMIT_BYTES,
	MAX_UPLOAD_BYTES,
	registerFileUploadService,
	sanitizeUploadName,
	uniqueUploadDestination,
	UPLOAD_DIRECTORY,
	writeRouteFor,
	type UploadTarget,
} from "../src/rpc/services/file-upload";
import type { HostInbound, HostOutbound } from "../src/protocol";

const ROOT = "/data/data/com.termux/files/home/proj";
const UPLOAD_DIR = `${ROOT}/${UPLOAD_DIRECTORY}`;

describe("sanitizeUploadName", () => {
	it("keeps an ordinary name as it is", () => {
		expect(sanitizeUploadName("notes.md")).toBe("notes.md");
		expect(sanitizeUploadName("Q3 report (final).pdf")).toBe("Q3 report (final).pdf");
	});

	it("takes only the last segment of a path the picker reported, so a name cannot choose a directory", () => {
		expect(sanitizeUploadName("/storage/emulated/0/Download/notes.md")).toBe("notes.md");
		expect(sanitizeUploadName("../../etc/passwd")).toBe("passwd");
		expect(sanitizeUploadName("C:\\Users\\me\\notes.md")).toBe("notes.md");
	});

	it("replaces the characters a filesystem or a URL path cannot hold", () => {
		expect(sanitizeUploadName("con:file?.txt")).toBe("con_file_.txt");
		expect(sanitizeUploadName("a<b>c|d")).toBe("a_b_c_d");
		// Shell metacharacters stay: the writer single-quotes every path it hands the target, and renaming a file
		// because its name contains a space or a bracket would only make the mention harder to read.
		expect(sanitizeUploadName("a;b$(rm -rf) `x`.txt")).toBe("a;b$(rm -rf) `x`.txt");
	});

	it("refuses to produce nothing", () => {
		expect(sanitizeUploadName("..")).toBe("upload");
		expect(sanitizeUploadName("...")).toBe("upload");
		expect(sanitizeUploadName("   ")).toBe("upload");
		expect(sanitizeUploadName(undefined)).toBe("upload");
	});

	it("shortens a long name without losing its extension", () => {
		const long = sanitizeUploadName(`${"a".repeat(200)}.jsonl`);
		expect(long.length).toBeLessThanOrEqual(80);
		expect(long.endsWith(".jsonl")).toBe(true);
	});
});

/** A target that keeps files in a map, so a write is observable without a device. */
function fakeTarget(existing: Record<string, Uint8Array> = {}): UploadTarget & { written: Map<string, Uint8Array> } {
	const written = new Map<string, Uint8Array>(Object.entries(existing));
	return {
		written,
		async stat(path) {
			return { exists: written.has(path) };
		},
		async writeBytes(path, data) {
			written.set(path, data);
			return { bytesWritten: data.byteLength };
		},
	};
}

describe("uniqueUploadDestination", () => {
	it("uses the name as asked when nothing has it", async () => {
		expect(await uniqueUploadDestination(fakeTarget(), UPLOAD_DIR, "notes.md")).toEqual({
			relative: `${UPLOAD_DIRECTORY}/notes.md`,
			absolute: `${UPLOAD_DIR}/notes.md`,
		});
	});

	it("numbers the second and third pick instead of replacing the first", async () => {
		const target = fakeTarget({ [`${UPLOAD_DIR}/invoice.pdf`]: new Uint8Array([1]) });
		const second = await uniqueUploadDestination(target, UPLOAD_DIR, "invoice.pdf");
		expect(second.absolute).toBe(`${UPLOAD_DIR}/invoice-2.pdf`);
		target.written.set(second.absolute, new Uint8Array([2]));
		expect((await uniqueUploadDestination(target, UPLOAD_DIR, "invoice.pdf")).absolute).toBe(
			`${UPLOAD_DIR}/invoice-3.pdf`,
		);
	});

	it("treats a stat that cannot answer as nothing being there", async () => {
		const unreachable: UploadTarget = {
			async stat() {
				throw new Error("target unreachable");
			},
			async writeBytes() {
				return { bytesWritten: 0 };
			},
		};
		expect((await uniqueUploadDestination(unreachable, UPLOAD_DIR, "notes.md")).absolute).toBe(
			`${UPLOAD_DIR}/notes.md`,
		);
	});
});

describe("FileService.uploadFiles", () => {
	const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

	function setup(options: { target?: UploadTarget | null; root?: string; onWritten?: (paths: string[]) => void }) {
		const frames: HostOutbound[] = [];
		const logs: string[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		registerFileUploadService(router, {
			target: () => ("target" in options ? (options.target ?? null) : fakeTarget()),
			workspaceRoot: () => options.root ?? ROOT,
			log: (message) => void logs.push(message),
			...(options.onWritten ? { onWritten: options.onWritten } : {}),
		});

		const call = async (files: unknown[]): Promise<Reply> => {
			const inbound: HostInbound = {
				type: "grpc_request",
				grpc_request: {
					service: "cline.FileService",
					method: "uploadFiles",
					message: { files },
					request_id: `req-${frames.length}`,
					is_streaming: false,
				},
			};
			await router.handle(inbound);
			return frames.at(-1) as Reply;
		};

		return { call, logs };
	}

	interface Reply {
		grpc_response?: { message?: { values1?: string[]; values2?: string[] }; error?: string };
	}

	it("writes the bytes into the uploads directory and answers the relative path", async () => {
		const target = fakeTarget();
		const { call } = setup({ target });
		const reply = await call([{ name: "notes.md", dataBase64: b64("hello") }]);
		expect(reply.grpc_response?.message).toEqual({ values1: [], values2: [`${UPLOAD_DIRECTORY}/notes.md`] });
		expect([...target.written.keys()]).toEqual([`${UPLOAD_DIR}/notes.md`]);
		expect(Buffer.from(target.written.get(`${UPLOAD_DIR}/notes.md`) ?? new Uint8Array()).toString("utf8")).toBe(
			"hello",
		);
	});

	it("tells the mention search its listings are stale once a file lands", async () => {
		const target = fakeTarget();
		const invalidated: string[][] = [];
		const { call } = setup({ target, onWritten: (paths) => void invalidated.push(paths) });
		await call([{ name: "notes.md", dataBase64: b64("hello") }]);
		expect(invalidated).toEqual([[`${UPLOAD_DIRECTORY}/notes.md`]]);
	});

	it("leaves the listings alone when nothing landed", async () => {
		const invalidated: string[][] = [];
		const { call } = setup({ onWritten: (paths) => void invalidated.push(paths) });
		await call([]);
		expect(invalidated).toEqual([]);
	});

	it("keeps two picks with the same name apart", async () => {
		const target = fakeTarget();
		const { call } = setup({ target });
		const reply = await call([
			{ name: "log.txt", dataBase64: b64("first") },
			{ name: "log.txt", dataBase64: b64("second") },
		]);
		expect(reply.grpc_response?.message?.values2).toEqual([
			`${UPLOAD_DIRECTORY}/log.txt`,
			`${UPLOAD_DIRECTORY}/log-2.txt`,
		]);
	});

	it("reads the snake_case JSON spelling of the payload fields", async () => {
		const target = fakeTarget();
		const { call } = setup({ target });
		await call([{ name: "a.txt", mime_type: "text/plain", data_base64: b64("hi") }]);
		expect([...target.written.keys()]).toEqual([`${UPLOAD_DIR}/a.txt`]);
	});

	it("writes inside the uploads directory whatever the picker called the file", async () => {
		const target = fakeTarget();
		const { call } = setup({ target });
		await call([{ name: "/etc/passwd", dataBase64: b64("nope") }]);
		expect([...target.written.keys()]).toEqual([`${UPLOAD_DIR}/passwd`]);
	});

	it("rejects with a reason when no workspace is attached", async () => {
		const { call } = setup({ target: null, root: "" });
		const reply = await call([{ name: "notes.md", dataBase64: b64("hello") }]);
		expect(reply.grpc_response?.error).toContain("no execution target");
	});

	it("answers an empty pick with two empty arrays rather than an error", async () => {
		const { call } = setup({});
		const reply = await call([]);
		expect(reply.grpc_response?.message).toEqual({ values1: [], values2: [] });
		expect(reply.grpc_response?.error).toBeUndefined();
	});

	it("skips a file over the size limit and says so when nothing else landed", async () => {
		const target = fakeTarget();
		const { call, logs } = setup({ target });
		const huge = Buffer.alloc(MAX_UPLOAD_BYTES + 1024, 1).toString("base64");
		const reply = await call([{ name: "huge.bin", dataBase64: huge }]);
		expect(target.written.size).toBe(0);
		expect(reply.grpc_response?.error).toContain("huge.bin");
		expect(reply.grpc_response?.error).toContain("too large");
		expect(logs.join("\n")).toContain("skipped");
	});

	it("keeps the files that fit when one of them does not", async () => {
		const target = fakeTarget();
		const { call } = setup({ target });
		const huge = Buffer.alloc(MAX_UPLOAD_BYTES + 1024, 1).toString("base64");
		const reply = await call([
			{ name: "ok.txt", dataBase64: b64("kept") },
			{ name: "huge.bin", dataBase64: huge },
		]);
		expect(reply.grpc_response?.message?.values2).toEqual([`${UPLOAD_DIRECTORY}/ok.txt`]);
	});

	it("treats a pick that arrived empty as nothing attached", async () => {
		const { call } = setup({});
		const reply = await call([{ name: "empty.txt", dataBase64: "" }]);
		expect(reply.grpc_response?.error).toContain("empty.txt (empty)");
	});
});


/**
 * Which route a payload takes once the target can serve bytes over loopback. Small picks stay as one command — a slot
 * costs a round trip of its own — and everything else goes in a single fetch, while a target with no transfer server
 * (an SSH host, or an app build without the loopback listener) must still accept both sizes.
 */
describe("upload write routing", () => {
	/** A target that records which half of itself each file went through. */
	function routingTarget(withBulk: boolean) {
		const routes: string[] = [];
		const files = new Map<string, Uint8Array>();
		const target: UploadTarget = {
			async stat(path) {
				return { exists: files.has(path) };
			},
			async writeBytes(path, data) {
				routes.push("direct");
				files.set(path, data);
				return { bytesWritten: data.byteLength };
			},
		};
		if (withBulk) {
			target.bulkWrite = async (path, data) => {
				routes.push("bulk");
				files.set(path, data);
				return { bytesWritten: data.byteLength };
			};
		}
		return { routes, files, target };
	}

	async function upload(target: UploadTarget, name: string, payload: Uint8Array): Promise<string[]> {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		registerFileUploadService(router, { target: () => target, workspaceRoot: () => ROOT });
		await router.handle({
			type: "grpc_request",
			grpc_request: {
				service: "cline.FileService",
				method: "uploadFiles",
				message: { files: [{ name, dataBase64: Buffer.from(payload).toString("base64") }] },
				request_id: "req-route",
				is_streaming: false,
			},
		});
		const reply = frames[0]?.grpc_response;
		if (reply?.error) {
			throw new Error(reply.error);
		}
		return ((reply?.message ?? {}) as { values2?: string[] }).values2 ?? [];
	}

	it("sends a small pick through the command channel it already had", async () => {
		const { routes, files, target } = routingTarget(true);
		await upload(target, "notes.md", new TextEncoder().encode("# short"));
		expect(routes).toEqual(["direct"]);
		expect(files.size).toBe(1);
	});

	it("sends a big pick over loopback instead of chunking it across a hundred commands", async () => {
		const { routes, files, target } = routingTarget(true);
		const payload = new Uint8Array(DIRECT_WRITE_LIMIT_BYTES + 1).fill(7);
		const written = await upload(target, "log.txt", payload);
		expect(routes).toEqual(["bulk"]);
		expect(written).toEqual([`${UPLOAD_DIRECTORY}/log.txt`]);
		expect([...files.values()][0]?.byteLength).toBe(payload.byteLength);
	});

	it("still writes both sizes when the target has no transfer server", async () => {
		const { routes, files, target } = routingTarget(false);
		await upload(target, "small.txt", new TextEncoder().encode("hi"));
		await upload(target, "big.bin", new Uint8Array(DIRECT_WRITE_LIMIT_BYTES * 2).fill(3));
		expect(routes).toEqual(["direct", "direct"]);
		expect(files.size).toBe(2);
	});

	it("picks the route by size alone when both are available", () => {
		const withBulk = routingTarget(true).target;
		expect(writeRouteFor(withBulk, DIRECT_WRITE_LIMIT_BYTES)).toBe("direct");
		expect(writeRouteFor(withBulk, DIRECT_WRITE_LIMIT_BYTES + 1)).toBe("bulk");
	});
});

