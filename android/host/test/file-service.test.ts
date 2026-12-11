/**
 * `FileService/openFile`, `openFileRelativePath` and `openImage`: the rules for turning a path or a thumbnail tap in
 * the transcript into a file the device opens.
 *
 * The resolution rules matter more here than they look, because rows now show workspace-relative paths: the row that
 * says `src/a.ts` and the RPC that receives `src/a.ts` must agree on where that is, and a relative path that walks out
 * of the workspace must not be opened just because something asked. `openImage` adds the data-URI door: the page hands
 * over base64 with no path behind it, so the bytes are staged first and only then opened.
 */

import { describe, expect, it } from "bun:test";
import { RpcRouter } from "../src/rpc/router";
import { openPath, registerFileService, resolveOpenTarget } from "../src/rpc/services/file-service";
import type { HostInbound, HostOutbound } from "../src/protocol";

const ROOT = "/data/data/com.termux/files/home/proj";

describe("resolveOpenTarget", () => {
	it("resolves a workspace-relative path against the workspace", () => {
		expect(resolveOpenTarget("src/a.ts", ROOT, true)).toBe(`${ROOT}/src/a.ts`);
		expect(resolveOpenTarget("./src/nested/../a.ts", ROOT, true)).toBe(`${ROOT}/src/a.ts`);
	});

	it("takes an absolute path at face value, including one outside the workspace", () => {
		// The read card legitimately points at files outside the project (a home-directory AGENTS.md), and the
		// desktop opens those from the same RPC.
		expect(resolveOpenTarget("/data/data/com.termux/files/home/AGENTS.md", ROOT, false)).toBe(
			"/data/data/com.termux/files/home/AGENTS.md",
		);
	});

	it("refuses a relative path that escapes the workspace", () => {
		expect(() => resolveOpenTarget("../../etc/passwd", ROOT, true)).toThrow(/outside the workspace/);
		// …and an absolute one sent to the relative-only door.
		expect(() => resolveOpenTarget("/etc/passwd", ROOT, true)).toThrow(/outside the workspace/);
	});

	it("says there is no workspace rather than resolving against an empty root", () => {
		expect(() => resolveOpenTarget("src/a.ts", "", true)).toThrow(/no workspace/);
	});
});

/**
 * Stands up a router with the file service registered and a frame log, and answers calls the way the page does.
 * Shared by both describes below: the path rules and the data-URI door are one service.
 */
const setup = (deps: {
	openFile?: (path: string) => void | Promise<void>;
	root?: string;
	openImageData?: (fileName: string, mime: string, base64: string) => Promise<void>;
}) => {
	const frames: HostOutbound[] = [];
	const opened: string[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	registerFileService(router, {
		...(deps.openFile ? { openFile: deps.openFile } : {}),
		...(deps.openImageData ? { openImageData: deps.openImageData } : {}),
		workspaceRoot: () => deps.root ?? ROOT,
	});

	const call = async (method: string, value?: string): Promise<HostOutbound> => {
		const inbound: HostInbound = {
			type: "grpc_request",
			grpc_request: {
				service: "cline.FileService",
				method,
				message: { value },
				request_id: `req-${method}-${opened.length}`,
				is_streaming: false,
			},
		};
		await router.handle(inbound);
		return frames.at(-1) as HostOutbound;
	};

	const errorOf = (frame: HostOutbound): string => {
		const response = (frame as { grpc_response?: { error?: string } }).grpc_response;
		return response?.error ?? "";
	};

	return { call, opened, errorOf };
};

describe("FileService file-open RPCs", () => {
	it("opens the absolute form of a relative path", async () => {
		const { call, opened } = setup({ openFile: (path) => void opened.push(path) });
		await call("openFileRelativePath", "src/a.ts");
		expect(opened).toEqual([`${ROOT}/src/a.ts`]);
	});

	it("opens an absolute path as sent, which is what a read card does", async () => {
		const { call, opened } = setup({ openFile: (path) => void opened.push(path) });
		await call("openFile", `${ROOT}/src/a.ts`);
		expect(opened).toEqual([`${ROOT}/src/a.ts`]);
	});

	it("answers an empty request with a message instead of opening nothing", async () => {
		const { call, opened, errorOf } = setup({ openFile: (path) => void opened.push(path) });
		const frame = await call("openFile", "   ");
		expect(opened).toEqual([]);
		expect(errorOf(frame)).toContain("no path to open");
	});

	it("refuses an escaping path before reaching the opener", async () => {
		const { call, opened, errorOf } = setup({ openFile: (path) => void opened.push(path) });
		const frame = await call("openFileRelativePath", "../secret.txt");
		expect(opened).toEqual([]);
		expect(errorOf(frame)).toContain("refusing to open it");
	});

	it("explains itself when this build has no file opener", async () => {
		const { call, errorOf } = setup({});
		const frame = await call("openFileRelativePath", "src/a.ts");
		expect(errorOf(frame)).toContain("cannot open files");
	});

	it("waits for an async opener and surfaces its failure", async () => {
		const { call, errorOf } = setup({
			openFile: async () => {
				throw new Error("Could not fetch /work/app/gone.ts: No such file or directory");
			},
		});
		const frame = await call("openFile", `${ROOT}/gone.ts`);
		expect(errorOf(frame)).toContain("No such file or directory");
	});

	it("resolves against the workspace as it is now, not as it was at boot", async () => {
		const opened: string[] = [];
		let root = ROOT;
		const deps = { openFile: (path: string) => void opened.push(path), workspaceRoot: () => root };

		await openPath("a.ts", { method: "openFileRelativePath", relativeToRoot: true }, deps);
		root = "/sdcard/other";
		await openPath("a.ts", { method: "openFileRelativePath", relativeToRoot: true }, deps);

		expect(opened).toEqual([`${ROOT}/a.ts`, "/sdcard/other/a.ts"]);
	});
});

describe("FileService/openImage", () => {
	// "hello" — the bytes only need to be real enough to compare after decoding.
	const DATA_URL = "data:image/png;base64,aGVsbG8=";

	it("hands the data URI's own base64 payload and MIME type to the phone, unencoded", async () => {
		const handed: { fileName: string; base64: string; mime: string }[] = [];
		const opened: string[] = [];
		const { call } = setup({
			// The path opener must not see the tap: the bytes arrived with it, there is no path to open.
			openFile: (path) => void opened.push(path),
			openImageData: async (fileName, mime, base64) => {
				handed.push({ fileName, base64, mime });
			},
		});

		await call("openImage", DATA_URL);

		expect(handed).toHaveLength(1);
		// The page encoded these bytes once; the host must not encode them a second time on the way to disk.
		expect(handed[0]?.base64).toBe("aGVsbG8=");
		expect(handed[0]?.fileName).toMatch(/^temp_image_\d+\.png$/);
		expect(handed[0]?.mime).toBe("image/png");
		expect(opened).toEqual([]);
	});

	it("refuses anything that is not an image data URI, like the desktop does", async () => {
		const handed: string[] = [];
		const { call, errorOf } = setup({
			openImageData: async (fileName) => void handed.push(fileName),
		});

		const frame = await call("openImage", "https://example.com/a.png");

		expect(handed).toEqual([]);
		expect(errorOf(frame)).toContain("Invalid data URI format");
	});

	it("answers an empty request with a message instead of handing over nothing", async () => {
		const handed: string[] = [];
		const { call, errorOf } = setup({
			openImageData: async (fileName) => void handed.push(fileName),
		});

		const frame = await call("openImage", "   ");

		expect(handed).toEqual([]);
		expect(errorOf(frame)).toContain("no image to open");
	});

	it("explains itself when this build cannot hand bytes to a viewer", async () => {
		const opened: string[] = [];
		const { call, errorOf } = setup({ openFile: (path) => void opened.push(path) });

		const frame = await call("openImage", DATA_URL);

		expect(opened).toEqual([]);
		expect(errorOf(frame)).toContain("cannot open images");
	});

	it("carries an image far past every ceiling the old doors carried", async () => {
		let carried = 0;
		const { call, errorOf } = setup({
			openImageData: async (_fileName, _mime, base64) => {
				// The payload rides in chunks to disk; the size that reaches the session is the page's own.
				carried = base64.length;
			},
		});

		const frame = await call("openImage", `data:image/png;base64,${"A".repeat(11 * 1024 * 1024)}`);

		expect(errorOf(frame)).toBe("");
		expect(carried).toBe(11 * 1024 * 1024);
	});
});
