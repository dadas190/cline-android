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

import type { HostClineMessage } from "./display-mapping";

/** `ClineSayTool` from the extension's shared types (no generic variant exists). */
export interface ClineSayToolPayload {
	tool:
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
	path?: string;
	content?: string;
	regex?: string;
	filePattern?: string;
	readLineStart?: number;
	readLineEnd?: number;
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

/**
 * Map an SDK tool name onto the `ClineSayTool` payload the row renderer expects.
 *
 * Unmapped names fall back to `editedExistingFile`, deliberately erring toward the *more*
 * alarming label: mislabeling a read as a change only over-prompts, while mislabeling a
 * change as a read could get it approved without the user realizing what they accepted.
 */
export function toolRowPayload(toolName: string, input: unknown): ClineSayToolPayload {
	const path = stringField(input, "path") ?? stringField(input, "file_path");
	const startLine = numberField(input, "start_line");
	const endLine = numberField(input, "end_line");

	switch (toolName) {
		case "read_files":
		case "read_file":
			return {
				tool: "readFile",
				path: path ?? "",
				...(startLine !== undefined ? { readLineStart: startLine } : {}),
				...(endLine !== undefined ? { readLineEnd: endLine } : {}),
			};
		case "list_files":
			return {
				tool: asRecord(input)?.["recursive"] === true ? "listFilesRecursive" : "listFilesTopLevel",
				path: path ?? "",
			};
		case "list_code_definition_names":
			return { tool: "listCodeDefinitionNames", path: path ?? "" };
		case "search_files":
			return {
				tool: "searchFiles",
				path: path ?? "",
				regex: stringField(input, "regex") ?? "",
				filePattern: stringField(input, "file_pattern"),
			};
		case "write_file":
		case "create_file":
			return { tool: "newFileCreated", path: path ?? "", content: stringField(input, "content") };
		case "delete_file":
			return { tool: "fileDeleted", path: path ?? "" };
		case "editor":
		case "replace_in_file":
			return {
				tool: "editedExistingFile",
				path: path ?? "",
				content: stringField(input, "content") ?? stringField(input, "new_text"),
			};
		case "web_fetch":
			return { tool: "webFetch", path: stringField(input, "url") };
		case "web_search":
			return { tool: "webSearch", regex: stringField(input, "query") };
		default:
			return { tool: "editedExistingFile", ...(path ? { path } : {}) };
	}
}

/**
 * Build the row for a tool invocation. `ask` awaits an approval decision; `say` reports a call
 * that already happened. The payload is identical either way so both render the same context.
 */
export function buildToolRow(toolName: string, input: unknown, ts: number, type: "ask" | "say"): HostClineMessage {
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

	return kindedRow(ts, type, "tool", JSON.stringify(toolRowPayload(toolName, input)));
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
