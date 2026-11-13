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
 * Tool blocks are not rendered yet (see android/README.md). They are counted rather than
 * dropped silently, so a transcript that looks empty because it is all tool calls is visible
 * in logs instead of mysterious.
 */

export interface HostClineMessage {
	ts: number;
	type: "say" | "ask";
	say?: string;
	ask?: string;
	text?: string;
	partial?: boolean;
	seq?: number;
	epoch?: number;
}

/** Structural subset of `SessionDisplayMessage`. */
export interface DisplayMessageLike {
	origin?: "history" | "model_tool_activity";
	message: {
		role?: unknown;
		content?: unknown;
		id?: string;
		metadata?: Record<string, unknown>;
	};
}

export interface ProjectOptions {
	/** Used when a session message carries no timestamp; rows get `baseTs + n`. */
	baseTs: number;
	epoch: number;
	/** First `seq` to assign; the caller owns the counter across snapshots. */
	startSeq: number;
}

export interface ProjectedTranscript {
	messages: HostClineMessage[];
	/** Tool blocks seen but not rendered yet, so callers can log the gap. */
	skippedToolBlocks: number;
	nextSeq: number;
}

interface ContentBlock {
	type: string;
	text?: string;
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
		blocks.push({ type, ...(typeof record.text === "string" ? { text: record.text } : {}) });
	}
	return blocks;
}

function readTimestamp(metadata: Record<string, unknown> | undefined): number | undefined {
	const value = metadata?.ts ?? metadata?.timestamp;
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Consecutive text blocks join into one row; reasoning stays separate (the UI folds it). */
function joinText(blocks: readonly ContentBlock[]): string | undefined {
	const text = blocks
		.filter((block) => block.text !== undefined && block.text.length > 0)
		.map((block) => block.text as string)
		.join("\n");
	return text.length > 0 ? text : undefined;
}

export function projectDisplayMessages(
	display: readonly DisplayMessageLike[],
	options: ProjectOptions,
): ProjectedTranscript {
	const messages: HostClineMessage[] = [];
	let skippedToolBlocks = 0;
	let seq = options.startSeq;
	/** Guarantees uniqueness even when real timestamps collide or are absent. */
	let lastTs = options.baseTs - 1;
	const seenIds = new Set<string>();

	display.forEach((entry, index) => {
		const source = entry?.message;
		const role = source?.role;
		if (role !== "user" && role !== "assistant") {
			return;
		}

		// The same message can arrive twice across snapshots; ids keep identity stable.
		const id = typeof source.id === "string" ? source.id : undefined;
		if (id) {
			if (seenIds.has(id)) {
				return;
			}
			seenIds.add(id);
		}

		const blocks = readBlocks(source.content);
		const toolBlocks = blocks.filter((block) => block.type === "tool_use" || block.type === "tool_result");
		skippedToolBlocks += toolBlocks.length;

		const rows: Array<{ say: string; text: string }> = [];
		const firstText = joinText(blocks.filter((block) => block.type === "text"));
		const reasoning = joinText(blocks.filter((block) => block.type === "reasoning" || block.type === "thinking"));

		if (firstText !== undefined) {
			// The opening user message is the task; later ones are feedback mid-conversation.
			rows.push({ say: role === "user" ? (index === 0 ? "task" : "user_feedback") : "text", text: firstText });
		}
		if (reasoning !== undefined) {
			rows.push({ say: "reasoning", text: reasoning });
		}

		const metadataTs = readTimestamp(source.metadata);
		rows.forEach((row, rowIndex) => {
			const candidate = metadataTs === undefined ? options.baseTs + index : metadataTs + rowIndex;
			lastTs = Math.max(candidate, lastTs + 1);
			seq += 1;
			messages.push({
				ts: lastTs,
				type: "say",
				say: row.say,
				text: row.text,
				seq,
				epoch: options.epoch,
			});
		});
	});

	return { messages, skippedToolBlocks, nextSeq: seq };
}
