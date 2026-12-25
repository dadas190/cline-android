/**
 * Whether a command that asks to run in the background really does — the source-side frame chunker.
 *
 * The device behaviour this encodes was measured, not assumed: the 12-25/12-26 crash device serialized
 * a 4019-row transcript into one 26,151,294-character frame, and every shape of that string crossing
 * the bridge as one Java String OOM'd the 256 MB heap (quoting it: 12-25; holding the chunk list:
 * 12-26). Chunking at the source keeps the app process out of the picture entirely — the pieces are
 * small, the page reassembles them — so these tests pin the wire contract the injected script relies
 * on: piece order and indices, ids shared within a sequence, wrappers small enough for the page's
 * single-script path even at worst-case escaping, and a round trip that reproduces the frame exactly,
 * surrogate halves included.
 */

import { describe, expect, test } from "bun:test";
import {
	chunkFrameForBridge,
	FRAME_CHUNK_PIECE,
	FRAME_CHUNK_THRESHOLD,
	FRAME_CHUNK_TYPE,
} from "../src/frame-chunks";

describe("chunkFrameForBridge", () => {
	test("a frame at or below the threshold crosses as-is", () => {
		const posted: string[] = [];
		const json = "x".repeat(FRAME_CHUNK_THRESHOLD);
		expect(chunkFrameForBridge(json, (wrapper) => posted.push(wrapper))).toBe(false);
		expect(posted).toEqual([]);
	});

	test("an oversized frame becomes wrappers that join back to it", () => {
		// Dense with quotes, backslashes and newlines — the shapes that make escaping worst-case.
		const unit = '{"stateJson":"line\\n\\"quote\\"\\\\back"}';
		const json = unit.repeat(Math.ceil((FRAME_CHUNK_PIECE * 3 + 77) / unit.length));
		const posted: string[] = [];
		expect(chunkFrameForBridge(json, (wrapper) => posted.push(wrapper))).toBe(true);
		expect(posted.length).toBe(Math.ceil(json.length / FRAME_CHUNK_PIECE));
		let joined = "";
		let id: string | null = null;
		posted.forEach((wrapper, index) => {
			const parsed = JSON.parse(wrapper);
			expect(parsed.type).toBe(FRAME_CHUNK_TYPE);
			expect(parsed.index).toBe(index);
			expect(parsed.count).toBe(posted.length);
			if (id === null) {
				id = parsed.id;
			} else {
				expect(parsed.id).toBe(id);
			}
			joined += parsed.data;
			// Worst-case escaping still keeps each wrapper under Kotlin's own chunk bound (512K chars),
			// so the page receives every piece on the single-script path.
			expect(wrapper.length).toBeLessThan(512 * 1024);
		});
		expect(joined).toBe(json);
	});

	test("the last piece is the remainder, and no piece is empty", () => {
		const json = "z".repeat(FRAME_CHUNK_PIECE * 2 + 123);
		const posted: string[] = [];
		expect(chunkFrameForBridge(json, (wrapper) => posted.push(wrapper))).toBe(true);
		const pieces = posted.map((wrapper) => JSON.parse(wrapper).data as string);
		expect(pieces.length).toBe(3);
		expect(pieces[pieces.length - 1]?.length).toBe(123);
		for (const piece of pieces) {
			expect(piece.length).toBeGreaterThan(0);
			expect(piece.length).toBeLessThanOrEqual(FRAME_CHUNK_PIECE);
		}
	});

	test("a surrogate pair split across pieces round-trips", () => {
		// The pair straddles the first cut: piece 0 ends with the high surrogate, piece 1 starts with
		// the low one. JSON.stringify escapes each lone half; the join restores the pair.
		const json = "x".repeat(FRAME_CHUNK_PIECE - 1) + "\uD83D\uDE00" + "y".repeat(FRAME_CHUNK_PIECE + 5);
		const posted: string[] = [];
		expect(chunkFrameForBridge(json, (wrapper) => posted.push(wrapper))).toBe(true);
		const pieces = posted.map((wrapper) => JSON.parse(wrapper).data as string);
		expect(pieces.length).toBe(3);
		expect(pieces.join("")).toBe(json);
	});

	test("consecutive sequences get different ids", () => {
		const first: string[] = [];
		const second: string[] = [];
		const json = "x".repeat(FRAME_CHUNK_PIECE * 2 + 1);
		chunkFrameForBridge(json, (wrapper) => first.push(wrapper));
		chunkFrameForBridge(json, (wrapper) => second.push(wrapper));
		expect(first.length).toBeGreaterThan(0);
		expect(second.length).toBeGreaterThan(0);
		expect(JSON.parse(first[0] ?? "").id).not.toBe(JSON.parse(second[0] ?? "").id);
	});
});