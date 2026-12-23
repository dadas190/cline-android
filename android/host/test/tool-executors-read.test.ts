/**
 * Tests for the read/search half of the ToolExecutors adapter.
 */

import { describe, expect, test } from "bun:test";
import { createRemoteToolExecutors } from "../src/exec/tool-executors";
import { FakeTarget } from "./support/minishell";
import { TEST_WORKSPACE, makeBackend } from "./support/harness";

const ctx = {};

describe("readFile executor", () => {
	test("returns whole-file content", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "one\ntwo\nthree\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/a.txt` }, ctx);

		expect(result).toBe("one\ntwo\nthree");
	});

	test("honours the line range", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "1\n2\n3\n4\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile(
			{ path: `${TEST_WORKSPACE}/a.txt`, start_line: 2, end_line: 3 },
			ctx,
		);

		expect(result).toBe("2\n3");
	});

	test("treats null bounds as unbounded", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "x\ny\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile(
			{ path: `${TEST_WORKSPACE}/a.txt`, start_line: null, end_line: null },
			ctx,
		);

		expect(result).toBe("x\ny");
	});

	test("explains a missing file instead of throwing", async () => {
		const executors = createRemoteToolExecutors(makeBackend(new FakeTarget()));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/ghost.txt` }, ctx);

		expect(result).toContain("File not found");
	});

	test("flags binary files", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/b.bin`, Uint8Array.from([1, 0, 2, 3]));
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/b.bin` }, ctx);

		expect(result).toContain("binary file");
	});

	test("tells the model where to resume after truncation", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/big.txt`, "aaaa\nbbbb\ncccc\ndddd\neeee\n");
		// A budget far below the file size forces the read to hit the transport cap.
		const executors = createRemoteToolExecutors(makeBackend(target, { maxOutputBytes: 8 }));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/big.txt` }, ctx);

		expect(result).toContain("truncated");
		expect(result).toMatch(/start_line=\d+ of 5 total lines/);
	});
});

/**
 * A byte sequence that is unambiguously binary to the NUL sniff and shaped like a PNG header: the
 * IHDR length field (`00 00 00 0D`) guarantees NULs in the first bytes of every real PNG, which is
 * exactly what made the text path reject freshly generated images on every Android workspace.
 */
const PNG_BYTES = Uint8Array.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR: length 13 + "IHDR"
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, // 1x1 dimensions
	0x08, 0x02, 0x00, 0x00, 0x00,
]);

const visionCtx = { metadata: { modelSupportsImages: true } };

describe("readFile executor — images", () => {
	test("returns base64 image blocks for a vision model", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/shot.png`, PNG_BYTES);
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/shot.png` }, visionCtx);

		expect(Array.isArray(result)).toBe(true);
		const blocks = result as Array<Record<string, unknown>>;
		expect(blocks[0]).toEqual({ type: "text", text: "Successfully read image" });
		expect(blocks[1]).toEqual({
			type: "image",
			data: Buffer.from(PNG_BYTES).toString("base64"),
			mediaType: "image/png",
		});
	});

	test("maps the other image extensions the SDK table carries", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.jpg`, PNG_BYTES);
		target.write(`${TEST_WORKSPACE}/b.WEBP`, PNG_BYTES);
		const executors = createRemoteToolExecutors(makeBackend(target));

		const jpg = await executors.readFile({ path: `${TEST_WORKSPACE}/a.jpg` }, visionCtx);
		const webp = await executors.readFile({ path: `${TEST_WORKSPACE}/b.WEBP` }, visionCtx);

		expect(Array.isArray(jpg) && jpg[1]).toMatchObject({ type: "image", mediaType: "image/jpeg" });
		expect(Array.isArray(webp) && webp[1]).toMatchObject({ type: "image", mediaType: "image/webp" });
	});

	test("refuses image input for a model without image support", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/shot.png`, PNG_BYTES);
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/shot.png` }, ctx);

		expect(result).toBe("Current model does not support image input");
	});

	test("reports a missing image file the way the text path does", async () => {
		const executors = createRemoteToolExecutors(makeBackend(new FakeTarget()));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/ghost.png` }, visionCtx);

		expect(result).toBe(`File not found: ${TEST_WORKSPACE}/ghost.png`);
	});

	test("ignores line ranges for an image", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/shot.png`, PNG_BYTES);
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile(
			{ path: `${TEST_WORKSPACE}/shot.png`, start_line: 2, end_line: 3 },
			visionCtx,
		);

		expect(Array.isArray(result)).toBe(true);
		const blocks = result as Array<Record<string, unknown>>;
		expect(blocks[1]?.type).toBe("image");
	});

	test("refuses an image over the ceiling instead of reading it", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/huge.png`, new Uint8Array(10_000_001));
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.readFile({ path: `${TEST_WORKSPACE}/huge.png` }, visionCtx);

		expect(result).toContain("Image file too large");
	});
});

describe("search executor", () => {
	test("returns matches", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/src/a.ts`, "const needle = 7;\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.search("needle", TEST_WORKSPACE, ctx);

		expect(result).toContain("./src/a.ts:1:const needle = 7;");
	});

	test("reports no matches in words", async () => {
		const target = new FakeTarget();
		target.write(`${TEST_WORKSPACE}/a.txt`, "nothing\n");
		const executors = createRemoteToolExecutors(makeBackend(target));

		const result = await executors.search("absent", TEST_WORKSPACE, ctx);

		expect(result).toContain("No matches found");
	});
});
