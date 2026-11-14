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

		// Document order: the model thought, then answered.
		expect(messages.map((m) => m.say)).toEqual(["reasoning", "text"]);
	});

	it("renders tool calls in place instead of grouping them away", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [
					textBlock("let me read it"),
					{ type: "tool_use", id: "call-1", name: "read_file", input: { path: "/a.ts" } },
					textBlock("now I see why"),
				]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["text", "tool", "text"]);
		expect(JSON.parse(messages[1]?.text ?? "{}")).toEqual({ tool: "readFile", path: "/a.ts" });
	});

	it("renders command output and resolves the tool from its call id", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [{ type: "tool_use", id: "call-9", name: "run_commands", input: { commands: ["ls"] } }]),
				entry("user", [{ type: "tool_result", tool_use_id: "call-9", content: "a.ts\nb.ts" }]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["command", "command_output"]);
		expect(messages[1]?.text).toBe("a.ts\nb.ts");
	});

	it("surfaces failed tool results as an error row", () => {
		const { messages } = projectDisplayMessages(
			[entry("user", [{ type: "tool_result", name: "editor", is_error: true, content: "old_text not found" }])],
			opts,
		);

		expect(messages[0]?.say).toBe("error");
		expect(messages[0]?.text).toContain("editor failed");
		expect(messages[0]?.text).toContain("old_text not found");
	});

	it("does not paste successful read results into chat, but counts them", () => {
		const { messages, unrenderedToolResults } = projectDisplayMessages(
			[
				entry("assistant", [{ type: "tool_use", id: "c1", name: "read_file", input: { path: "/big.ts" } }]),
				entry("user", [{ type: "tool_result", tool_use_id: "c1", content: "x".repeat(9000) }]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["tool"]);
		expect(unrenderedToolResults).toBe(1);
	});

	it("truncates oversized command output so one run cannot bloat every snapshot", () => {
		const { messages } = projectDisplayMessages(
			[entry("user", [{ type: "tool_result", name: "execute_command", content: "y".repeat(9000) }])],
			opts,
		);

		const text = messages[0]?.text ?? "";
		expect(text.length).toBeLessThan(4200);
		expect(text).toContain("[truncated 5000 chars]");
	});

	it("joins block-array output and notes non-text blocks", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", [
					{
						type: "tool_result",
						name: "execute_command",
						content: [{ type: "text", text: "first" }, { type: "image", data: "zz" }],
					},
				]),
			],
			opts,
		);

		expect(messages[0]?.text).toBe("first\n[1 non-text output block(s)]");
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
