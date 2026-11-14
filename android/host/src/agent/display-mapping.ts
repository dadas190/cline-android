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
 * command output rows, and error rows for failed calls. Successful results for non-command tools
 * render nothing — see `unrenderedToolResults`.
 */

import { buildToolRow, isCommandTool } from "./tool-row";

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
	/**
	 * Successful results for non-command tools produce no row: the tool row already says what
	 * happened, and pasting whole files into chat would bloat every snapshot. Counted rather
	 * than silent so a transcript of mostly reads is visible in logs.
	 */
	unrenderedToolResults: number;
	nextSeq: number;
}

interface ContentBlock {
	type: string;
	text?: string;
	/** `tool_use` */
	id?: string;
	name?: string;
	input?: unknown;
	/** `tool_result` */
	tool_use_id?: string;
	is_error?: boolean;
	content?: unknown;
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
			...(typeof record.id === "string" ? { id: record.id } : {}),
			...(typeof record.name === "string" ? { name: record.name } : {}),
			...("input" in record ? { input: record.input } : {}),
			...(typeof record.tool_use_id === "string" ? { tool_use_id: record.tool_use_id } : {}),
			...(record.is_error === true ? { is_error: true } : {}),
			...("content" in record ? { content: record.content } : {}),
		});
	}
	return blocks;
}

/** Tool output can be a string or text/image/file blocks; rows only carry text. */
function resultToText(content: unknown): string {
	if (typeof content === "string") {
		return truncateResult(content);
	}
	if (!Array.isArray(content)) {
		return content === undefined ? "" : truncateResult(JSON.stringify(content));
	}
	const parts: string[] = [];
	let media = 0;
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
		}
	}
	if (media > 0) {
		parts.push(`[${media} non-text output block(s)]`);
	}
	return truncateResult(parts.join("\n"));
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

/**
 * Project a session display transcript into webview rows.
 *
 * Blocks are walked in document order — a turn interleaves narration, reasoning, tool calls and
 * results, and grouping by kind would scramble that. Consecutive text blocks join into one row.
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
	/** `tool_use` id -> tool name, so a later `tool_result` knows what it belongs to. */
	const toolNames = new Map<string, string>();
	let taskRowEmitted = false;

	/** Stamps identity (`ts`) plus freshness (`seq`, `epoch`) the webview merges on. */
	const emit = (make: (ts: number) => HostClineMessage): void => {
		lastTs += 1;
		seq += 1;
		messages.push({ ...make(lastTs), seq, epoch: options.epoch });
	};

	for (const entry of display) {
		const source = entry?.message;
		const role = source?.role;
		if (role !== "user" && role !== "assistant") {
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

		// Stay near the source timestamp while guaranteeing strict ordering.
		const metadataTs = readTimestamp(source.metadata);
		if (metadataTs !== undefined && metadataTs > lastTs) {
			lastTs = metadataTs;
		}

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
			taskRowEmitted = true;
			emit((ts) => ({ ts, type: "say", say, text }));
		};

		for (const block of readBlocks(source.content)) {
			switch (block.type) {
				case "text":
					if (block.text) {
						textRun.push(block.text);
					}
					break;

				case "reasoning":
				case "thinking":
					flushText();
					if (block.text) {
						emit((ts) => ({ ts, type: "say", say: "reasoning", text: block.text }));
					}
					break;

				case "tool_use": {
					flushText();
					const toolName = block.name ?? "";
					if (block.id && toolName) {
						toolNames.set(block.id, toolName);
					}
					emit((ts) => buildToolRow(toolName, block.input, ts, "say"));
					break;
				}

				case "tool_result": {
					flushText();
					const toolName = block.name ?? (block.tool_use_id ? toolNames.get(block.tool_use_id) : undefined);
					const output = resultToText(block.content);
					if (block.is_error === true) {
						emit((ts) => ({ ts, type: "say", say: "error", text: `${toolName ?? "Tool"} failed:\n${output}` }));
						break;
					}
					if (isCommandTool(toolName)) {
						emit((ts) => ({ ts, type: "say", say: "command_output", text: output }));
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

		flushText();
	}

	return { messages, unrenderedToolResults, nextSeq: seq };
}
