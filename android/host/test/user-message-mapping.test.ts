/**
 * Unit tests for the visible-user-message -> canonical-history ordinal mapping — the piece that
 * decides which message `editMessageAndRegenerate` truncates at. A wrong mapping deletes the wrong
 * message (or nothing at all), so the synthetic-prompt cases are the heart of this file: each one
 * mirrors a prompt the runtime injects between the messages the user actually sees.
 */

import { describe, expect, it } from "bun:test";
import { ACT_MODE_CONTINUATION_PROMPT } from "../src/agent/canned-prompts";
import {
	extractUserText,
	findUserMessageIndexByOrdinal,
	isSyntheticUserMessage,
	type CanonicalMessageLike,
} from "../src/agent/user-message-mapping";

const user = (content: unknown, metadata?: Record<string, unknown>): CanonicalMessageLike => ({
	role: "user",
	content,
	...(metadata ? { metadata } : {}),
});
const assistant = (content: string): CanonicalMessageLike => ({ role: "assistant", content });

describe("findUserMessageIndexByOrdinal", () => {
	it("counts the visible user messages in order", () => {
		const messages = [user("first"), assistant("an answer"), user("second"), assistant("another answer")];

		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(0);
		expect(findUserMessageIndexByOrdinal(messages, 2)).toBe(2);
	});

	it("returns -1 when the history does not hold that many", () => {
		expect(findUserMessageIndexByOrdinal([user("only")], 2)).toBe(-1);
		expect(findUserMessageIndexByOrdinal([], 1)).toBe(-1);
		expect(findUserMessageIndexByOrdinal([assistant("no users here")], 1)).toBe(-1);
	});

	it("skips the task-resumption prompt, even wrapped in the runtime's envelope", () => {
		const messages = [
			user("<user_input mode=\"plan\">[TASK RESUMPTION]\nThe task was resumed mid-turn.</user_input>"),
			user("the real first message"),
			assistant("an answer"),
		];

		// The resumption prompt has no bubble on screen, so the first visible user message is the
		// second canonical one. Counting it would map every later edit one slot too early.
		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(1);
	});

	it("skips the plan -> act auto-continuation boilerplate", () => {
		expect(isSyntheticUserMessage(user(ACT_MODE_CONTINUATION_PROMPT))).toBe(true);

		const messages = [user(ACT_MODE_CONTINUATION_PROMPT), user("the real message")];
		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(1);
	});

	it("skips hook-context injections", () => {
		const messages = [
			user("<hook_context source=\"ToolSuccess\" tool_name=\"read_file\">the file contents</hook_context>"),
			user("the real message"),
		];

		expect(isSyntheticUserMessage(messages[0]!)).toBe(true);
		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(1);
	});

	it("skips messages the runtime stamps as model-facing", () => {
		expect(isSyntheticUserMessage(user("a compaction summary", { displayRole: "system" }))).toBe(true);
		expect(isSyntheticUserMessage(user("status noise", { displayRole: "STATUS" }))).toBe(true);
		expect(isSyntheticUserMessage(user("ordinary", { displayRole: "user" }))).toBe(false);

		const messages = [user("compacted context", { displayRole: "system" }), user("the real message")];
		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(1);
	});

	it("skips runtime steering notes — completion-tool reminders and their peers", () => {
		const reminder = user(
			"[SYSTEM] This run is not complete until you call one of these terminal completion tools: submit_and_exit. Continue working if requirements are not met. If the task is complete, call the appropriate terminal completion tool now.",
			{ userRunSpan: 0 },
		);
		expect(isSyntheticUserMessage(reminder)).toBe(true);

		// Both conditions matter (the desktop-app's `isSystemSteeringMessage` rule): a person's own
		// prompt that happens to start with "[SYSTEM]" is turn-counted and stays visible, and so does
		// a steering message the user typed mid-run (`consumePendingUserMessage` stamps span 0 too,
		// but the text is theirs and carries no prefix).
		expect(isSyntheticUserMessage(user("[SYSTEM] is a prefix I typed myself, explain it"))).toBe(false);
		expect(isSyntheticUserMessage(user("[SYSTEM] is a prefix I typed myself", { userRunSpan: 1 }))).toBe(false);
		expect(isSyntheticUserMessage(user("actually use rust instead", { userRunSpan: 0 }))).toBe(false);

		// No bubble on screen, so the first visible user message is the second canonical one — the
		// same convention the projection applies, keeping the editor's ordinals in step.
		const messages = [reminder, user("the real message")];
		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(1);
	});

	it("skips tool results, even ones carrying attachments", () => {
		const toolResult = user([{ type: "tool_result", tool_use_id: "t1", content: "command output" }]);

		expect(isSyntheticUserMessage(toolResult)).toBe(false); // no user content at all
		const messages = [toolResult, user("the real message")];
		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(1);
	});

	it("counts an attachment-only message — it has a visible bubble", () => {
		const withImage = user([
			{ type: "text", text: "" },
			{ type: "image", source: { type: "base64", data: "..." } },
		]);

		// The desktop's rule: synthetic text next to an attachment means the user spoke too.
		expect(isSyntheticUserMessage(withImage)).toBe(false);
		expect(findUserMessageIndexByOrdinal([withImage], 1)).toBe(0);

		const mixed = user([
			{ type: "text", text: ACT_MODE_CONTINUATION_PROMPT },
			{ type: "file", name: "notes.txt", content: "hello" },
		]);
		expect(isSyntheticUserMessage(mixed)).toBe(false);
	});

	it("maps ordinals through a transcript full of injections", () => {
		const messages = [
			user("first"),
			user("<hook_context source=\"SessionStart\">workspace notes</hook_context>"),
			assistant("answer one"),
			user("<user_input mode=\"act\">second</user_input>"),
			user("[TASK RESUMPTION]\nresumed"),
			assistant("answer two"),
			user("third"),
		];

		expect(findUserMessageIndexByOrdinal(messages, 1)).toBe(0);
		expect(findUserMessageIndexByOrdinal(messages, 2)).toBe(3);
		expect(findUserMessageIndexByOrdinal(messages, 3)).toBe(6);
		expect(findUserMessageIndexByOrdinal(messages, 4)).toBe(-1);
	});
});

describe("extractUserText", () => {
	it("reads string content, text blocks, and file contents", () => {
		expect(extractUserText(user("plain"))).toBe("plain");
		expect(
			extractUserText(
				user([
					{ type: "text", text: "look at" },
					{ type: "file", name: "a.ts", content: "the file" },
				]),
			),
		).toBe("look at\nthe file");
	});

	it("returns an empty string for anything else", () => {
		expect(extractUserText({ role: "user" })).toBe("");
		expect(extractUserText(user([{ type: "tool_result", tool_use_id: "t1", content: "output" }]))).toBe("");
		expect(extractUserText(user([null, 42]))).toBe("");
	});
});