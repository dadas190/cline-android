import { describe, expect, it } from "bun:test";
import { projectDisplayMessages, type DisplayMessageLike } from "../src/agent/display-mapping";

const textBlock = (text: string) => ({ type: "text", text });
const entry = (
	role: string,
	content: unknown,
	extra: { id?: string; ts?: number } = {},
): DisplayMessageLike => ({
	message: {
		role,
		content,
		...(extra.id !== undefined ? { id: extra.id } : {}),
		...(extra.ts !== undefined ? { metadata: { ts: extra.ts } } : {}),
	},
});

const opts = { baseTs: 1000, epoch: 7, startSeq: 0 };

describe("projectDisplayMessages", () => {
	it("maps the opening user message to a task row and later ones to feedback", () => {
		const { messages } = projectDisplayMessages(
			[entry("user", "build a parser"), entry("assistant", "sure"), entry("user", "make it faster")],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "text", "user_feedback"]);
		expect(messages.map((m) => m.type)).toEqual(["say", "say", "say"]);
	});

	it("accepts a plain string or an array of content blocks", () => {
		const fromString = projectDisplayMessages([entry("assistant", "hello")], opts);
		const fromBlocks = projectDisplayMessages([entry("assistant", [textBlock("hello")])], opts);

		expect(fromString.messages[0]?.text).toBe("hello");
		expect(fromBlocks.messages[0]?.text).toBe("hello");
	});

	it("keeps reasoning in its own row so the UI can fold it", () => {
		const { messages } = projectDisplayMessages(
			[entry("assistant", [{ type: "reasoning", text: "thinking hard" }, textBlock("answer")])],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["text", "reasoning"]);
	});

	it("counts tool blocks instead of dropping them silently", () => {
		const { messages, skippedToolBlocks } = projectDisplayMessages([
			entry("assistant", [textBlock("running"), { type: "tool_use", name: "bash" }, { type: "tool_result" }]),
		], opts);

		expect(messages.map((m) => m.say)).toEqual(["text"]);
		expect(skippedToolBlocks).toBe(2);
	});

	it("skips system/other roles and malformed entries", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("system", "instructions"),
				{ message: {} },
				entry("assistant", ""),
				entry("assistant", "real"),
			],
			opts,
		);

		expect(messages.map((m) => m.text)).toEqual(["real"]);
	});

	it("produces unique increasing ts even when timestamps collide or are missing", () => {
		const { messages } = projectDisplayMessages(
			[entry("user", "a", { ts: 500 }), entry("assistant", "b", { ts: 500 }), entry("user", "c"), entry("assistant", "d")],
			opts,
		);

		const timestamps = messages.map((m) => m.ts);
		expect(new Set(timestamps).size).toBe(4);
		expect([...timestamps].sort((x, y) => x - y)).toEqual(timestamps);
	});

	it("dedupes a message that reappears across snapshots", () => {
		const { messages } = projectDisplayMessages(
			[entry("assistant", "twice", { id: "m1" }), entry("assistant", "twice", { id: "m1" })],
			opts,
		);

		expect(messages).toHaveLength(1);
	});

	it("stamps seq from the caller's counter and carries the epoch fence", () => {
		const { messages, nextSeq } = projectDisplayMessages([entry("user", "a"), entry("assistant", "b")], {
			...opts,
			startSeq: 10,
		});

		expect(messages.map((m) => m.seq)).toEqual([11, 12]);
		expect(nextSeq).toBe(12);
		expect(messages.every((m) => m.epoch === 7)).toBe(true);
	});
});
