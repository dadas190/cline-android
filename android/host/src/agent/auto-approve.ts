/**
 * The AutoApproveBar's toggles, applied to one tool call.
 *
 * Mirrors `shouldAutoApproveTool` in `apps/vscode/src/sdk/SdkController.ts:418`, which consults the
 * settings on **every** approval rather than baking them into the session start. That is what makes a
 * toggle take effect mid-conversation: the SDK's `toolPolicies` are read when the session starts, so a
 * policy alone would leave an already-running session answering to stale settings — and here the
 * policies ask about everything anyway (see `buildAndroidToolPolicies`), which means this function is
 * the only thing deciding whether a prompt appears.
 */

import { isCommandTool, parseMcpToolName } from "./tool-row";

/** The slice of `HostAutoApprovalSettings` this decision reads. */
export interface HostAutoApprovalActions {
	actions?: {
		readFiles?: boolean;
		editFiles?: boolean;
		executeSafeCommands?: boolean;
		useBrowser?: boolean;
		useMcp?: boolean;
	};
}

/** Same families as the extension's, keyed by the SDK tool names the runtime actually calls. */
export const READ_TOOLS: readonly string[] = [
	"read_files",
	"read_file",
	"list_files",
	"list_code_definition_names",
	"search_codebase",
	"search_files",
];

/**
 * Every write the model can make is in this family, so the AutoApproveBar's Edit toggle gates them as one action rather
 * than making the user reason about which verb the model chose. That includes `apply_patch`, which since
 * `exec/patch-fs.ts` runs against the execution target like `editor` does — and for GPT/Codex/OpenAI models it is the
 * *only* writer they are offered, so a toggle that missed it would leave those turns ungated in one direction or frozen
 * in the other.
 */
export const EDIT_TOOLS: readonly string[] = [
	"editor",
	"replace_in_file",
	"write_to_file",
	"write_file",
	"create_file",
	"apply_patch",
	"delete_file",
];

export const BROWSER_TOOLS: readonly string[] = ["fetch_web_content", "web_fetch", "web_search"];

function isReadTool(toolName: string): boolean {
	return READ_TOOLS.includes(toolName);
}

function isEditTool(toolName: string): boolean {
	return EDIT_TOOLS.includes(toolName);
}

function isBrowserTool(toolName: string): boolean {
	return BROWSER_TOOLS.includes(toolName);
}

/**
 * Should this tool run without a prompt, given the user's toggles?
 *
 * Anything unrecognised returns false: a tool nobody mapped is a tool nobody agreed to run silently.
 * MCP tools (`<server>__<tool>`) fall under the single `useMcp` toggle, as in the extension — there is no
 * per-tool opt-in.
 */
export function isToolAutoApproved(toolName: string, settings: HostAutoApprovalActions | undefined): boolean {
	const actions = settings?.actions;
	if (!actions) {
		return false;
	}
	if (isReadTool(toolName)) {
		return !!actions.readFiles;
	}
	if (isEditTool(toolName)) {
		return !!actions.editFiles;
	}
	if (isCommandTool(toolName)) {
		return !!actions.executeSafeCommands;
	}
	if (isBrowserTool(toolName)) {
		return !!actions.useBrowser;
	}
	if (parseMcpToolName(toolName)) {
		return !!actions.useMcp;
	}
	return false;
}
