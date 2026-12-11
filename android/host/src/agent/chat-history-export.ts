/**
 * Debug export of stored conversations: the `TaskService.exportChatHistory` RPC.
 *
 * The history screen shows titles and sizes, but debugging a turn means reading what was actually
 * said — user prompts, assistant text, the reasoning blocks the runtime persists as
 * `{ type: "thinking", thinking }`, and the usage metrics stamped on each assistant message. All
 * of it already sits in the session store under `<CLINE_DIR>/data/sessions/<id>/<id>.messages.json`;
 * this module reads that store, flattens every message into a debuggable entry, and writes one JSON
 * file the developer can pull off the device.
 *
 * The projection keeps block-level fidelity — tool calls keep their arguments, tool results keep
 * their text — instead of reusing the display rows from `display-mapping.ts`: those rows are
 * truncated and merged for the screen, and an export that drops what it was meant to show is worse
 * than no export at all.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One tool call out of an assistant message, arguments included. */
export interface ExportToolCall {
	name: string;
	callId?: string;
	input?: unknown;
}

/** One tool result out of a user message, text included. */
export interface ExportToolResult {
	name?: string;
	callId?: string;
	isError?: boolean;
	content?: string;
}

/** The usage metrics the runtime stamps on an assistant message, if it has any. */
export interface ExportUsage {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	cost?: number;
}

/** A single stored message, flattened for reading. Empty parts are left out, not blanked. */
export interface ExportMessage {
	role: string;
	ts?: number;
	model?: string;
	text?: string;
	reasoning?: string;
	toolCalls?: ExportToolCall[];
	toolResults?: ExportToolResult[];
	usage?: ExportUsage;
}

/** One stored session: what the manifest says, plus its projected messages. */
export interface ExportSession {
	sessionId: string;
	title?: string;
	startedAt?: string;
	status?: string;
	provider?: string;
	model?: string;
	/** Set when the session directory existed but its files could not be read. */
	readError?: string;
	messages: ExportMessage[];
}

/** The whole file: when it was written, from which store, and what it contained. */
export interface ExportDocument {
	exportedAt: string;
	clineDir: string;
	sessions: ExportSession[];
}

/** A session as it sits on disk, before projection. */
export interface StoredSession {
	sessionId: string;
	manifestText?: string;
	messagesText?: string;
}

/** A content block as the transcripts spell it; the three reasoning names mirror `display-mapping`. */
interface RawBlock {
	type?: string;
	text?: string;
	thinking?: string;
	reasoning?: string;
	id?: string;
	name?: string;
	input?: unknown;
	tool_use_id?: string;
	is_error?: boolean;
	content?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Reasoning travels under three field names depending on who wrote the block; see `display-mapping.ts`. */
function reasoningOf(block: RawBlock): string {
	return block.thinking ?? block.reasoning ?? block.text ?? "";
}

/** Tool results carry a string or blocks; the export keeps the text and stringifies the rest. */
function resultText(content: unknown): string | undefined {
	if (typeof content === "string") {
		return content;
	}
	if (content === undefined) {
		return undefined;
	}
	return JSON.stringify(content);
}

/**
 * Flattens one stored `MessageWithMetadata`. Unknown block types are skipped rather than guessed at,
 * but their count is not lost: a message whose every block is unknown still exports its role and
 * metrics, which is what tells a reader where the turn stopped.
 */
export function projectStoredMessage(raw: unknown): ExportMessage {
	const record = asRecord(raw);
	const entry: ExportMessage = { role: typeof record.role === "string" ? record.role : "unknown" };
	const ts = numberOrUndefined(record.ts);
	if (ts !== undefined) {
		entry.ts = ts;
	}
	const model = stringOrUndefined(asRecord(record.modelInfo).id);
	if (model !== undefined) {
		entry.model = model;
	}

	const content = record.content;
	if (typeof content === "string") {
		if (content.length > 0) {
			entry.text = content;
		}
	} else if (Array.isArray(content)) {
		const text: string[] = [];
		const reasoning: string[] = [];
		const toolCalls: ExportToolCall[] = [];
		const toolResults: ExportToolResult[] = [];
		for (const rawBlock of content) {
			const block = asRecord(rawBlock) as RawBlock;
			switch (block.type) {
				case "text": {
					const value = block.text;
					if (typeof value === "string" && value.length > 0) {
						text.push(value);
					}
					break;
				}
				case "thinking":
				case "reasoning":
				case "redacted_thinking": {
					const value = reasoningOf(block);
					if (value.length > 0) {
						reasoning.push(value);
					}
					break;
				}
				case "tool_use": {
					toolCalls.push({
						name: block.name ?? "",
						...(block.id !== undefined ? { callId: block.id } : {}),
						...(block.input !== undefined ? { input: block.input } : {}),
					});
					break;
				}
				case "tool_result": {
					const content = resultText(block.content);
					toolResults.push({
						...(block.name !== undefined ? { name: block.name } : {}),
						...(block.tool_use_id !== undefined ? { callId: block.tool_use_id } : {}),
						...(block.is_error !== undefined ? { isError: block.is_error } : {}),
						...(content !== undefined ? { content } : {}),
					});
					break;
				}
				default:
					break;
			}
		}
		if (text.length > 0) {
			entry.text = text.join("\n");
		}
		if (reasoning.length > 0) {
			entry.reasoning = reasoning.join("\n");
		}
		if (toolCalls.length > 0) {
			entry.toolCalls = toolCalls;
		}
		if (toolResults.length > 0) {
			entry.toolResults = toolResults;
		}
	}

	const metrics = asRecord(record.metrics);
	const usage: ExportUsage = {
		inputTokens: numberOrUndefined(metrics.inputTokens),
		outputTokens: numberOrUndefined(metrics.outputTokens),
		cacheReadTokens: numberOrUndefined(metrics.cacheReadTokens),
		cacheWriteTokens: numberOrUndefined(metrics.cacheWriteTokens),
		cost: numberOrUndefined(metrics.cost),
	};
	if (Object.values(usage).some((value) => value !== undefined)) {
		entry.usage = usage;
	}
	return entry;
}

/** The sessions directory the SDK writes, for the `CLINE_DIR` the boot layer set. */
export function sessionsDirFor(clineDir: string): string {
	return join(clineDir, "data", "sessions");
}

/** Where the boot layer keeps its state, or undefined when the host runs outside the app. */
export function defaultClineDir(): string | undefined {
	const dir = process.env.CLINE_DIR;
	return typeof dir === "string" && dir.length > 0 ? dir : undefined;
}

/**
 * Reads the session directories on disk, newest-last. A directory whose manifest or messages file is
 * missing still exports, with whatever half survived, so a partially written session is visible
 * instead of silently absent.
 */
export function readStoredSessions(sessionsDir: string, onlyIds?: readonly string[]): StoredSession[] {
	if (!existsSync(sessionsDir)) {
		return [];
	}
	const wanted = onlyIds && onlyIds.length > 0 ? new Set(onlyIds) : null;
	const ids = readdirSync(sessionsDir)
		.filter((name) => {
			if (wanted && !wanted.has(name)) {
				return false;
			}
			// Only directories are sessions: the store also holds loose files (machine-id), and a file
			// with no manifest and no messages would export as an empty session and read as lost data.
			const entry = join(sessionsDir, name);
			return existsSync(entry) && statSync(entry).isDirectory();
		})
		.sort();
	const sessions: StoredSession[] = [];
	for (const sessionId of ids) {
		const base = join(sessionsDir, sessionId);
		const manifestPath = join(base, `${sessionId}.json`);
		const messagesPath = join(base, `${sessionId}.messages.json`);
		sessions.push({
			sessionId,
			...(existsSync(manifestPath) ? { manifestText: readFileSync(manifestPath, "utf8") } : {}),
			...(existsSync(messagesPath) ? { messagesText: readFileSync(messagesPath, "utf8") } : {}),
		});
	}
	return sessions;
}

function manifestFields(manifestText: string | undefined): {
	manifest?: Record<string, unknown>;
	readError?: string;
} {
	if (manifestText === undefined) {
		return {};
	}
	try {
		return { manifest: asRecord(JSON.parse(manifestText)) };
	} catch (error) {
		return { readError: `manifest unreadable: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** Projects stored sessions into the document, counting what actually landed in it. */
export function buildExportDocument(input: {
	clineDir: string;
	exportedAt?: string;
	sessions: readonly StoredSession[];
}): ExportDocument {
	const sessions: ExportSession[] = [];
	for (const stored of input.sessions) {
		const { manifest, readError: manifestError } = manifestFields(stored.manifestText);
		const metadata = asRecord(manifest?.metadata);
		let messages: ExportMessage[] = [];
		let readError = manifestError;
		if (stored.messagesText !== undefined) {
			try {
				const payload = asRecord(JSON.parse(stored.messagesText));
				const raw = Array.isArray(payload.messages) ? payload.messages : [];
				messages = raw.map(projectStoredMessage);
			} catch (error) {
				readError = `messages unreadable: ${error instanceof Error ? error.message : String(error)}`;
			}
		}
		sessions.push({
			sessionId: stored.sessionId,
			...(stringOrUndefined(metadata.title) !== undefined
				? { title: stringOrUndefined(metadata.title) }
				: stringOrUndefined(manifest?.prompt as string) !== undefined
					? { title: stringOrUndefined(manifest?.prompt as string) }
					: {}),
			...(stringOrUndefined(manifest?.started_at as string) !== undefined
				? { startedAt: stringOrUndefined(manifest?.started_at as string) }
				: {}),
			...(stringOrUndefined(manifest?.status as string) !== undefined
				? { status: stringOrUndefined(manifest?.status as string) }
				: {}),
			...(stringOrUndefined(manifest?.provider as string) !== undefined
				? { provider: stringOrUndefined(manifest?.provider as string) }
				: {}),
			...(stringOrUndefined(manifest?.model as string) !== undefined
				? { model: stringOrUndefined(manifest?.model as string) }
				: {}),
			...(readError !== undefined ? { readError } : {}),
			messages,
		});
	}
	return {
		exportedAt: input.exportedAt ?? new Date().toISOString(),
		clineDir: input.clineDir,
		sessions,
	};
}

/** Writes the document under the exports directory and returns the absolute path written. */
export function writeExportDocument(exportsDir: string, doc: ExportDocument, stamp?: string): string {
	mkdirSync(exportsDir, { recursive: true });
	const file = join(exportsDir, `cline-chat-history-${stamp ?? Date.now()}.json`);
	writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
	return file;
}