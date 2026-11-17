/**
 * Tool invocation -> webview row shape, shared by approval prompts and the transcript.
 *
 * Both surfaces render the same tool with different intents (`ask` waits for a decision, `say`
 * reports what ran), and the row renderer picks its layout and button labels from `ask`/`say`
 * plus the payload. Keeping one builder means an approval row and the transcript row for the
 * same call cannot drift into different shapes.
 *
 * Shapes verified against `apps/vscode/src/sdk/message-translator.ts`: MCP tools are
 * `<server>__<tool>` with a `use_mcp_tool` JSON payload, shell tools render as a plain-text
 * command row, and everything else carries a JSON `ClineSayTool`.
 */

import { toDisplaySayTool } from "./display-path";
import type { HostClineMessage } from "./display-mapping";

/** A `ClineSayTool.tool` the webview has a renderer for (`ChatRow.tsx`'s switch). */
export type ClineSayToolKind =
	| "editedExistingFile"
	| "newFileCreated"
	| "fileDeleted"
	| "readFile"
	| "listFilesTopLevel"
	| "listFilesRecursive"
	| "listCodeDefinitionNames"
	| "searchFiles"
	| "webFetch"
	| "webSearch"
	| "summarizeTask"
	| "useSkill";

/** `ClineSayTool` from the extension's shared types (no generic variant exists). */
export interface ClineSayToolPayload {
	/**
	 * A known kind, or — for a tool the renderer has no case for — the raw SDK name, exactly as the
	 * extension passes it through (`sdkToolToClineSayTool`'s default). The webview renders an unknown kind
	 * as nothing at all, so the host log naming the tool is what makes that diagnosable; inventing a kind
	 * to force a card would tell the user the wrong thing about what they are approving.
	 */
	tool: ClineSayToolKind | string;
	path?: string;
	content?: string;
	regex?: string;
	filePattern?: string;
	readLineStart?: number;
	readLineEnd?: number;
	/** A raw patch, for the rows that render one (the extension hands `diff || content` to its diff view). */
	diff?: string;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "string") {
		try {
			const parsed: unknown = JSON.parse(value);
			return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
		} catch {
			return undefined;
		}
	}
	return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export function stringField(input: unknown, key: string): string | undefined {
	const value = asRecord(input)?.[key];
	return typeof value === "string" ? value : undefined;
}

function numberField(input: unknown, key: string): number | undefined {
	const value = asRecord(input)?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Mirrors `parseMcpToolName`: `<server>__<tool>`, split on the first separator. */
export function parseMcpToolName(toolName: string): { serverName: string; toolName: string } | undefined {
	const separatorIndex = toolName.indexOf("__");
	if (separatorIndex <= 0) {
		return undefined;
	}
	const serverName = toolName.substring(0, separatorIndex);
	const mcpToolName = toolName.substring(separatorIndex + 2);
	return mcpToolName ? { serverName, toolName: mcpToolName } : undefined;
}

/** Shell tools whose row must render as a command, not a generic tool. */
export const COMMAND_TOOLS = new Set(["run_commands", "execute_command"]);

export function isCommandTool(toolName: string | undefined): boolean {
	return toolName !== undefined && COMMAND_TOOLS.has(toolName);
}

/**
 * Tools whose entire job is talking to the user, and which this host answers with a prompt of its own.
 *
 * Both spellings appear because the SDK names the executor `askQuestion` while the model calls the tool
 * `ask_question`.
 */
const USER_INTERACTION_TOOLS = new Set(["ask_question", "askQuestion"]);

export function isUserInteractionTool(toolName: string | undefined): boolean {
	return toolName !== undefined && USER_INTERACTION_TOOLS.has(toolName);
}

/**
 * Render one `run_commands` entry as the shell line it will run.
 *
 * The SDK accepts both spellings — a bare line, or `{ command, args }` (see `normalizeRunCommandsInput`
 * in `@cline/core`, which is what actually executes them) — so a row that only reads strings shows
 * nothing at all for the structured form: an approval card with no command in it, which is exactly as
 * unhelpful as it sounds. Quoting matches core's rendering so the text on screen is what would run.
 */
function renderCommandEntry(entry: unknown): string {
	if (typeof entry === "string") {
		return entry.trim();
	}
	const record = asRecord(entry);
	if (!record) {
		return typeof entry === "number" || typeof entry === "boolean" ? String(entry) : "";
	}
	const program = stringField(record, "command") ?? stringField(record, "cmd");
	if (!program) {
		return "";
	}
	if (!Array.isArray(record.args)) {
		return program.trim();
	}
	const args = record.args.filter((arg): arg is string => typeof arg === "string" && arg.length > 0);
	const quoted = args.map((arg) => (/[\s"]/.test(arg) ? JSON.stringify(arg) : arg));
	return [program.trim(), ...quoted].join(" ");
}

/** The shape-independent list of command entries an input carries, in the order it lists them. */
function commandEntries(input: unknown): unknown[] {
	if (typeof input === "string" || typeof input === "number" || typeof input === "boolean") {
		return [input];
	}
	const commands = asRecord(input)?.["commands"];
	if (Array.isArray(commands)) {
		return commands;
	}
	if (commands === undefined) {
		// `{ command: "…" }` with no list, and the object-map form some models emit (`{"0": "ls"}`).
		const record = asRecord(input);
		if (!record) {
			return [];
		}
		if (typeof record.command === "string" || typeof record.cmd === "string") {
			return [record];
		}
		return Object.values(record);
	}
	return [commands];
}

export function commandText(input: unknown): string {
	if (typeof input === "string") {
		// A raw shell line arrives here most of the time; JSON args arrive as a string too when the
		// model serialized them, and that must not be echoed back quoted-and-escaped.
		const parsed = asRecord(input);
		if (!parsed) {
			return input.trim();
		}
		input = parsed;
	}
	const rendered = commandEntries(input)
		.map(renderCommandEntry)
		.filter((entry) => entry.length > 0);
	return rendered.join(" && ");
}

/** Mirrors `getBooleanField` in the extension's translator. */
function booleanField(input: unknown, key: string): boolean | undefined {
	const value = asRecord(input)?.[key];
	return typeof value === "boolean" ? value : undefined;
}

/** One file target of a `read_files` call. */
interface FileRead {
	path: string;
	startLine?: number;
	endLine?: number;
}

/**
 * The file(s) a read tool was pointed at, mirroring `extractFileReads` in the extension's translator.
 *
 * `read_files` is plural: the usual input is `{ files: ["a.ts", { path: "b.ts", start_line: 10 }] }`, and
 * reading only a top-level `path` out of that produced an approval card with no file named in it.
 */
function extractFileReads(input: unknown): FileRead[] {
	const record = asRecord(input);
	if (!record) {
		return [];
	}
	if (Array.isArray(record.files)) {
		const reads = record.files
			.map((entry): FileRead => {
				if (typeof entry === "string") {
					return { path: entry };
				}
				const item = asRecord(entry);
				return {
					path: typeof item?.path === "string" ? item.path : "",
					startLine: numberField(entry, "start_line"),
					endLine: numberField(entry, "end_line"),
				};
			})
			.filter((read) => read.path.length > 0);
		if (reads.length > 0) {
			return reads;
		}
	}
	const single =
		stringField(input, "path") ??
		stringField(input, "file_path") ??
		stringField(input, "filePath") ??
		stringField(input, "filename");
	return single
		? [{ path: single, startLine: numberField(input, "start_line"), endLine: numberField(input, "end_line") }]
		: [];
}

/**
 * The text a search tool is looking for, across the four input shapes the extension accepts:
 * `{ queries: [...] }`, `{ queries: "…" }`, a bare array, or a bare string. Each one used to render an empty
 * query, which on a phone meant approving a search whose terms were invisible.
 */
function searchQueryText(input: unknown): string {
	if (Array.isArray(input)) {
		return input.map((query) => String(query)).join(", ");
	}
	const record = asRecord(input);
	// `asRecord` hands back an array as-is (it is an object), so a JSON-encoded list needs the same branch.
	if (Array.isArray(record)) {
		return record.map((query) => String(query)).join(", ");
	}
	if (record) {
		const queries = record.queries;
		if (Array.isArray(queries)) {
			return queries.map((query) => String(query)).join(", ");
		}
		return stringField(record, "queries") ?? stringField(record, "regex") ?? "";
	}
	return typeof input === "string" ? input : "";
}

/** `fetch_web_content` batches (`{ requests: [{ url, prompt }] }`); `web_fetch` carries `{ url }` directly. */
function firstRequestUrl(input: unknown): string | undefined {
	const direct = stringField(input, "url");
	if (direct) {
		return direct;
	}
	const requests = asRecord(input)?.requests;
	if (Array.isArray(requests)) {
		const first = asRecord(requests[0]);
		return typeof first?.url === "string" ? first.url : undefined;
	}
	return undefined;
}

/** The patch text of an `apply_patch` call, whether it arrived as a field or as the whole input. */
function patchText(input: unknown): string | undefined {
	if (typeof input === "string") {
		return input;
	}
	return stringField(input, "patch") ?? stringField(input, "diff") ?? stringField(input, "input");
}
/**
 * Map an SDK tool name onto the `ClineSayTool` payload the row renderer expects.
 *
 * A port of `sdkToolToClineSayTool` in `apps/vscode/src/sdk/message-translator.ts`, and it has to stay one:
 * `ChatRow` picks both its header text and the field it prints per kind (`webSearch` shows `path`,
 * `searchFiles` shows `regex`, an unknown kind renders nothing), so a host that maps names or fields
 * differently shows a card with an empty body. That is what happened here — `search_codebase`,
 * `write_to_file`, `fetch_web_content` and `apply_patch` had no case and fell through to the edit label, so a
 * search came up as "Cline wants to edit this file:" over a blank line.
 */
export function toolRowPayload(toolName: string, input: unknown, cwd?: string): ClineSayToolPayload {
	// `cwd` is the workspace the row should be read against: paths inside it are shown relative to it, since a
	// Termux absolute path puts 45 characters of prefix in front of the name on a screen that has no room for it.
	// Without it (tests, or a host with no target yet) the payload keeps whatever the model wrote.
	return toDisplaySayTool(rawToolRowPayload(toolName, input), cwd);
}

function rawToolRowPayload(toolName: string, input: unknown): ClineSayToolPayload {
	switch (toolName) {
		case "read_files":
		case "read_file": {
			const fileRead = extractFileReads(input)[0];
			return {
				tool: "readFile",
				path: fileRead?.path ?? "",
				...(fileRead?.startLine !== undefined ? { readLineStart: fileRead.startLine } : {}),
				...(fileRead?.endLine !== undefined ? { readLineEnd: fileRead.endLine } : {}),
			};
		}
		case "list_files":
			return {
				tool: booleanField(input, "recursive") === true ? "listFilesRecursive" : "listFilesTopLevel",
				path: stringField(input, "path") ?? "",
			};
		case "list_code_definition_names":
			return { tool: "listCodeDefinitionNames", path: stringField(input, "path") ?? "" };

		case "editor":
		case "replace_in_file": {
			const newText = stringField(input, "new_text") ?? stringField(input, "new_str") ?? stringField(input, "content");
			const oldText = stringField(input, "old_text") ?? stringField(input, "old_str");
			const patch = stringField(input, "patch") ?? stringField(input, "diff");
			// `insert_line` writes into a file that must already exist, so it is an edit; without this the card
			// mislabels a prepend as "create a new file".
			const isEdit =
				toolName === "replace_in_file" || oldText !== undefined || numberField(input, "insert_line") !== undefined;
			return {
				tool: isEdit ? "editedExistingFile" : "newFileCreated",
				path: stringField(input, "path") ?? "",
				// With both sides present, this is the search/replace block the diff row parses.
				content: oldText && newText ? `------- SEARCH\n${oldText}\n=======\n${newText}\n+++++++ REPLACE` : newText,
				diff: patch,
			};
		}
		// `write_file` / `create_file` are the spellings older models emit; `write_to_file` is the SDK's.
		case "write_to_file":
		case "write_file":
		case "create_file":
			return {
				tool: "newFileCreated",
				path: stringField(input, "path") ?? "",
				content: stringField(input, "content") ?? stringField(input, "new_text"),
			};
		case "apply_patch": {
			const patch = patchText(input);
			return { tool: "editedExistingFile", path: stringField(input, "path") ?? "", content: patch, diff: patch };
		}
		case "delete_file":
			return { tool: "fileDeleted", path: stringField(input, "path") ?? "" };

		case "search_codebase":
		case "search_files":
			return {
				tool: "searchFiles",
				regex: searchQueryText(input),
				path: stringField(input, "path"),
				filePattern: stringField(input, "file_pattern") ?? stringField(input, "filePattern"),
			};

		case "fetch_web_content":
		case "web_fetch":
			return { tool: "webFetch", path: firstRequestUrl(input) ?? "" };
		case "web_search":
			// The renderer prints `path` for a web search; putting the query in `regex` left the card blank.
			return { tool: "webSearch", path: stringField(input, "query") ?? stringField(input, "q") ?? "" };

		case "skills":
		case "use_skill":
			return {
				tool: "useSkill",
				path: stringField(input, "skill_name") ?? stringField(input, "skill") ?? stringField(input, "name") ?? "",
			};

		default:
			// MCP tools are handled before this; anything else reaches the renderer under its own name.
			return {
				tool: toolName,
				path: stringField(input, "path") ?? stringField(input, "url") ?? stringField(input, "command") ?? "",
			};
	}
}

/**
 * Build the row for a tool invocation. `ask` awaits an approval decision; `say` reports a call
 * that already happened. The payload is identical either way so both render the same context.
 *
 * `cwd` is the workspace root the row is displayed against; see `toolRowPayload`. Command rows ignore it — their
 * text is a shell line, not a path.
 */
export function buildToolRow(
	toolName: string,
	input: unknown,
	ts: number,
	type: "ask" | "say",
	cwd?: string,
): HostClineMessage {
	const mcpInfo = parseMcpToolName(toolName);
	if (mcpInfo) {
		return kindedRow(ts, type, "use_mcp_server", JSON.stringify({
			type: "use_mcp_tool",
			serverName: mcpInfo.serverName,
			toolName: mcpInfo.toolName,
			arguments: typeof input === "string" ? input : JSON.stringify(input ?? {}),
		}));
	}

	if (isCommandTool(toolName)) {
		// Never emit an empty command row: the user is being asked to approve whatever this is, and a
		// blank card gives them nothing to decide on. Fall back to the raw arguments rather than silence.
		return kindedRow(ts, type, "command", commandText(input) || describeUnknownInput(toolName, input));
	}

	return kindedRow(ts, type, "tool", JSON.stringify(toolRowPayload(toolName, input, cwd)));
}

/** Last-resort row text for a command tool whose arguments no shape above recognised. */
function describeUnknownInput(toolName: string, input: unknown): string {
	if (typeof input === "string") {
		return input.trim();
	}
	try {
		const json = JSON.stringify(input ?? {});
		return json && json !== "{}" ? `${toolName} ${json}` : toolName;
	} catch {
		return toolName;
	}
}

/**
 * `ask` and `say` are mutually exclusive on `ClineMessage`, so the field name has to be chosen
 * rather than computed — a `[type]:` key widens to an index signature the row type rejects.
 */
function kindedRow(ts: number, type: "ask" | "say", kind: string, text: string): HostClineMessage {
	return type === "ask"
		? { ts, type, ask: kind, text, partial: false }
		: { ts, type, say: kind, text, partial: false };
}
