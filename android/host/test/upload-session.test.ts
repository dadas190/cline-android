/**
 * `FileService/beginUpload` / `pushUploadChunk` / `endUpload` — the chunked upload protocol: a large pick
 * accumulated on the phone's disk, then moved into the workspace in one command.
 *
 * The interesting parts are the guards. An upload that ends short must be refused and cleaned up — a truncated
 * file quietly moved where tools read it is the failure this protocol exists to avoid. Every exit that abandons
 * a session must drop its temp, or the phone's storage fills with files nobody will miss until it matters. And
 * the move leg must be handed the phone path and the announced size, never bytes: that is the whole point.
 */

import { describe, expect, it } from "bun:test";
import type { HostInbound, HostOutbound } from "../src/protocol";
import { RpcRouter } from "../src/rpc/router";
import {
	MAX_UPLOAD_BYTES,
	UPLOAD_DIRECTORY,
	type UploadTarget,
} from "../src/rpc/services/file-upload";
import {
	registerUploadSessionService,
	type UploadTempStreams,
} from "../src/rpc/services/upload-session";

const ROOT = "/data/data/com.termux/files/home/proj";
const UPLOAD_DIR = `${ROOT}/${UPLOAD_DIRECTORY}`;
const PHONE_DIR = "/data/data/ai.cline.host/files/cline-attachments";

const b64 = (text: string): string =>
	Buffer.from(text, "utf8").toString("base64");

/** The phone-side temp store: `begin` hands out a path, `push` appends decoded chunks to it, `abort` deletes it. */
function fakeStreams(options: { failBegin?: string; failPush?: string } = {}) {
	const phoneFiles = new Map<string, Uint8Array>();
	const opened: Array<{
		sessionId: string;
		fileName: string;
		mime: string;
		totalBytes: number;
	}> = [];
	const aborted: string[] = [];
	const destOf = (sessionId: string): string | undefined => {
		const entry = opened.find((item) => item.sessionId === sessionId);
		return entry ? `${PHONE_DIR}/${entry.fileName}` : undefined;
	};
	const streams: UploadTempStreams = {
		begin(sessionId, fileName, mime, totalBytes) {
			if (options.failBegin) {
				return JSON.stringify({ error: options.failBegin });
			}
			opened.push({ sessionId, fileName, mime, totalBytes });
			phoneFiles.set(`${PHONE_DIR}/${fileName}`, new Uint8Array());
			return JSON.stringify({ dest: `${PHONE_DIR}/${fileName}` });
		},
		push(sessionId, dataBase64) {
			if (options.failPush) {
				return options.failPush;
			}
			const dest = destOf(sessionId);
			const existing = dest === undefined ? undefined : phoneFiles.get(dest);
			if (dest === undefined || existing === undefined) {
				return `no temp file for session ${sessionId}`;
			}
			phoneFiles.set(
				dest,
				new Uint8Array([...existing, ...Buffer.from(dataBase64, "base64")]),
			);
			return "";
		},
		abort(sessionId) {
			aborted.push(sessionId);
			const dest = destOf(sessionId);
			if (dest !== undefined) {
				phoneFiles.delete(dest);
			}
			return "";
		},
	};
	return { streams, phoneFiles, opened, aborted };
}

/** A target whose move leg copies out of the fake phone store, so the whole protocol stays observable. */
function fakeTarget(
	phoneFiles: Map<string, Uint8Array>,
	options: { withBulk?: boolean; failMove?: string } = {},
) {
	const written = new Map<string, Uint8Array>();
	const moved: Array<{
		path: string;
		filePath: string;
		expectedBytes: number;
	}> = [];
	const target: UploadTarget = {
		async stat(path) {
			return { exists: written.has(path) };
		},
		async writeBytes(path, data) {
			written.set(path, data);
			return { bytesWritten: data.byteLength };
		},
	};
	if (options.withBulk !== false) {
		target.bulkWriteFromFile = async (path, filePath, expectedBytes) => {
			moved.push({ path, filePath, expectedBytes });
			if (options.failMove) {
				throw new Error(options.failMove);
			}
			const source = phoneFiles.get(filePath);
			if (!source) {
				throw new Error(`no phone file at ${filePath}`);
			}
			written.set(path, source);
			return { bytesWritten: source.byteLength };
		};
	}
	return { target, written, moved };
}

interface Reply {
	grpc_response?: {
		message?: { sessionId?: string; values2?: string[] };
		error?: string;
	};
}

function setup(
	options: {
		streams?: UploadTempStreams | undefined;
		target?: UploadTarget | null;
		root?: string;
		onWritten?: (paths: string[]) => void;
	} = {},
) {
	const frames: HostOutbound[] = [];
	const logs: string[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	registerUploadSessionService(router, {
		streams: () =>
			"streams" in options ? options.streams : fakeStreams().streams,
		target: () =>
			"target" in options
				? (options.target ?? null)
				: fakeTarget(new Map()).target,
		workspaceRoot: () => options.root ?? ROOT,
		log: (message) => void logs.push(message),
		...(options.onWritten ? { onWritten: options.onWritten } : {}),
	});
	let counter = 0;
	const call = async (method: string, message: unknown): Promise<Reply> => {
		counter += 1;
		const inbound: HostInbound = {
			type: "grpc_request",
			grpc_request: {
				service: "cline.FileService",
				method,
				message,
				request_id: `req-${counter}`,
				is_streaming: false,
			},
		};
		await router.handle(inbound);
		return frames.at(-1) as Reply;
	};
	return { call, logs };
}

describe("FileService chunked upload", () => {
	it("opens a session, accepts slices, and moves the finished file into the workspace", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles);
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const begin = await call("beginUpload", {
			name: "notes.txt",
			mimeType: "text/plain",
			totalBytes: 11,
		});
		const sessionId = begin.grpc_response?.message?.sessionId;
		expect(sessionId).toBeTruthy();

		// Two slices — 6 bytes then 5 — exactly what was announced.
		const first = await call("pushUploadChunk", {
			sessionId,
			dataBase64: b64("hello wo"),
		});
		expect(first.grpc_response?.error).toBeUndefined();
		await call("pushUploadChunk", { sessionId, dataBase64: b64("rld") });

		const end = await call("endUpload", { sessionId });
		expect(end.grpc_response?.message?.values2).toEqual([
			`${UPLOAD_DIRECTORY}/notes.txt`,
		]);
		expect(destination.written.get(`${UPLOAD_DIR}/notes.txt`)).toEqual(
			new TextEncoder().encode("hello world"),
		);
		// The move leg was handed the phone path and the announced size — never bytes. The temp name is the
		// session's own, so a picker name can never collide two uploads onto one temp.
		expect(destination.moved).toHaveLength(1);
		expect(destination.moved[0]!.path).toBe(`${UPLOAD_DIR}/notes.txt`);
		expect(destination.moved[0]!.expectedBytes).toBe(11);
		expect(destination.moved[0]!.filePath).toContain("upload-");
		// The temp is gone and the mention cache knows.
		expect(phone.aborted).toContain(sessionId!);
		expect(phone.phoneFiles.size).toBe(0);
	});

	it("refuses an upload that ended short, and drops its temp", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles);
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const begin = await call("beginUpload", {
			name: "log.txt",
			totalBytes: 10,
		});
		const sessionId = begin.grpc_response?.message?.sessionId;
		await call("pushUploadChunk", { sessionId, dataBase64: b64("12345") });

		const end = await call("endUpload", { sessionId });
		expect(end.grpc_response?.error).toContain("ended after 5 of 10 bytes");
		expect(phone.aborted).toContain(sessionId!);
		expect(destination.written.size).toBe(0);
		// The session is gone: a second end cannot act on it.
		const again = await call("endUpload", { sessionId });
		expect(again.grpc_response?.error).toContain("No upload session");
	});

	it("names a workspace with no bulk route before a byte moves", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles, { withBulk: false });
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const begin = await call("beginUpload", {
			name: "big.bin",
			totalBytes: 1024,
		});
		expect(begin.grpc_response?.error).toContain(
			"no route that can move a file",
		);
		// Nothing was opened on the phone: the refusal comes before the first slice, not after 100 MB of them.
		expect(phone.opened).toEqual([]);
	});

	it("refuses a size over the ceiling, and a size the picker did not report", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles);
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const over = await call("beginUpload", {
			name: "huge.bin",
			totalBytes: MAX_UPLOAD_BYTES + 1,
		});
		expect(over.grpc_response?.error).toContain("over the 100 MB limit");
		const none = await call("beginUpload", { name: "mystery.bin" });
		expect(none.grpc_response?.error).toContain("reported no size");
		expect(phone.opened).toEqual([]);
	});

	it("rejects a push to a session that is not open, and an empty chunk", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles);
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const unknown = await call("pushUploadChunk", {
			sessionId: "ups-nope",
			dataBase64: b64("x"),
		});
		expect(unknown.grpc_response?.error).toContain("No upload session");

		const begin = await call("beginUpload", { name: "a.bin", totalBytes: 4 });
		const sessionId = begin.grpc_response?.message?.sessionId;
		const empty = await call("pushUploadChunk", { sessionId, dataBase64: "" });
		expect(empty.grpc_response?.error).toContain("empty chunk");
		// The empty chunk abandoned the session, so the next push cannot find it either.
		const after = await call("pushUploadChunk", {
			sessionId,
			dataBase64: b64("abcd"),
		});
		expect(after.grpc_response?.error).toContain("No upload session");
		expect(phone.aborted).toContain(sessionId!);
	});

	it("cleans the temp when the move leg fails, and names the failure", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles, {
			failMove: "disk on the target is full",
		});
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const begin = await call("beginUpload", { name: "a.bin", totalBytes: 4 });
		const sessionId = begin.grpc_response?.message?.sessionId;
		await call("pushUploadChunk", { sessionId, dataBase64: b64("abcd") });

		const end = await call("endUpload", { sessionId });
		expect(end.grpc_response?.error).toContain("disk on the target is full");
		expect(phone.aborted).toContain(sessionId!);
		expect(destination.written.size).toBe(0);
	});

	it("sanitizes the picker's name for the workspace path", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles);
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const begin = await call("beginUpload", {
			name: "../../evil.txt",
			totalBytes: 2,
		});
		const sessionId = begin.grpc_response?.message?.sessionId;
		await call("pushUploadChunk", { sessionId, dataBase64: b64("hi") });
		const end = await call("endUpload", { sessionId });
		expect(end.grpc_response?.message?.values2).toEqual([
			`${UPLOAD_DIRECTORY}/evil.txt`,
		]);
		expect([...destination.written.keys()]).toEqual([`${UPLOAD_DIR}/evil.txt`]);
	});

	it("tells the mention search its listings are stale once the file lands", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles);
		const invalidated: string[][] = [];
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
			onWritten: (paths) => void invalidated.push(paths),
		});

		const begin = await call("beginUpload", { name: "a.bin", totalBytes: 2 });
		const sessionId = begin.grpc_response?.message?.sessionId;
		await call("pushUploadChunk", { sessionId, dataBase64: b64("hi") });
		await call("endUpload", { sessionId });
		expect(invalidated).toEqual([[`${UPLOAD_DIRECTORY}/a.bin`]]);
	});

	it("answers a begin the phone store refused, and a build without the store at all", async () => {
		const refused = fakeStreams({
			failBegin: "could not create the temp directory",
		});
		const destination = fakeTarget(refused.phoneFiles);
		const refusedSetup = setup({
			streams: refused.streams,
			target: destination.target,
		});
		const begin = await refusedSetup.call("beginUpload", {
			name: "a.bin",
			totalBytes: 4,
		});
		expect(begin.grpc_response?.error).toContain(
			"could not create the temp directory",
		);

		const storeless = setup({ streams: undefined, target: destination.target });
		const noStore = await storeless.call("beginUpload", {
			name: "a.bin",
			totalBytes: 4,
		});
		expect(noStore.grpc_response?.error).toContain("cannot stream uploads");
	});

	it("falls back to a binary mime when the picker reported none, and names the temp for the session", async () => {
		const phone = fakeStreams();
		const destination = fakeTarget(phone.phoneFiles);
		const { call } = setup({
			streams: phone.streams,
			target: destination.target,
		});

		const begin = await call("beginUpload", { name: "a.bin", totalBytes: 2 });
		expect(phone.opened[0]!.mime).toBe("application/octet-stream");
		// The temp is named for the session, not the picker: two same-named uploads cannot share one temp.
		expect(phone.opened[0]!.fileName).toBe(
			`upload-${begin.grpc_response?.message?.sessionId}`,
		);
	});
});
