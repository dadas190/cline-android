import { describe, expect, it } from "bun:test";
import {
	projectDisplayMessages,
	retagCompletionRows,
	turnFinalSay,
	turnFinalTextTs,
	type DisplayMessageLike,
	type HostClineMessage,
	type MessageMetricsLike,
} from "../src/agent/display-mapping";

const textBlock = (text: string) => ({ type: "text", text });
const entry = (
	role: string,
	content: unknown,
	extra: {
		id?: string;
		ts?: number;
		metrics?: MessageMetricsLike;
		displayOnly?: boolean;
		metadata?: Record<string, unknown>;
	} = {},
): DisplayMessageLike => ({
	message: {
		role,
		content,
		...(extra.id !== undefined ? { id: extra.id } : {}),
		...(Object.keys({
			...(extra.ts !== undefined ? { ts: extra.ts } : {}),
			...(extra.displayOnly !== undefined ? { displayOnly: extra.displayOnly } : {}),
			...(extra.metadata ?? {}),
		}).length > 0
			? {
					metadata: {
						...(extra.ts !== undefined ? { ts: extra.ts } : {}),
						...(extra.displayOnly !== undefined ? { displayOnly: extra.displayOnly } : {}),
						...(extra.metadata ?? {}),
					},
				}
			: {}),
		...(extra.metrics !== undefined ? { metrics: extra.metrics } : {}),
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

	it("renders a terminal error message as an error row, never as a text reply", () => {
		// The runtime appends a failed provider request as a display-only assistant message carrying
		// `metadata.displayRole === "error"` (`recordTerminalError`). It is the turn's failure notice, not
		// a reply: projecting it as `text` is what let the caller's completion-retag crown it as a
		// "Completed" answer — the "API error rendered as an assistant reply" bug.
		const { messages, erroredThisTurn } = projectDisplayMessages(
			[
				entry("user", "build a parser"),
				entry("assistant", "SocketException: Software caused connection abort", {
					id: "error_1",
					metadata: { displayOnly: true, displayRole: "error" },
				}),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "error"]);
		expect(messages[1]?.text).toBe("SocketException: Software caused connection abort");
		expect(erroredThisTurn).toBe(true);
	});

	it("reports erroredThisTurn false for a turn with no terminal error", () => {
		const { erroredThisTurn } = projectDisplayMessages(
			[entry("user", "build a parser"), entry("assistant", "done")],
			opts,
		);
		expect(erroredThisTurn).toBe(false);
	});

	it("does not let an earlier turn's error mark a later, healthy turn", () => {
		const { erroredThisTurn, messages } = projectDisplayMessages(
			[
				entry("user", "first"),
				entry("assistant", "it failed", {
					id: "error_1",
					metadata: { displayOnly: true, displayRole: "error" },
				}),
				entry("user", "second"),
				entry("assistant", "it worked"),
			],
			opts,
		);
		expect(erroredThisTurn).toBe(false);
		// The earlier error row is still there — it just does not govern the current turn.
		expect(messages.map((m) => m.say)).toEqual(["task", "error", "user_feedback", "text"]);
	});

	it("keeps the canned Retry/resumption prompt out of the transcript rows", () => {
		// A bare Retry continues the session with a canned prompt the host sends on the user's behalf
		// (`sendInput` -> `sendFollowUp(..., echoRow: false)`); the runtime persists it like any user
		// message, wrapped in its `<user_input>` envelope. Projecting it as a `user_feedback` row would
		// put a machine-authored bubble on screen for something the user never typed — the retry would
		// read as the conversation growing a duplicate message.
		const { messages, erroredThisTurn } = projectDisplayMessages(
			[
				entry("user", "<user_input mode=\"act\">build a parser</user_input>"),
				entry("assistant", "SocketException: connection abort", {
					id: "error_1",
					metadata: { displayOnly: true, displayRole: "error" },
				}),
				entry("user", "<user_input mode=\"act\">[TASK RESUMPTION] Please continue where you left off.</user_input>", {
					id: "retry_1",
				}),
				entry("assistant", "done — it worked this time"),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "error", "text"]);
		// The synthetic prompt starts a new turn, so the *previous* turn's error no longer governs:
		// without the reset, a successful retry would keep the failed turn's error current.
		expect(erroredThisTurn).toBe(false);
	});

	it("keeps the plan -> act auto-continuation boilerplate out of the transcript rows", () => {
		// Same rule as the Retry prompt: the mode switch's canned continuation is sent without an
		// echo, and its `<mode_notice>` rides along in the persisted text. `displayUserText` strips
		// the notice, leaving the canned text the shared matcher recognizes.
		const { messages } = projectDisplayMessages(
			[
				entry("user", "plan this"),
				entry(
					"user",
					"<mode_notice>The user switched from plan mode to act mode before sending this message.</mode_notice>\nThe user approved switching to act mode. Continue with the approved plan now.",
					{ id: "cont_1" },
				),
				entry("assistant", "proceeding"),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "text"]);
	});

	it("keeps runtime steering notes out of the transcript rows", () => {
		// The completion-tool reminder the runtime injects when the model keeps ending turns without
		// calling it — machinery talking to the model, not the person talking. The desktop never shows
		// one as a bubble (desktop-app's `isSystemSteeringMessage`, pinned by its "hides runtime
		// steering notes" test: `userRunSpan: 0` plus the `[SYSTEM]` prefix); the Android transcript
		// is replayed from the persisted history, so without the skip a nudge reaches the screen as a
		// gray `user_feedback` row — and a model that never completes produces one per cycle.
		const reminderText =
			"[SYSTEM] This run is not complete until you call one of these terminal completion tools: submit_and_exit. Continue working if requirements are not met. If the task is complete, call the appropriate terminal completion tool now.";
		const { messages } = projectDisplayMessages(
			[
				entry("user", "Create a file hello.txt containing the word hello"),
				entry("user", reminderText, { id: "nudge_1", metadata: { userRunSpan: 0 } }),
				entry("assistant", "word0 word1 word2"),
				entry("user", reminderText, { id: "nudge_2", metadata: { userRunSpan: 0 } }),
				entry("assistant", "word0 word1 word2"),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "text", "text"]);
		expect(messages.some((m) => (m.text ?? "").includes("[SYSTEM]"))).toBe(false);
	});

	it("shows a genuine user prompt that happens to start with [SYSTEM]", () => {
		// Only injected reminders (userRunSpan 0) are steering; a person's own prompt stays visible
		// and turn-counted (the desktop-app's second test in the same pair).
		const { messages } = projectDisplayMessages(
			[entry("user", "[SYSTEM] is a prefix I typed myself, explain it")],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task"]);
		expect(messages[0]?.text).toContain("[SYSTEM] is a prefix I typed myself");
	});

	it("shows a steering message the user typed mid-run", () => {
		// `consumePendingUserMessage` stamps span 0 on the user's own mid-run text too — the prefix
		// condition is what keeps it on screen.
		const { messages } = projectDisplayMessages(
			[
				entry("user", "build a parser"),
				entry("user", "actually use rust instead", { id: "steer_1", metadata: { userRunSpan: 0 } }),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "user_feedback"]);
	});

	it("keeps displayRole system recovery notes out of the transcript rows", () => {
		// The runtime's other system-inserted user message: the unexpected-end recovery note carries
		// `displayRole: "system"`, which the SDK documents as keeping content out of user-facing
		// transcripts — and `isSyntheticUserMessage` already skips it for the ordinals.
		const { messages } = projectDisplayMessages(
			[
				entry("user", "build a parser"),
				entry("user", "Previous turn ended unexpectedly. Continue from where you left off.", {
					id: "recover_1",
					metadata: { displayRole: "system", userRunSpan: 0 },
				}),
				entry("assistant", "continuing"),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "text"]);
	});

	it("still renders a canned prompt that carries the user's attachments", () => {
		// An attachment alongside canned text is the user's bubble (same rule as
		// `isSyntheticUserMessage`): the auto-continuation with an image echoes it, and the projection
		// must keep showing it.
		const { messages } = projectDisplayMessages(
			[
				entry("user", "look at this"),
				entry(
					"user",
					[
						{ type: "text", text: "The user approved switching to act mode. Continue with the approved plan now." },
						{ type: "image", mediaType: "image/png", data: "abc" },
					],
					{ id: "cont_2" },
				),
			],
			opts,
		);

		const feedback = messages.filter((m) => m.say === "user_feedback");
		expect(feedback).toHaveLength(1);
		expect(feedback[0]?.images).toEqual(["data:image/png;base64,abc"]);
	});

	it("keeps compaction working-context messages out of the transcript rows", () => {
		// The runtime persists the folded or summarized history as system-inserted messages —
		// `kind: "compaction"` (basic) / `"compaction_summary"` (agentic), both with
		// `displayRole: "system"` — and the divider row minted from the compaction notices is the
		// whole UI for it. The desktop never sees these messages (event-driven transcript); this
		// projection reads the persisted transcript, so without the skip the summary reached the
		// screen as an ordinary message — "compaction as a normal message in turn".
		const { messages } = projectDisplayMessages(
			[
				entry("user", "build a parser"),
				entry("user", "Context summary:\n\n<analysis> Chronological review: ...", {
					id: "sum1",
					metadata: { kind: "compaction_summary", displayRole: "system" },
				}),
				entry("assistant", "sure"),
				entry("user", "folded tail", {
					id: "fold1",
					metadata: { kind: "compaction", displayRole: "system", messagesRemoved: 4 },
				}),
				entry("user", "make it faster"),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "text", "user_feedback"]);
		expect(
			messages.some((m) => (m.text ?? "").includes("Context summary") || (m.text ?? "").includes("folded tail")),
		).toBe(false);
	});

	it("carries a user message's attachments on its row, rebuilt as the composer sent them", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", [
					textBlock("look at this"),
					{ type: "image", mediaType: "image/png", data: "QUJD" },
					{ type: "file", path: ".cline/uploads/notes.txt", content: "hello" },
				]),
			],
			opts,
		);

		// The data URL is rebuilt from `mediaType` + `data` byte-identical to what the page composed:
		// that equality is what confirms the page's optimistic copy of the send, and the row renders
		// the attachments underneath the text.
		expect(messages[0]?.say).toBe("task");
		expect(messages[0]?.images).toEqual(["data:image/png;base64,QUJD"]);
		expect(messages[0]?.files).toEqual([".cline/uploads/notes.txt"]);
	});

	it("puts a later user message's attachments on its feedback row", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", "first"),
				entry("user", [textBlock("and this too"), { type: "image", mimeType: "image/jpeg", data: "JA==" }]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "user_feedback"]);
		expect(messages[1]?.images).toEqual(["data:image/jpeg;base64,JA=="]);
		expect(messages[1]?.files).toBeUndefined();
	});

	it("keeps tool results' media out of user rows", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", [
					textBlock("here is what you found"),
					{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "x" }] },
					{ type: "image", mediaType: "image/png", data: "QUJD" },
				]),
			],
			opts,
		);

		// Tool results are role "user" in the canonical history but are not user input; media in them
		// belongs to the tool, never to the row that confirms a submission.
		expect(messages).toHaveLength(1);
		expect(messages[0]?.images).toBeUndefined();
		expect(messages[0]?.files).toBeUndefined();
	});

	it("renders the completion tool as a completion row and marks the turn finished", () => {
		const projected = projectDisplayMessages(
			[
				entry("user", "build a parser"),
				entry("assistant", [
					{ type: "tool_use", id: "c1", name: "submit_and_exit", input: { summary: "parser shipped" } },
				]),
			],
			opts,
		);

		// The completion tool's payload is the final message, not a "wants to execute" row; recording it is
		// what makes the footer offer Start New Task instead of a plain composer.
		expect(projected.messages.map((m) => m.say)).toEqual(["task", "completion_result"]);
		expect(projected.messages[1]?.text).toBe("parser shipped");
		expect(projected.completedThisTurn).toBe(true);
	});

	it("reads the legacy attempt_completion name and its `result` field, JSON-encoded or not", () => {
		const projected = projectDisplayMessages(
			[
				entry("user", "x"),
				entry("assistant", [
					{ type: "tool_use", id: "c1", name: "attempt_completion", input: '{"result":"done"}' },
				]),
			],
			opts,
		);

		expect(projected.messages[1]).toMatchObject({ say: "completion_result", text: "done" });
		expect(projected.completedThisTurn).toBe(true);
	});

	it("forgets a completion once the user sends another message", () => {
		const projected = projectDisplayMessages(
			[
				entry("user", "first"),
				entry("assistant", [{ type: "tool_use", id: "c1", name: "submit_and_exit", input: { summary: "one" } }]),
				entry("user", "and now refactor it"),
				entry("assistant", [textBlock("looking into it")]),
			],
			opts,
		);

		// A completion three turns ago says nothing about whether the current turn finished.
		expect(projected.completedThisTurn).toBe(false);
	});


	it("strips the runtime's <user_input> envelope from user rows", () => {
		// Every prompt is persisted wrapped (the durable record of the mode it was sent in), and a WebView renders
		// an unknown element's markup as text — so the task bubble used to show the tags.
		const { messages } = projectDisplayMessages([entry("user", '<user_input mode="act">test</user_input>')], opts);

		expect(messages[0]?.say).toBe("task");
		expect(messages[0]?.text).toBe("test");
	});

	it("hides a mode-switch notice but keeps what the user typed", () => {
		const wrapped =
			'<user_input mode="plan"><mode_notice>The user switched from act mode to plan mode before sending this message.</mode_notice>\nplan it</user_input>';
		const { messages } = projectDisplayMessages([entry("user", wrapped)], opts);

		expect(messages[0]?.text).toBe("plan it");
	});

	it("leaves assistant text alone — only user rows carry the envelope", () => {
		const quoted = 'Wrap prompts like <user_input mode="act">do the thing</user_input>.';
		const { messages } = projectDisplayMessages([entry("assistant", quoted)], opts);

		expect(messages[0]?.text).toBe(quoted);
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
	it("reads the thinking block shape the runtime actually persists", () => {
		// `{ type: "thinking", thinking }` is Anthropic's block name and what every session on device storage
		// carries. Reading only `text` dropped all of them, so the streamed row stayed the transcript's only
		// copy of the paragraph — permanently `partial`, which the webview renders expanded under a shimmering
		// "Thinking…" header with its toggle disabled: a thinking block that could never be collapsed.
		const { messages } = projectDisplayMessages(
			[entry("assistant", [{ type: "thinking", thinking: "let me think" }, textBlock("done")])],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["reasoning", "text"]);
		expect(messages[0]?.text).toBe("let me think");
	});

	it("reads the streaming reasoning shape as well", () => {
		const { messages } = projectDisplayMessages(
			[entry("assistant", [{ type: "reasoning", reasoning: "chunked thought" }])],
			opts,
		);

		expect(messages[0]?.say).toBe("reasoning");
		expect(messages[0]?.text).toBe("chunked thought");
	});

	it("never marks a projected thinking row partial", () => {
		// `partial` is what keeps the webview's row expanded and unclickable (`ChatRow.tsx`'s "reasoning" case),
		// so the transcript's authoritative copy must clear it for the streamed copy it replaces. Adjacent
		// thinking blocks join into the single paragraph that streamed, as `extractReasoningPart` joins them.
		const { messages } = projectDisplayMessages(
			[entry("assistant", [{ type: "thinking", thinking: "a" }, { type: "thinking", thinking: "b" }])],
			opts,
		);

		expect(messages).toHaveLength(1);
		expect(messages[0]?.text).toBe("ab");
		expect(messages[0]?.partial).toBeUndefined();
	});

	it("keeps thinking either side of a tool call as two rows, in document order", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [
					{ type: "thinking", thinking: "before" },
					{ type: "tool_use", id: "c1", name: "run_commands", input: { commands: ["ls"] } },
					{ type: "thinking", thinking: "after" },
					textBlock("all done"),
				]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["reasoning", "command", "reasoning", "text"]);
		expect(messages[0]?.text).toBe("before");
		expect(messages[2]?.text).toBe("after");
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

	it("marks a command row completed once its result is in the transcript", () => {
		// `ChatRow` labels a command row "Skipped" unless it is the last row, executing, or completed — so
		// every finished shell command read as if the user had skipped it. The call's result is completion.
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [{ type: "tool_use", id: "call-9", name: "run_commands", input: { commands: ["ls"] } }]),
				entry("user", [{ type: "tool_result", tool_use_id: "call-9", content: "a.ts\nb.ts" }]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["command", "command_output"]);
		expect(messages[0]?.commandCompleted).toBe(true);
	});

	it("does not mark a call whose result was an error as completed", () => {
		// That is how a rejection comes back, and "Completed" would claim the command ran when the user
		// declined it. The webview's fallback label — "Skipped" — is the accurate one. A command that ran
		// and exited non-zero keeps its "Completed", because `run_commands` reports that in the payload.
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [{ type: "tool_use", id: "call-9", name: "run_commands", input: { commands: ["false"] } }]),
				entry("user", [{ type: "tool_result", tool_use_id: "call-9", is_error: true, content: "exit 1" }]),
			],
			opts,
		);

		expect(messages[0]?.commandCompleted).toBeUndefined();
	});

	it("skips the error row for a call the user declined", () => {
		// The card already reads "Skipped" and the feedback bubble says why; the runtime echoes the denial
		// reason as the result, which would otherwise be a third copy of one sentence.
		const transcript = [
			entry("assistant", [{ type: "tool_use", id: "c1", name: "run_commands", input: { commands: ["ls"] } }]),
			entry("user", [
				{
					type: "tool_result",
					tool_use_id: "c1",
					name: "run_commands",
					is_error: true,
					content: '{"error":"The run_commands call was rejected and did NOT run."}',
				},
			]),
		];

		const declined = projectDisplayMessages(transcript, {
			...opts,
			toolRowLifecycle: { isPending: () => false, claim: () => undefined, wasDenied: (id) => id === "c1" },
		});
		expect(declined.messages.map((m) => m.say)).toEqual(["command"]);

		const failed = projectDisplayMessages(transcript, opts);
		expect(failed.messages.map((m) => m.say)).toEqual(["command", "error"]);
		// The envelope becomes a sentence, not a wall of braces.
		expect(failed.messages[1]?.text).toContain("The run_commands call was rejected and did NOT run.");
		expect(failed.messages[1]?.text).not.toContain('{"error"');
	});

	it("keeps JSON that a command legitimately printed", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", [
					{
						type: "tool_result",
						tool_use_id: "c1",
						name: "run_commands",
						content: [{ query: "cat package.json", result: '{"error": "not a real envelope"}', success: true }],
					},
				]),
			],
			opts,
		);

		expect(messages[0]?.text).toContain('{"error": "not a real envelope"}');
	});

	it("leaves a command row unmarked while its result is still outstanding", () => {
		const { messages } = projectDisplayMessages(
			[entry("assistant", [{ type: "tool_use", id: "call-9", name: "run_commands", input: { commands: ["ls"] } }])],
			opts,
		);

		expect(messages[0]?.commandCompleted).toBeUndefined();
	});

	it("reads the { query, result, success } shape run_commands actually returns", () => {
		// Straight off a device session file: the runtime persists whatever the tool returned, and reading
		// only `{ type: "text" }` blocks turned every shell run into an empty output row — stdout survived
		// nowhere but the model's prose.
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [{ type: "tool_use", id: "c1", name: "run_commands", input: { commands: ["echo hi"] } }]),
				entry("user", [
					{ type: "tool_result", tool_use_id: "c1", name: "run_commands", content: [{ query: "echo hi", result: "hi", success: true }] },
				]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["command", "command_output"]);
		expect(messages[1]?.text).toBe("hi");
	});

	it("names each output with its command when one call ran several", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", [
					{
						type: "tool_result",
						tool_use_id: "c1",
						name: "run_commands",
						content: [
							{ query: "pwd", result: "/repo", success: true },
							{ query: "ls", result: "a.ts\nb.ts", success: true },
						],
					},
				]),
			],
			opts,
		);

		expect(messages[0]?.text).toBe("$ pwd\n/repo\n$ ls\na.ts\nb.ts");
	});

	it("says when a command reported failure, since is_error stays unset", () => {
		// `run_commands` carries the outcome inside the payload; without this a non-zero exit reads as a
		// clean run.
		const { messages } = projectDisplayMessages(
			[
				entry("user", [
					{
						type: "tool_result",
						tool_use_id: "c1",
						name: "run_commands",
						content: [{ query: "exit 3", result: "", success: false }],
					},
				]),
			],
			opts,
		);

		expect(messages[0]?.text).toContain("[command reported failure]");
	});

	it("lets an open approval card stand in for its tool row", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [
					{ type: "tool_use", id: "c1", name: "run_commands", input: { commands: ["ls"] } },
					{ type: "tool_use", id: "c2", name: "read_file", input: { path: "/a.ts" } },
				]),
			],
			{ ...opts, toolRowLifecycle: { isPending: (id) => id === "c1", claim: () => undefined } },
		);

		// The card on screen IS the row for `c1`; emitting it again would show the same command twice.
		expect(messages.map((m) => m.say)).toEqual(["tool"]);
	});

	it("takes over an answered card's id instead of leaving it under the real row", () => {
		const claims: string[] = [];
		const lifecycle = {
			isPending: () => false,
			claim: (id: string) => {
				claims.push(id);
				return 777;
			},
		};
		const identity = new Map<string, number>();
		const transcript = [
			entry("assistant", [{ type: "tool_use", id: "c1", name: "run_commands", input: { commands: ["ls"] } }]),
		];

		const first = projectDisplayMessages(transcript, { ...opts, identity, toolRowLifecycle: lifecycle });
		expect(first.messages[0]?.ts).toBe(777);

		// Identity holds across refreshes, and the card is only taken once.
		const second = projectDisplayMessages(transcript, { ...opts, baseTs: 9000, identity, toolRowLifecycle: lifecycle });
		expect(second.messages[0]?.ts).toBe(777);
		expect(claims).toEqual(["c1"]);
	});

	it("hides a machine-authored context message instead of showing the envelope", () => {
		// Hooks ride in as their own user message (`<hook_context>` from `@cline/core`), and a WebView
		// renders unknown markup as text — so the phone showed a wall of XML attributed to the user.
		const hook = '<hook_context source="ToolSuccess" tool_name="ask__question" tool_call_id="abc">\nThe user has answered the question. Continue working on their task using that answer.\n</hook_context>';
		const { messages } = projectDisplayMessages([entry("user", "do a thing"), entry("assistant", "ok"), entry("user", hook)], opts);

		expect(messages.map((m) => m.say)).toEqual(["task", "text"]);
		expect(messages.some((m) => (m.text ?? "").includes("hook_context"))).toBe(false);
	});

	it("keeps what the user typed when a hook context travels with it", () => {
		const mixed = `<hook_context source="ToolSuccess">ignored</hook_context>\n${'<user_input mode="act">and here is my actual reply</user_input>'}`;
		const { messages } = projectDisplayMessages(
			[entry("user", "first"), entry("user", mixed)],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "user_feedback"]);
		expect(messages[1]?.text).toBe("and here is my actual reply");
	});

	it("gives the question tool no row of its own", () => {
		// The host prompts for these itself — a question card, then the answer bubble that replaces it — so
		// a generic tool row would be a third copy of one exchange.
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [
					textBlock("let me ask"),
					{ type: "tool_use", id: "q1", name: "ask_question", input: { question: "which one?" } },
				]),
				entry("user", [{ type: "tool_result", tool_use_id: "q1", name: "ask_question", content: "the second one" }]),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["text"]);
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

/**
 * The webview keys rows by `ts` and merges within an epoch, so a row must keep one `ts` for its whole
 * life. Every refresh re-reads the transcript with `baseTs: Date.now()`, which is why the caller passes
 * an identity map — without it each read mints fresh ids and the same message appears twice (or a newer
 * row lands in an older row's slot, e.g. a shell command showing up as the task header).
 */
describe("row identity across refreshes", () => {
	const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });

	it("keeps a row's ts when the same transcript is re-projected at a later clock time", () => {
		const identity = new Map<string, number>();
		const turn = [
			entry("user", "run ls", { id: "u1" }),
			entry("assistant", [toolUse("t1", "run_commands", { commands: ["ls"] })], { id: "a1" }),
		];

		const first = projectDisplayMessages(turn, { ...opts, baseTs: 1_000, identity });
		const second = projectDisplayMessages(turn, { ...opts, baseTs: 900_000, identity });

		expect(second.messages.map((m) => m.ts)).toEqual(first.messages.map((m) => m.ts));
	});

	it("grows a transcript without renumbering the rows already on screen", () => {
		const identity = new Map<string, number>();
		const first = projectDisplayMessages([entry("user", "run ls", { id: "u1" })], { ...opts, baseTs: 1_000, identity });
		const promptTs = first.messages[0]?.ts;

		const second = projectDisplayMessages(
			[
				entry("user", "run ls", { id: "u1" }),
				entry("assistant", [toolUse("t1", "run_commands", { commands: ["ls"] })], { id: "a1" }),
			],
			{ ...opts, baseTs: 900_000, identity },
		);

		expect(second.messages[0]?.ts).toBe(promptTs);
		expect(second.messages[0]?.say).toBe("task");
		// The new row still sorts after everything the user can already see.
		expect(second.messages[1]!.ts).toBeGreaterThan(second.messages[0]!.ts);
	});

	it("identifies a tool call by its provider id so it survives re-projection", () => {
		const identity = new Map<string, number>();
		const call = entry("assistant", [toolUse("t1", "run_commands", { commands: ["ls"] })], { id: "a1" });

		const first = projectDisplayMessages([call], { ...opts, baseTs: 1_000, identity });
		const second = projectDisplayMessages([call], { ...opts, baseTs: 900_000, identity });

		expect(second.messages[0]?.ts).toBe(first.messages[0]?.ts);
	});

	it("proves why the map is needed: without it every read renumbers the transcript", () => {
		const first = projectDisplayMessages([entry("user", "run ls", { id: "u1" })], { ...opts, baseTs: 1_000 });
		const second = projectDisplayMessages([entry("user", "run ls", { id: "u1" })], { ...opts, baseTs: 900_000 });

		expect(second.messages[0]?.ts).not.toBe(first.messages[0]?.ts);
	});
});


/**
 * A paragraph that was streamed live already sits on screen under its own `ts`. When the transcript later
 * describes it, the projection has to take that id over — the webview merges by `ts` and never truncates,
 * so a second id means the same text twice.
 */
describe("adopting the id of a streamed row", () => {
	it("uses the provisional ts instead of minting one", () => {
		const projected = projectDisplayMessages(
			[entry("user", "make it", { id: "u1" }), entry("assistant", "I'll create that file now.", { id: "a1" })],
			{
				baseTs: 9_000,
				epoch: 3,
				startSeq: 0,
				identity: new Map<string, number>(),
				adoptTs: (say, text) => (say === "text" && text.startsWith("I'll create") ? 5_000 : undefined),
			},
		);

		expect(projected.messages.find((m) => m.say === "task")?.ts).not.toBe(5_000);
		expect(projected.messages.find((m) => m.say === "text")?.ts).toBe(5_000);
	});

	it("keeps the adopted ts on later refreshes, when the stream is long gone", () => {
		const identity = new Map<string, number>();
		const transcript = [entry("user", "make it", { id: "u1" }), entry("assistant", "I'll create that file now.", { id: "a1" })];

		const first = projectDisplayMessages(transcript, {
			baseTs: 9_000,
			epoch: 3,
			startSeq: 0,
			identity,
			adoptTs: (say) => (say === "text" ? 5_000 : undefined),
		});
		const later = projectDisplayMessages(transcript, {
			baseTs: 12_000,
			epoch: 3,
			startSeq: first.nextSeq,
			identity,
			adoptTs: () => undefined,
		});

		expect(later.messages.map((m) => m.ts)).toEqual(first.messages.map((m) => m.ts));
	});

	it("only adopts a row of the same kind", () => {
		const projected = projectDisplayMessages([entry("assistant", [{ type: "reasoning", text: "thinking hard" }], { id: "a1" })], {
			baseTs: 9_000,
			epoch: 3,
			startSeq: 0,
			identity: new Map<string, number>(),
			// Only a streamed *text* row is on screen; the reasoning row must mint its own id.
			adoptTs: (say) => (say === "text" ? 7_000 : undefined),
		});

		expect(projected.messages[0]?.say).toBe("reasoning");
		expect(projected.messages[0]?.ts).not.toBe(7_000);
	});
});

});

/**
 * A turn that ends on plain text has no completion-tool call, so the host retags its last text row into the
 * completion row — what desktop's `done` handler does, and the only way an ordinary reply gets the "Completed"
 * box. The two helpers below are the whole rule; the adapter decides when to apply them.
 */
describe("the inferred final message", () => {
	const row = (over: Partial<HostClineMessage> & { ts: number }): HostClineMessage => ({ type: "say", ...over });

	it("takes the last finalized text row", () => {
		const rows = [row({ ts: 1, say: "task", text: "do it" }), row({ ts: 2, say: "text", text: "All done." })];
		expect(turnFinalTextTs(rows)).toBe(2);
	});

	it("refuses a row that is not the answer", () => {
		// Still streaming: the model has not finished, so nothing has ended.
		expect(turnFinalTextTs([row({ ts: 1, say: "text", text: "Half a tho", partial: true })])).toBeUndefined();
		// A tool row last: the turn stopped on work, not on an answer.
		expect(
			turnFinalTextTs([
				row({ ts: 1, say: "text", text: "Let me check." }),
				row({ ts: 2, say: "command", text: "ls" }),
			]),
		).toBeUndefined();
		// An empty paragraph is not a final message either.
		expect(turnFinalTextTs([row({ ts: 1, say: "text", text: "   " })])).toBeUndefined();
		// A thinking block last: reasoning was never the reply.
		expect(turnFinalTextTs([row({ ts: 1, say: "reasoning", text: "hmm" })])).toBeUndefined();
		expect(turnFinalTextTs([])).toBeUndefined();
	});

	it("rewrites only the mapped row, in the spelling the mode asks for", () => {
		const rows = [row({ ts: 1, say: "task", text: "do it" }), row({ ts: 2, say: "text", text: "All done." })];

		expect(retagCompletionRows(rows, new Map([[2, turnFinalSay("act")]])).map((r) => r.say)).toEqual([
			"task",
			"completion_result",
		]);
		expect(retagCompletionRows(rows, new Map([[2, turnFinalSay("plan")]]))[1]?.say).toBe("plan_completion_result");
		// Nothing mapped, nothing changed — and the rows themselves are not mutated, since the caller's
		// projection is reused by the next snapshot.
		expect(retagCompletionRows(rows, new Map()).map((r) => r.say)).toEqual(["task", "text"]);
		expect(rows[1]?.say).toBe("text");
	});
});

/**
 * The context meter reads token usage from an `api_req_started` row: `getLastApiReqTotalTokens` in
 * `apps/vscode/src/shared/getApiMetrics.ts` sums the row's buckets, and the host never emitted one — so on
 * device the meter sat at zero for the whole conversation. The runtime persists a model call's usage on the
 * assistant message that produced it; these rows are where that becomes screen.
 */
describe("the usage row behind the context meter", () => {
	const usageOf = (rows: readonly HostClineMessage[]): Record<string, unknown> =>
		JSON.parse(rows.find((m) => m.say === "api_req_started")?.text ?? "{}");

	it("projects an assistant message's stamped metrics into an api_req_started row", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", "build it", { id: "u1" }),
				entry("assistant", "here you go", { id: "a1", metrics: { inputTokens: 1200, outputTokens: 340 } }),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["task", "text", "api_req_started"]);
		expect(usageOf(messages)).toEqual({ tokensIn: 1200, tokensOut: 340 });
	});

	it("reports cache buckets disjoint from tokensIn, the way the webview's metrics expect", () => {
		// The runtime reports inputTokens as the full request size with cache reads/writes included;
		// desktop's normalizeUsageEvent subtracts them, and the meter's sum depends on the same spelling.
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", "ok", {
					id: "a1",
					metrics: { inputTokens: 5000, outputTokens: 100, cacheReadTokens: 4000, cacheWriteTokens: 800, cost: 0.0123 },
				}),
			],
			opts,
		);

		expect(usageOf(messages)).toEqual({ tokensIn: 200, tokensOut: 100, cacheWrites: 800, cacheReads: 4000, cost: 0.0123 });
	});

	it("emits the row after the message's content, so a plain-text turn still ends on its answer", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("assistant", [{ type: "reasoning", text: "hmm" }, textBlock("done")], {
					id: "a1",
					metrics: { inputTokens: 10, outputTokens: 5 },
				}),
			],
			opts,
		);

		expect(messages.map((m) => m.say)).toEqual(["reasoning", "text", "api_req_started"]);
		// The completion-row promotion reads the tail; the usage row must not hide the answer beneath it.
		expect(turnFinalTextTs(messages)).toBe(messages[1]?.ts);
	});

	it("emits nothing when the message carries no usage", () => {
		const plain = projectDisplayMessages([entry("assistant", "hi", { id: "a1" })], opts);
		const zeroed = projectDisplayMessages(
			[
				entry("assistant", "hi", {
					id: "a2",
					metrics: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 },
				}),
			],
			opts,
		);

		expect(plain.messages.every((m) => m.say !== "api_req_started")).toBe(true);
		expect(zeroed.messages.every((m) => m.say !== "api_req_started")).toBe(true);
	});

	it("keeps bookkeeping and user messages out of the meter", () => {
		const { messages } = projectDisplayMessages(
			[
				entry("user", "feedback", { id: "u1", metrics: { inputTokens: 99, outputTokens: 9 } }),
				entry("assistant", "notice", { id: "a1", displayOnly: true, metrics: { inputTokens: 99, outputTokens: 9 } }),
			],
			opts,
		);

		expect(messages.every((m) => m.say !== "api_req_started")).toBe(true);
	});

	it("adds the row late without renumbering the rows already projected", () => {
		// The turn-end metrics fallback is the runtime's only late write to `metrics`; a re-projection
		// must keep every content row's identity and append the usage row, never twin them.
		const identity = new Map<string, number>();
		const answer = entry("assistant", [textBlock("the answer")], { id: "a1" });

		const first = projectDisplayMessages([answer], { ...opts, baseTs: 1_000, identity });
		const later = projectDisplayMessages(
			[{ ...answer, message: { ...answer.message, metrics: { inputTokens: 30, outputTokens: 12 } } }],
			{ ...opts, baseTs: 900_000, identity },
		);

		expect(later.messages[0]?.ts).toBe(first.messages[0]?.ts);
		expect(later.messages.map((m) => m.say)).toEqual(["text", "api_req_started"]);
	});
});

