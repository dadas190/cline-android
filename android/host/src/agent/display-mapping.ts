/**
 * SDK session transcript -> host `clineMessages`.
 *
 * `ClineCore.readDisplayMessages()` returns `SessionDisplayMessage[]`: a wrapper around
 * `MessageWithMetadata` whose content is text / reasoning / tool blocks. The webview wants
 * `ClineMessage`s instead, and merges them by `ts` (identity) with `seq` as the freshness
 * counter and `epoch` as the fence — so this mapping must produce unique, monotonically
 * increasing `ts` values or rows overwrite each other.
 *
 * Types here are structural on purpose: the real ones come from `@cline/core`, which this
 * package does not depend on yet. Keeping the mapping free of the SDK means it is typechecked
 * and unit tested today, and `cline-core-adapter.ts` only has to pass values through.
 *
 * This projection is the only consumer of `readDisplayMessages()` in the repo (core's own tests
 * aside), so the row choices below are deliberate rather than copied: text/reasoning/tool rows,
 * command output rows, error rows for failed calls, and the `api_req_started` usage row that feeds
 * the webview's context meter. Successful results for non-command tools render nothing — see
 * `unrenderedToolResults`.
 */

import { isCannedSyntheticPromptText, isSteeringNoteText } from "./canned-prompts";
import { asRecord, buildToolRow, isCommandTool, isUserInteractionTool, stringField } from "./tool-row";

/**
 * The tool that closes a run with a final message, plus the legacy `attempt_completion` name older
 * transcripts still carry (the same pair the desktop host matches in `isCompletionTool`).
 */
const COMPLETION_TOOL_NAMES = new Set(["submit_and_exit", "attempt_completion"]);

export function isCompletionToolName(toolName: string | undefined): boolean {
	return toolName !== undefined && COMPLETION_TOOL_NAMES.has(toolName);
}

/**
 * The final message itself: `submit_and_exit` puts it in `summary`, `attempt_completion` in `result`.
 * Either way it is what the green completion box shows.
 */
function completionResultText(input: unknown): string {
	const parsed = asRecord(input);
	return stringField(parsed, "summary") ?? stringField(parsed, "result") ?? "";
}

/**
 * The `say` a turn that ended on plain text is retagged to, per chat mode.
 *
 * Desktop picks between the same two (`message-translator.ts`, its `done` handler): act gets the green
 * completion box, plan gets the yellow plan-answer box.
 */
export function turnFinalSay(mode: "plan" | "act"): string {
	return mode === "plan" ? "plan_completion_result" : "completion_result";
}

/**
 * The row a finished turn ended with, when it ended on plain text instead of the completion tool.
 *
 * The SDK agent answers with a text block and stops; there is no `submit_and_exit` call whose payload could
 * become the final message, so nothing on the transcript says "this was the answer". Desktop papers over that
 * in its `done` handler by retagging the turn's last text row *in place* — same `ts`, so the message store and
 * the webview reducer upsert it — into a completion row. Without the same move here, an ordinary reply on the
 * phone ends with no final-message visual at all while the identical reply in VS Code shows the green box.
 *
 * Only a finalized, non-empty text row that is genuinely last qualifies: a turn that stopped on a tool row, an
 * error, or mid-stream leaves the tail as it is. The usage row a model call's metrics project to
 * (`api_req_started`) lands after the answer it measured, so it is skipped — desktop's `done` handler makes
 * the same inference past the usage row that arrives between content_end and done.
 */
export function turnFinalTextTs(rows: readonly HostClineMessage[]): number | undefined {
	let index = rows.length - 1;
	while (index >= 0 && rows[index]?.type === "say" && rows[index]?.say === "api_req_started") {
		index -= 1;
	}
	const tail = index >= 0 ? rows[index] : undefined;
	if (!tail || tail.type !== "say" || tail.say !== "text" || tail.partial === true || !tail.text?.trim()) {
		return undefined;
	}
	return tail.ts;
}

/**
 * Rewrite the rows a turn ended on into their completion row, keeping every other row untouched.
 *
 * The runtime transcript still calls these rows `text`, so every projection would undo the retag — including
 * one for a turn that ended several messages ago, whose box would then vanish mid-conversation. That is why the
 * caller keeps the mapping for the life of the conversation rather than applying it only at the turn boundary.
 */
export function retagCompletionRows(
	rows: readonly HostClineMessage[],
	retags: ReadonlyMap<number, string>,
): HostClineMessage[] {
	if (retags.size === 0) {
		return [...rows];
	}
	return rows.map((row) => {
		const say = retags.get(row.ts);
		return say !== undefined && row.say === "text" ? { ...row, say } : row;
	});
}


/**
 * Delete `<tag>…</tag>` elements including their content.
 *
 * indexOf-based rather than a lazy dot-all regex: that pattern re-scans to the end of the string
 * from every unmatched opening tag, which is polynomial on adversarial transcript content.
 */
function removeTagElements(input: string, tag: string): string {
	const open = `<${tag}`;
	const close = `</${tag}>`;
	let result = input;
	let start = findOpenTag(result, open);
	while (start !== -1) {
		const end = result.indexOf(close, start + open.length);
		if (end === -1) {
			break;
		}
		result = result.slice(0, start) + result.slice(end + close.length);
		start = findOpenTag(result, open, start);
	}
	return result;
}

/**
 * The next opening tag, with or without attributes.
 *
 * `<mode_notice>` never carries any, but `<hook_context source="ToolSuccess" tool_name="…">` always does,
 * and matching the bare form left every real one on screen. Requires the character after the name to be a
 * delimiter so `<hook_contextual>` is not mistaken for it.
 */
function findOpenTag(text: string, open: string, from = 0): number {
	let at = text.indexOf(open, from);
	while (at !== -1) {
		const next = text[at + open.length];
		if (next === undefined || next === ">" || next === "/" || /\s/.test(next)) {
			return at;
		}
		at = text.indexOf(open, at + 1);
	}
	return -1;
}

/**
 * Strip the runtime's own markup out of persisted user text before showing it.
 *
 * `@cline/core` stamps every outbound prompt in a `<user_input mode="…">` envelope, prepends
 * `<mode_notice>` elements after a plan/act switch, and injects `<hook_context>` payloads as their own user
 * messages when a hook has something to tell the model (see `sdk/packages/shared/src/agent.ts`). Those stay
 * on disk and in the model's context — they are the durable record of which mode each turn was sent in and
 * what the runtime told the model alongside it — so each display surface formats them away for its own user
 * (`formatDisplayUserInput` does this for the CLI and the desktop panel).
 * This is that boundary for the phone: a WebView has no rule that hides an unknown element, so the
 * task bubble used to render the envelope verbatim.
 *
 * A message that is nothing but machine-authored context yields nothing at all — it is not the user speaking,
 * and on screen it read as a wall of XML attributed to them.
 *
 * Deliberately reimplemented instead of imported from `@cline/shared`: the SDK packages are external
 * in this bundle (`esbuild.mjs`), so requiring shared at runtime would fail on device while passing
 * every unit test here. Keep in step with `normalizeUserInput` + `stripModeNotices`.
 */
export function displayUserText(input: string): string {
	if (!input.trim()) {
		return "";
	}
	const withoutNotices = removeTagElements(removeTagElements(input, "hook_context"), "mode_notice");
	const unwrapped = withoutNotices.replace(/<\/?(?:user_input|user_command)\b[^>]*>/g, "");
	return unwrapped.trim();
}

export interface HostClineMessage {
	ts: number;
	type: "say" | "ask";
	say?: string;
	ask?: string;
	text?: string;
	/**
	 * Attachments a user-authored row (`task` / `user_feedback`) renders with, in the spelling the
	 * composer sent them: data URLs for images, paths for files.
	 *
	 * They must ride on the row: the webview clears its optimistic copy of a submission only against
	 * a row whose text, images and files all match (`sameOptimisticMessage` in `pendingResponse.ts`),
	 * and a row without them leaves that copy on screen as a second copy of the prompt.
	 */
	images?: string[];
	files?: string[];
	partial?: boolean;
	seq?: number;
	epoch?: number;
	/**
	 * For `say: "command"` rows: the call's result is in the transcript.
	 *
	 * `ChatRow` labels a command row "Skipped" unless it is executing, pending (the last row), or completed,
	 * and completion only ever arrives through this flag — without it every finished shell command reads as
	 * if the user had skipped it.
	 */
	commandCompleted?: boolean;
}

/**
 * The token usage the runtime stamps on the assistant message a model call produced (`usageDelta` in
 * `sdk/packages/agents/src/agent-runtime.ts`), in the persisted `MessageWithMetadata.metrics` spelling.
 */
export interface MessageMetricsLike {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	cost?: number;
}

/** Structural subset of `SessionDisplayMessage`. */
export interface DisplayMessageLike {
	origin?: "history" | "model_tool_activity";
	message: {
		role?: unknown;
		content?: unknown;
		id?: string;
		metadata?: Record<string, unknown>;
		metrics?: MessageMetricsLike;
	};
}

export interface ProjectOptions {
	/** Used when a session message carries no timestamp; rows get `baseTs + n`. */
	baseTs: number;
	epoch: number;
	/** First `seq` to assign; the caller owns the counter across snapshots. */
	startSeq: number;
	/**
	 * Row identity across snapshots: logical row key -> the `ts` first assigned to it.
	 *
	 * Required in practice. Every refresh re-reads and re-projects the transcript, and `baseTs` is the
	 * wall clock at refresh time — so without a shared map the same paragraph gets a new `ts` on every
	 * read. The webview keys rows by `ts` and merges (never truncates) within an epoch, so a re-minted
	 * identity shows up as the same message twice, or worse as a newer row landing in an older row's
	 * slot — a task header displaying a shell command instead of the prompt. Callers own the map and
	 * reset it when the conversation does (`startTask`/`stopTask`).
	 */
	identity?: Map<string, number>;
	/**
	 * Take over the id of a row that is already on screen because it was streamed live.
	 *
	 * A streaming paragraph gets a `ts` from the wall clock, and the webview merges by `ts` and never
	 * truncates — so when the transcript later describes that same paragraph, minting a second id leaves
	 * the streamed copy behind as a duplicate. Called with each row's kind and text before an id is minted;
	 * returning a `ts` means "this row is already out there under this id".
	 */
	adoptTs?: (say: string | undefined, text: string) => number | undefined;
	/**
	 * Reconcile a tool row with an approval prompt the host put on screen for the same call.
	 *
	 * A card is a host row, and the webview appends unseen `ts` values without ever truncating within an
	 * epoch: dropping the card after the user answers leaves a dead prompt on screen forever, while the
	 * transcript's own row for that call appears beside it. So while the card is open the projection emits
	 * nothing (the card *is* the row), and once it has been answered the projected row takes the card's id
	 * and replaces it in place.
	 */
	toolRowLifecycle?: {
		/** A card for this call is on screen awaiting the user. */
		isPending(toolCallId: string): boolean;
		/** The card was answered; its id is this row's now. Called once per call. */
		claim(toolCallId: string): number | undefined;
		/** The user declined this call, so its error result needs no row of its own. */
		wasDenied?(toolCallId: string): boolean;
	};
	/**
	 * Workspace root used to shorten the paths a tool row shows. Omit it and rows carry whatever the model wrote —
	 * on Termux that is an absolute path whose first 45 characters are the same prefix every row repeats.
	 */
	cwd?: string;
}

export interface ProjectedTranscript {
	messages: HostClineMessage[];
	/**
	 * Successful results for non-command tools produce no row: the tool row already says what
	 * happened, and pasting whole files into chat would bloat every snapshot. Counted rather
	 * than silent so a transcript of mostly reads is visible in logs.
	 */
	unrenderedToolResults: number;
	/**
	 * Whether the conversation's last turn ended with the completion tool — i.e. whether the agent
	 * actually finished, as opposed to simply stopping mid-conversation. "Start New Task" belongs to
	 * the first case only; the desktop host applies the same test (`wasAttemptCompletionSeen()` in
	 * `apps/vscode/src/sdk/message-translator.ts`).
	 */
	completedThisTurn: boolean;
	/**
	 * Whether the conversation's last turn ended on a terminal error — the runtime's
	 * `displayRole: "error"` message (a failed provider request, a fatal runtime error) — rather than
	 * the completion tool or a plain stop. Reset by every user row, like `completedThisTurn`. Drives
	 * the footer's `error` phase (the Retry affordance) and keeps the completion-retag from crowning an
	 * error row as a finished answer.
	 */
	erroredThisTurn: boolean;
	nextSeq: number;

}

interface ContentBlock {
	type: string;
	text?: string;
	/** `thinking` / `reasoning` — the same payload under three field names; see `reasoningText`. */
	thinking?: string;
	reasoning?: string;
	/** `tool_use` */
	id?: string;
	name?: string;
	input?: unknown;
	/** `tool_result` */
	tool_use_id?: string;
	is_error?: boolean;
	content?: unknown;
	/** `image` — the runtime stores a parsed data URL as `mediaType` + `data`. */
	mediaType?: string;
	/** The same block under the wire spelling some translators emit. */
	mimeType?: string;
	data?: string;
	/** `file` — the path the attachment was submitted under. */
	path?: string;
}

/** Normalizes `content` (a plain string or an array of blocks) into typed blocks. */
function readBlocks(content: unknown): ContentBlock[] {
	if (typeof content === "string") {
		return content.length > 0 ? [{ type: "text", text: content }] : [];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	const blocks: ContentBlock[] = [];
	for (const raw of content) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			continue;
		}
		const record = raw as Record<string, unknown>;
		const type = typeof record.type === "string" ? record.type : "";
		if (!type) {
			continue;
		}
		blocks.push({
			type,
			...(typeof record.text === "string" ? { text: record.text } : {}),
			...(typeof record.thinking === "string" ? { thinking: record.thinking } : {}),
			...(typeof record.reasoning === "string" ? { reasoning: record.reasoning } : {}),
			...(typeof record.id === "string" ? { id: record.id } : {}),
			...(typeof record.name === "string" ? { name: record.name } : {}),
			...("input" in record ? { input: record.input } : {}),
			...(typeof record.tool_use_id === "string" ? { tool_use_id: record.tool_use_id } : {}),
			...(record.is_error === true ? { is_error: true } : {}),
			...("content" in record ? { content: record.content } : {}),
			...(typeof record.mediaType === "string" ? { mediaType: record.mediaType } : {}),
			...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
			...(typeof record.data === "string" ? { data: record.data } : {}),
			...(typeof record.path === "string" ? { path: record.path } : {}),
		});
	}
	return blocks;
}

/**
 * The body of a thinking block, whichever field its producer used.
 *
 * Three shapes reach this projection: `{ type: "thinking", thinking }` is what the runtime persists —
 * Anthropic's block name, written by `sdk/packages/core/src/services/session-import/*` and confirmed in
 * the transcripts on device storage; `{ type: "reasoning", text }` is the `@cline/llms` message part
 * (`providers/ai-sdk.ts`); `{ type: "reasoning", reasoning }` is the streaming chunk
 * (`ApiStreamReasoningChunk`). Reading only `text` dropped every persisted thinking block, so the live
 * streamed row stayed the only copy of it on screen — permanently `partial`, which the webview renders
 * expanded under a shimmering "Thinking…" header with the toggle deliberately disabled.
 */
function reasoningText(block: ContentBlock): string {
	return block.thinking ?? block.reasoning ?? block.text ?? "";
}

/** Tool output can be a string or text/image/file blocks; rows only carry text. */
function resultToText(content: unknown): string {
	if (typeof content === "string") {
		return truncateResult(unwrapErrorEnvelope(content));
	}
	if (!Array.isArray(content)) {
		if (content === undefined) {
			return "";
		}
		const record = structuredText(content, false);
		return truncateResult(record ?? JSON.stringify(content));
	}
	const parts: string[] = [];
	let media = 0;
	// Several commands share one result, so name each output with the command that produced it; a single
	// command needs no label, because its row sits right above this one.
	const labelCommands = content.filter((item) => item !== null && typeof item === "object").length > 1;
	for (const raw of content) {
		if (typeof raw === "string") {
			parts.push(raw);
			continue;
		}
		if (!raw || typeof raw !== "object") {
			continue;
		}
		const record = raw as Record<string, unknown>;
		if (typeof record.text === "string") {
			parts.push(record.text);
		} else if (record.type === "image" || record.type === "file") {
			media += 1;
		} else {
			const structured = structuredText(record, labelCommands);
			if (structured !== undefined) {
				parts.push(structured);
			}
		}
	}
	if (media > 0) {
		parts.push(`[${media} non-text output block(s)]`);
	}
	return truncateResult(parts.join("\n"));
}

/**
 * Pull the sentence out of an error envelope, when a payload is nothing but one.
 *
 * A rejected call comes back as `{"error": "The run_commands call was rejected…"}`, and shown verbatim that
 * reads on screen as a wall of braces around a sentence. Unwrap only when `error` is the whole message: a
 * command that legitimately printed JSON (`cat package.json`) must keep its bytes.
 */
function unwrapErrorEnvelope(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
		return text;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return text;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return text;
	}
	const record = parsed as Record<string, unknown>;
	if (typeof record.error !== "string") {
		return text;
	}
	if (firstString(record, ["result", "output", "stdout", "content", "query"]) !== undefined) {
		return text;
	}
	return record.error;
}

/**
 * The shape a tool really returned, when it is not a content block.
 *
 * `{ type: "text", text }` is the documented form, but the runtime persists whatever a tool produced, and
 * `run_commands` answers with one `{ query, result, success }` per command. Reading only `text` turned
 * every shell run into an empty output row on device — stdout survived nowhere but the model's prose.
 * Returns `undefined` when nothing readable is in there, so a genuinely unknown payload still falls
 * through rather than being dressed up.
 */
function structuredText(value: unknown, labelCommands: boolean): string | undefined {
	if (value === null || typeof value !== "object") {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const command = firstString(record, ["query", "command", "cmd"]);
	const body =
		firstString(record, ["result", "output", "stdout", "message", "error"]) ?? firstString(record, ["content"]);
	if (body === undefined && command === undefined) {
		return undefined;
	}
	const lines: string[] = [];
	if (labelCommands && command !== undefined) {
		lines.push(`$ ${command}`);
	}
	if (body !== undefined) {
		lines.push(body);
	}
	// `run_commands` reports a failing command inside the payload and leaves `is_error` unset, so without
	// this a non-zero exit would read as a clean run.
	if (record.success === false) {
		lines.push("[command reported failure]");
	}
	return lines.join("\n");
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") {
			return value;
		}
	}
	return undefined;
}

/**
 * Snapshots are serialized to the webview in full, so one verbose `find` should not dominate
 * every subsequent patch. The suffix keeps the truncation visible instead of looking complete.
 */
function truncateResult(text: string): string {
	const max = 4000;
	return text.length <= max ? text : `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]`;
}

function readTimestamp(metadata: Record<string, unknown> | undefined): number | undefined {
	const value = metadata?.ts ?? metadata?.timestamp;
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function positiveCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The `ClineApiReqInfo` JSON for a message's stamped usage, or `undefined` when there is nothing to
 * report.
 *
 * The webview reads context-window usage from an `api_req_started` row: `getLastApiReqTotalTokens` in
 * `apps/vscode/src/shared/getApiMetrics.ts` sums the row's buckets for the context meter, and
 * `getApiMetrics` sums the same rows for the header's token/cost totals. The runtime persists a model
 * call's usage on the assistant message it produced, so without a row here the meter sits at zero for
 * the whole conversation — the desktop host emits the equivalent row per usage event (its
 * `normalizeUsageEvent` in `apps/vscode/src/sdk/message-translator.ts`), whose field normalization this
 * mirrors: the runtime reports `inputTokens` as the full request size with cache reads/writes included,
 * while the webview's metrics expect disjoint buckets.
 */
export function usageRowText(metrics: MessageMetricsLike | undefined): string | undefined {
	if (!metrics) {
		return undefined;
	}
	const cacheReads = positiveCount(metrics.cacheReadTokens);
	const cacheWrites = positiveCount(metrics.cacheWriteTokens);
	const tokensIn = Math.max(0, positiveCount(metrics.inputTokens) - cacheReads - cacheWrites);
	const tokensOut = positiveCount(metrics.outputTokens);
	const cost = positiveCount(metrics.cost);
	if (tokensIn + tokensOut + cacheReads + cacheWrites + cost === 0) {
		return undefined;
	}
	return JSON.stringify({
		...(tokensIn > 0 ? { tokensIn } : {}),
		...(tokensOut > 0 ? { tokensOut } : {}),
		...(cacheWrites > 0 ? { cacheWrites } : {}),
		...(cacheReads > 0 ? { cacheReads } : {}),
		...(cost > 0 ? { cost } : {}),
	});
}

/**
 * The attachments a user message carries, rebuilt in the spelling the composer sent them: image
 * blocks as the data URLs the runtime parsed into `mediaType` + `data`, file blocks as the paths
 * they were submitted under. Byte-identical on purpose — a user row confirms the webview's
 * optimistic copy of the same submission only when text, images and files all match
 * (`sameOptimisticMessage` in `pendingResponse.ts`), and the row renders what was attached.
 *
 * A message whose content carries tool results is not user input: the media in it belongs to the
 * tool, never to a user row (same rule as `hasAttachmentBlocks` in `user-message-mapping.ts`).
 */
function readUserAttachments(blocks: readonly ContentBlock[]): { images: string[]; files: string[] } {
	const images: string[] = [];
	const files: string[] = [];
	for (const block of blocks) {
		if (block.type === "tool_result" || block.type === "tool-result") {
			return { images: [], files: [] };
		}
		if (block.type === "image") {
			const mediaType = block.mediaType ?? block.mimeType;
			if (mediaType && typeof block.data === "string") {
				images.push(`data:${mediaType};base64,${block.data}`);
			}
			continue;
		}
		if (block.type === "file" && typeof block.path === "string" && block.path.length > 0) {
			files.push(block.path);
		}
	}
	return { images, files };
}

/**
 * Project a session display transcript into webview rows.
 *
 * Blocks are walked in document order — a turn interleaves narration, reasoning, tool calls and
 * results, and grouping by kind would scramble that. Consecutive text blocks join into one row, as do
 * consecutive thinking blocks: each run is one paragraph the user already watched stream in.
 */
export function projectDisplayMessages(
	display: readonly DisplayMessageLike[],
	options: ProjectOptions,
): ProjectedTranscript {
	const messages: HostClineMessage[] = [];
	let unrenderedToolResults = 0;
	let seq = options.startSeq;
	/** Guarantees uniqueness even when real timestamps collide or are absent. */
	let lastTs = options.baseTs - 1;
	const seenIds = new Set<string>();
	/** Key -> `ts`, shared across a conversation's refreshes so a row keeps its identity. */
	const identity = options.identity;
	/** Position of the message being walked; the fallback half of a row key when it has no id. */
	let messageIndex = -1;
	/** Rows emitted for the current message; the last-resort key part when nothing stable exists. */
	let partIndex = 0;
	/** Key base for rows of the current message: its id when it has one, else its position. */
	let rowKeyBase = "m-1";
	/** `tool_use` id -> tool name, so a later `tool_result` knows what it belongs to. */
	const toolNames = new Map<string, string>();
	let taskRowEmitted = false;
	/**
	 * Did the turn after the last user message call the completion tool? Reset by every user row, so a
	 * completion three turns ago cannot make the current turn look finished.
	 */
	let completionInFinalTurn = false;
	/**
	 * Did the turn after the last user message end on a terminal error message? Reset by every user row,
	 * like `completionInFinalTurn`, so an error two turns ago cannot mark a later, healthy turn.
	 */
	let erroredInFinalTurn = false;


	/** Stamps identity (`ts`) plus freshness (`seq`, `epoch`) the webview merges on. */
	const emit = (
		make: (ts: number) => HostClineMessage,
		partKey?: string,
		/** An approval card the host put on screen for this tool call, if there is one. */
		callCard?: { isPending(): boolean; claim(): number | undefined },
	): void => {
		const key = `${rowKeyBase}#${partKey ?? `p${partIndex}`}`;
		partIndex += 1;
		const known = identity?.get(key);
		if (known !== undefined) {
			// A row stays the row it was: reuse its `ts`, and never let the cursor regress, so the order of
			// a re-projected transcript matches the one already on screen.
			lastTs = Math.max(lastTs, known);
			seq += 1;
			messages.push({ ...make(known), seq, epoch: options.epoch });
			return;
		}
		// A card for this call is on screen waiting for the user: it *is* the row until it gets an answer,
		// and emitting a second one would show the same command twice. Nothing is minted while hidden, so the
		// claim below still has the card's id to take.
		if (callCard?.isPending()) {
			return;
		}
		// Minting an id: build the row first, since adopting a streamed row's id depends on what it says.
		const row = make(options.baseTs);
		const provisional =
			callCard?.claim() ?? options.adoptTs?.(row.say, typeof row.text === "string" ? row.text : "");
		if (provisional !== undefined) {
			// This paragraph is already on screen as a streamed row; keep its id rather than appending a twin
			// of it below.
			lastTs = Math.max(lastTs, provisional);
			identity?.set(key, provisional);
			seq += 1;
			messages.push({ ...row, ts: provisional, seq, epoch: options.epoch });
			return;
		}
		lastTs += 1;
		identity?.set(key, lastTs);
		seq += 1;
		messages.push({ ...row, ts: lastTs, seq, epoch: options.epoch });
	};

	/**
	 * Tool calls that ran to an outcome, so the row for the call can say it finished.
	 *
	 * Results land in a later display message than the call that produced them, so this cannot be decided
	 * while walking; and `emit` mints ids as it goes, which means the flag has to be known when the call's
	 * row is first published (a row keeps its identity, and the webview merges by `ts`).
	 *
	 * An error result deliberately does NOT count. That is how a rejected call comes back (`is_error: true`
	 * with the denial reason), and a command the user declined must not read as one that ran — the webview's
	 * fallback label for an unfinished command row is "Skipped", which is exactly right for a decline. A
	 * command that ran and exited non-zero still counts, because `run_commands` reports that inside the
	 * payload (`success: false`) rather than as an error result.
	 */
	const completedToolCalls = new Set<string>();
	for (const entry of display) {
		for (const block of readBlocks(entry?.message?.content)) {
			if (block.type === "tool_result" && block.is_error !== true && typeof block.tool_use_id === "string") {
				completedToolCalls.add(block.tool_use_id);
			}
		}
	}

	for (const entry of display) {
		messageIndex += 1;
		partIndex = 0;
		const source = entry?.message;
		const role = source?.role;
		if (role !== "user" && role !== "assistant") {
			continue;
		}

		// Compaction's working context is model-facing, not conversation: the runtime persists the
		// folded or summarized history as system-inserted messages — `metadata.kind: "compaction"`
		// (basic) or `"compaction_summary"` (agentic), both carrying `displayRole: "system"` — and
		// the divider row minted from the compaction notices is the whole UI for it. The desktop
		// never sees these messages at all (its transcript is event-driven); this projection reads
		// the persisted transcript, so without the skip the summary reaches the screen as an
		// ordinary message — "compaction as a normal message in turn". Same convention as
		// `isSyntheticUserMessage` in user-message-mapping: system-inserted content is not typed.
		const sourceMetadata = source.metadata as Record<string, unknown> | undefined;
		const compactionKind = sourceMetadata?.kind;
		if (compactionKind === "compaction" || compactionKind === "compaction_summary") {
			continue;
		}

		// The same message can arrive twice across snapshots; ids keep identity stable.
		const id = typeof source.id === "string" ? source.id : undefined;
		if (id) {
			if (seenIds.has(id)) {
				continue;
			}
			seenIds.add(id);
		}
		rowKeyBase = id ?? `m${messageIndex}`;

		// Stay near the source timestamp while guaranteeing strict ordering.
		const metadataTs = readTimestamp(source.metadata);
		if (metadataTs !== undefined && metadataTs > lastTs) {
			lastTs = metadataTs;
		}

		const blocks = readBlocks(source.content);

		// Terminal turn error: the runtime appends these as display-only assistant messages carrying
		// `metadata.displayRole === "error"` (`recordTerminalError` in the SDK's session orchestrator) —
		// a failed provider request, a fatal runtime error. They are the turn's failure notice, not a
		// reply, so they get an error row and nothing else: emitting them as `text` would let the
		// caller's completion-retag (which only crowns `text` rows) crown the error as a "Completed"
		// answer, which is exactly the "API error rendered as an assistant reply" bug. `displayOnly`
		// also keeps them out of the model's context, so this row is purely for the user.
		if (sourceMetadata?.displayRole === "error") {
			erroredInFinalTurn = true;
			const errorText = blocks
				.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
				.join("\n")
				.trim();
			if (errorText.length > 0) {
				emit((ts) => ({ ts, type: "say", say: "error", text: errorText }), "error");
			}
			continue;
		}

		// Collected once, before the walk: `flushText` can run before the walk reaches an image or
		// file block (text first, attachments after), and the user row still has to carry them.
		const attachments = role === "user" ? readUserAttachments(blocks) : { images: [], files: [] };

		let textRun: string[] = [];
		const flushText = (): void => {
			const text = textRun.join("\n");
			textRun = [];
			if (text.length === 0) {
				return;
			}
			if (role !== "user") {
				emit((ts) => ({ ts, type: "say", say: "text", text }));
				return;
			}
			// The opening user message is the task; later ones are feedback mid-conversation.
			const say = taskRowEmitted ? "user_feedback" : "task";
			// Persisted user text carries the runtime's `<user_input mode="…">` envelope and its
			// `<hook_context>` injections; only what the user actually typed belongs in a bubble. A message
			// that is nothing but machine context gets no row at all.
			const shown = displayUserText(text);
			if (!shown) {
				return;
			}
			// Runtime steering notes — the completion-tool reminder ("[SYSTEM] This run is not
			// complete until you call one of these terminal completion tools: …", injected at run start
			// and after every turn that ends without one) and the team-obligation nudge — are machinery
			// talking to the model, not the person talking, so they never reach the screen as a bubble.
			// The desktop-app's rule (`isSystemSteeringMessage`): injected reminders carry `userRunSpan: 0`
			// and the `[SYSTEM]` prefix; requiring both keeps a person's genuine "[SYSTEM] …" prompt and
			// their mid-run steering messages (also span 0, no prefix) visible. A steering note is
			// mid-run machinery rather than a new turn, so the per-turn flags below stay as they are.
			// `isSyntheticUserMessage` skips the same messages for the message editor's ordinals — the
			// two must agree or editing the Nth visible message truncates the wrong one.
			if (isSteeringNoteText(sourceMetadata, text, shown)) {
				return;
			}
			// The same convention for the runtime's other system-inserted user messages: `displayRole`
			// "system"/"status" keeps content out of user-facing transcripts (the SDK's own comment on
			// hook-context injection), and `isSyntheticUserMessage` already skips them for the ordinals —
			// projecting them here would put a machine-authored bubble on screen ("Previous turn ended
			// unexpectedly. Continue from where you left off.") and desync the ordinals from it.
			const injectedDisplayRole =
				typeof sourceMetadata?.displayRole === "string" ? sourceMetadata.displayRole.trim().toLowerCase() : "";
			if (injectedDisplayRole === "system" || injectedDisplayRole === "status") {
				return;
			}
			// A canned synthetic prompt — the Retry/resumption continuation or the plan -> act
			// auto-continuation — was sent on the user's behalf with no bubble of its own
			// (`echoRow: false` in `sendFollowUp`), and the desktop never shows one either.
			// Projecting it as a `user_feedback` row would put a machine-authored bubble on screen
			// for something the user never typed — a Retry would read as the conversation growing a
			// duplicate message. An attachment alongside canned text is the one exception: that
			// bubble is the user's (same rule as `isSyntheticUserMessage`). The new turn the prompt
			// starts still resets the per-turn flags, exactly as a real user row would — without
			// that, a successful retry would keep the *previous* turn's error current and lose its
			// completion box.
			if (isCannedSyntheticPromptText(shown) && attachments.images.length === 0 && attachments.files.length === 0) {
				completionInFinalTurn = false;
				erroredInFinalTurn = false;
				return;
			}
			taskRowEmitted = true;
			// A new turn starts here: whatever the previous one ended with is no longer current.
			completionInFinalTurn = false;
			erroredInFinalTurn = false;
			emit((ts) => ({
				ts,
				type: "say",
				say,
				text: shown,
				...(attachments.images.length > 0 ? { images: attachments.images } : {}),
				...(attachments.files.length > 0 ? { files: attachments.files } : {}),
			}));

		};

		/**
		 * Consecutive thinking blocks join into one row.
		 *
		 * That is the paragraph the live stream showed (`PartialStream` accumulates a block's reasoning deltas
		 * into a single row) and what the SDK does when it closes a message (`extractReasoningPart` in
		 * `runtime-event-adapter.ts` joins all reasoning parts). Emitting two rows for one streamed paragraph
		 * would leave the streamed copy behind on screen, since same-epoch webview merges never truncate.
		 */
		let reasoningRun: string[] = [];
		const flushReasoning = (): void => {
			const text = reasoningRun.join("");
			reasoningRun = [];
			if (text.length === 0) {
				return;
			}
			// Never `partial`: this is the transcript's authoritative copy, and the webview folds a finished
			// thinking row away until the user clicks it (`ChatRow.tsx`'s "reasoning" case).
			emit((ts) => ({ ts, type: "say", say: "reasoning", text }));
		};

		for (const block of blocks) {
			switch (block.type) {
				case "text":
					// Thinking above a paragraph belongs to the row above it, so close that run first.
					flushReasoning();
					if (block.text) {
						textRun.push(block.text);
					}
					break;

				case "reasoning":
				case "thinking": {
					flushText();
					const text = reasoningText(block);
					if (text.length > 0) {
						reasoningRun.push(text);
					}
					break;
				}

				case "tool_use": {
					flushText();
					flushReasoning();
					const toolName = block.name ?? "";
					const callId = block.id;
					if (callId && toolName) {
						toolNames.set(callId, toolName);
					}
					// The host prompts for these itself (a question card, and the answer bubble that replaces
					// it), so a generic tool row would only be a third copy of the same exchange.
					if (isUserInteractionTool(toolName)) {
						break;
					}
					// The completion tool is not a "Cline wants to execute…" row: its payload is the final
					// message, and the webview renders it as the green completion box. Recording it here is
					// what lets the turn end in `completed` (Start New Task) rather than a plain stop.
					if (isCompletionToolName(toolName)) {
						completionInFinalTurn = true;
						const text = completionResultText(block.input);
						emit(
							(ts) => ({ ts, type: "say", say: "completion_result", text }),
							callId ? `tool:${callId}` : undefined,
						);
						break;
					}
					const lifecycle = options.toolRowLifecycle;
					emit(
						(ts) => {
							const row = buildToolRow(toolName, block.input, ts, "say", options.cwd);
							// Done, not skipped: the result is in the transcript. Without this the row reads
							// "Skipped" as soon as anything lands after it.
							if (isCommandTool(toolName) && callId && completedToolCalls.has(callId)) {
								return { ...row, commandCompleted: true };
							}
							return row;
						},
						callId ? `tool:${callId}` : undefined,
						callId && lifecycle
							? { isPending: () => lifecycle.isPending(callId), claim: () => lifecycle.claim(callId) }
							: undefined,
					);
					break;
				}

				case "tool_result": {
					flushText();
					flushReasoning();
					const toolName = block.name ?? (block.tool_use_id ? toolNames.get(block.tool_use_id) : undefined);
					const output = resultToText(block.content);
					// The result belongs to its call, so the call's id is the row's identity.
					const resultKey = block.tool_use_id ? `result:${block.tool_use_id}` : undefined;
					if (block.is_error === true) {
						// A call the user declined needs no error row: the command row above already reads
						// "Skipped" and their own feedback bubble says why. What comes back from the runtime is
						// the denial reason, which would otherwise appear as a third copy of the same sentence.
						const denied = block.tool_use_id ? options.toolRowLifecycle?.wasDenied?.(block.tool_use_id) : false;
						if (!denied) {
							emit(
								(ts) => ({ ts, type: "say", say: "error", text: `${toolName ?? "Tool"} failed:\n${output}` }),
								resultKey,
							);
						}
						break;
					}
					if (isCommandTool(toolName)) {
						emit((ts) => ({ ts, type: "say", say: "command_output", text: output }), resultKey);
						break;
					}
					unrenderedToolResults += 1;
					break;
				}

				default:
					// Image/file and future block types have no row shape here yet.
					break;
			}
		}

		// Only one of the two runs can be open here — each block kind closes the other's — so flushing in
		// this order still matches the document order of the message.
		flushText();
		flushReasoning();

		// The usage row goes after the message's content rows, and its identity key is the explicit
		// `usage` rather than a positional part: a message re-projected after the turn-end metrics
		// fallback stamps it (the runtime's only late write to `metrics`) must keep every content row's
		// key — and with it its `ts` — instead of minting on-screen twins. `turnFinalTextTs` skips the
		// row when looking for what a plain-text turn ended on.
		if (role === "assistant" && source.metadata?.displayOnly !== true) {
			const usage = usageRowText(source.metrics);
			if (usage !== undefined) {
				emit((ts) => ({ ts, type: "say", say: "api_req_started", text: usage }), "usage");
			}
		}
	}

	return {
		messages,
		unrenderedToolResults,
		completedThisTurn: completionInFinalTurn,
		erroredThisTurn: erroredInFinalTurn,
		nextSeq: seq,
	};
}
