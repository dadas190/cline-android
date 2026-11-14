import { describe, expect, it } from "bun:test";
import { PartialStream } from "../src/agent/partial-stream";

function makeStream(coalesceMs = 1_000) {
	const updates: number[] = [];
	let next = 1_000;
	const stream = new PartialStream({
		nextTs: () => (next += 1),
		onUpdate: () => updates.push(next),
		coalesceMs,
	});
	return { stream, updates };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("PartialStream", () => {
	it("accumulates deltas when the SDK sends only chunks", () => {
		const { stream } = makeStream();
		stream.delta("text", "Hel");
		stream.delta("text", "lo there");
		expect(stream.current()).toHaveLength(1);
		expect(stream.current()[0]).toMatchObject({ say: "text", text: "Hello there", partial: true });
	});

	it("trusts `accumulated` when the SDK provides it", () => {
		const { stream } = makeStream();
		stream.delta("text", "ignored", "full sentence");
		expect(stream.current()[0]?.text).toBe("full sentence");
	});

	it("keeps one row id per kind so the webview updates in place", () => {
		const { stream } = makeStream();
		stream.delta("text", "a");
		const firstTs = stream.current()[0]?.ts;
		stream.delta("text", "b");
		expect(stream.current()[0]?.ts).toBe(firstTs);
	});

	it("orders rows by the kind that started first", () => {
		const { stream } = makeStream();
		stream.delta("reasoning", "thinking");
		stream.delta("text", "answer");
		expect(stream.current().map((row) => row.say)).toEqual(["reasoning", "text"]);
	});

	it("coalesces updates while deltas arrive", async () => {
		const { stream, updates } = makeStream(5);
		stream.delta("text", "a");
		stream.delta("text", "b");
		stream.delta("text", "c");
		expect(updates).toHaveLength(0);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(updates).toHaveLength(1);
	});

	it("drops the row when the block closes, since the transcript carries it now", () => {
		const { stream, updates } = makeStream();
		stream.delta("text", "half");
		stream.end("text", "half a paragraph");
		expect(stream.current()).toHaveLength(0);
		// Closing must publish immediately: the next snapshot cannot wait for the coalescing window.
		expect(updates).toHaveLength(1);
	});

	it("forgets everything on reset without scheduling more work", async () => {
		const { stream, updates } = makeStream(5);
		stream.delta("text", "a");
		stream.reset();
		expect(stream.current()).toHaveLength(0);
		await tick();
		expect(updates).toHaveLength(0);
	});

	it("starts a fresh row for the next turn", () => {
		const { stream } = makeStream();
		stream.delta("text", "first");
		stream.end("text");
		stream.delta("text", "second");
		expect(stream.current()).toHaveLength(1);
		expect(stream.current()[0]?.text).toBe("second");
	});
});
