/**
 * Approval and question prompts for the reused webview.
 *
 * `@cline/core` asks the host to gate tool execution through a capability callback
 * (`requestToolApproval`) that **blocks the agent loop until it resolves** — if the promise
 * never settles, the session hangs. So every path out of here must settle: approve, deny, or
 * cancel.
 *
 * The wire contract (verified against `apps/vscode/src/sdk/message-translator.ts` and
 * `sdk-interaction-coordinator.ts`, which render correctly today):
 *
 * - Approval rows are `type: "ask"` messages whose `ask` picks the row renderer and button
 *   labels: `command` for shell tools, `use_mcp_server` for `<server>__<tool>` names, `tool`
 *   for everything else with a JSON `ClineSayTool` payload.
 * - Buttons come from `turnState.phase === "awaiting_approval"` plus `anchorTs` pointing at
 *   the ask row's `ts`, so the phase must be anchored to the emitted message.
 * - A typed reply (`messageResponse`) is NOT an answer to the approval: it stays pending and
 *   routes as a queued follow-up. Only the buttons decide.
 */

import type { HostStateStore } from "../rpc/host-state";
import type { TurnTracker } from "./turn-tracker";
import type { HostClineMessage } from "./display-mapping";

/** Structural subset of `ToolApprovalRequest` from `@cline/shared`. */
export interface HostToolApprovalRequest {
	toolCallId: string;
	toolName: string;
	input: unknown;
	policy?: { enabled?: boolean; autoApprove?: boolean };
}

export interface HostToolApprovalResult {
	approved: boolean;
	reason?: string;
}

/** `ClineSayTool` from the extension's shared types (no generic variant exists). */
interface ClineSayToolPayload {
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

export interface AskCoordinatorDeps {
	store: HostStateStore;
	tracker: TurnTracker;
	log?: (message: string) => void;
}

type Pending =
	| {
			kind: "approval";
			messageTs: number;
			toolCallId: string;
			toolName: string;
			resolve: (result: HostToolApprovalResult) => void;
	  }
	| {
			kind: "question";
			messageTs: number;
			resolve: (answer: string) => void;
			reject: (error: Error) => void;
	  };

function asRecord(value: unknown): Record<string, unknown> | undefined {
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

function stringField(input: unknown, key: string): string | undefined {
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

/** Shell tools whose approval row must render as a command, not a generic tool. */
const COMMAND_TOOLS = new Set(["run_commands", "execute_command"]);

function commandText(input: unknown): string {
	if (typeof input === "string") {
		return input;
	}
	const record = asRecord(input);
	const commands = record?.["commands"];
	if (Array.isArray(commands)) {
		return commands.filter((entry): entry is string => typeof entry === "string").join(" && ");
	}
	if (commands && typeof commands === "object") {
		return Object.values(commands as Record<string, unknown>)
			.filter((entry): entry is string => typeof entry === "string")
			.join(" && ");
	}
	return stringField(input, "command") ?? "";
}

/**
 * Map an SDK tool name onto the `ClineSayTool` payload the row renderer expects.
 *
 * Unmapped names fall back to `editedExistingFile`, deliberately erring toward the *more*
 * alarming label: mislabeling a read as a change only over-prompts, while mislabeling a
 * change as a read could get it approved without the user realizing what they accepted.
 */
export function toolAskPayload(toolName: string, input: unknown): ClineSayToolPayload {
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

/** The ask row for a pending tool approval, shaped the way the webview renders it. */
export function buildToolApprovalAskMessage(toolName: string, input: unknown, ts: number): HostClineMessage {
	const mcpInfo = parseMcpToolName(toolName);
	if (mcpInfo) {
		return {
			ts,
			type: "ask",
			ask: "use_mcp_server",
			text: JSON.stringify({
				type: "use_mcp_tool",
				serverName: mcpInfo.serverName,
				toolName: mcpInfo.toolName,
				arguments: typeof input === "string" ? input : JSON.stringify(input ?? {}),
			}),
			partial: false,
		};
	}

	if (COMMAND_TOOLS.has(toolName)) {
		return { ts, type: "ask", ask: "command", text: commandText(input), partial: false };
	}

	return { ts, type: "ask", ask: "tool", text: JSON.stringify(toolAskPayload(toolName, input)), partial: false };
}

/**
 * A denial must state the operation did NOT happen: feedback alone ("use tabs instead") reads
 * like iteration on a change that was already applied, and the model will "fix" a file it
 * never touched.
 */
function denialReason(toolName: string | undefined, feedback: string | undefined): string {
	const subject = toolName ? `The ${toolName} call was rejected` : "The tool call was rejected";
	const detail = feedback?.trim();
	return detail ? `${subject} and did NOT run. User feedback: ${detail}` : `${subject} and did NOT run.`;
}

export class AskCoordinator {
	private pending: Pending | undefined;
	private lastTs = 0;

	constructor(private readonly deps: AskCoordinatorDeps) {}

	/** Bound so it can be handed straight to `ClineCore` as the `requestToolApproval` capability. */
	readonly requestToolApproval = (request: HostToolApprovalRequest): Promise<HostToolApprovalResult> => {
		if (request?.policy?.autoApprove === true) {
			this.deps.log?.(`auto-approving tool: ${request.toolName}`);
			return Promise.resolve({ approved: true });
		}

		const message = buildToolApprovalAskMessage(request.toolName, request.input, this.nextTs());
		return new Promise<HostToolApprovalResult>((resolve) => {
			// Install the resolver BEFORE emitting: `store.patch` notifies subscribers
			// synchronously, so an answer arriving while the row is still being posted would
			// otherwise find nothing pending and be dropped, hanging the agent loop.
			this.pending = {
				kind: "approval",
				messageTs: message.ts,
				toolCallId: request.toolCallId,
				toolName: request.toolName,
				resolve,
			};
			// One snapshot carries the row and its phase. `patch` notifies synchronously, so a
			// reply arriving from inside that notification must find both already published, and
			// the webview must never see an `anchorTs` pointing at a row it does not have yet.
			this.publish(message, "awaiting_approval");
			this.deps.log?.(`awaiting tool approval: tool=${request.toolName}`);
		});
	};

	/** The `askQuestion` capability: a free-form prompt with optional suggested options. */
	readonly askQuestion = (question: string, options?: string[]): Promise<string> => {
		const message: HostClineMessage = {
			ts: this.nextTs(),
			type: "ask",
			ask: "followup",
			text: JSON.stringify({ question, ...(options?.length ? { options } : {}) }),
			partial: false,
		};

		return new Promise<string>((resolve, reject) => {
			this.pending = { kind: "question", messageTs: message.ts, resolve, reject };
			this.publish(message, "awaiting_followup");
			this.deps.log?.("awaiting user answer");
		});
	};

	/** The ts of the ask row the footer should anchor to, if any. */
	pendingAskTs(): number | undefined {
		return this.pending?.messageTs;
	}

	hasPending(): boolean {
		return this.pending !== undefined;
	}

	/**
	 * Route a webview `askResponse`. Returns true when it settled the pending ask; false means
	 * nothing was pending, or the reply was a typed chat message and the caller should treat the
	 * text as ordinary input.
	 */
	resolvePending(responseType: string | undefined, text?: string): boolean {
		const pending = this.pending;
		if (!pending) {
			return false;
		}

		// A question is answered by whatever the user types or picks — there is no Approve
		// button to wait for. Only tool approvals stay open on a typed message.
		if (pending.kind === "question") {
			this.pending = undefined;
			pending.resolve(text ?? "");
			this.deps.tracker.turnStarted();
			this.deps.log?.("answered pending question");
			return true;
		}

		// A typed message is not an approval decision: keep the prompt open (still anchored to
		// its row) and let the caller queue the text as a follow-up.
		if (responseType === "messageResponse") {
			this.deps.tracker.setPhase("awaiting_approval", pending.messageTs);
			this.deps.log?.("leaving pending approval open; routing message as follow-up");
			return false;
		}

		this.pending = undefined;

		const approved = responseType === "yesButtonClicked";
		if (!approved && text?.trim()) {
			this.append({ ts: this.nextTs(), type: "say", say: "user_feedback", text, partial: false });
		}
		// Approved or denied, the agent resumes; the SDK drives the next phase from there.
		this.deps.tracker.turnStarted();
		this.deps.log?.(`resolving tool approval: approved=${approved} tool=${pending.toolName}`);
		pending.resolve(approved ? { approved: true } : { approved: false, reason: denialReason(pending.toolName, text) });
		return true;
	}

	/**
	 * Settle anything outstanding when a task is cancelled or cleared. Without this the agent
	 * loop stays blocked on a prompt the user can no longer see.
	 */
	cancelPending(reason: string): void {
		const pending = this.pending;
		if (!pending) {
			return;
		}
		this.pending = undefined;
		if (pending.kind === "approval") {
			pending.resolve({ approved: false, reason });
		} else {
			pending.reject(new Error(reason));
		}
		this.deps.log?.(`cancelled pending ${pending.kind}`);
	}

	private append(message: HostClineMessage): void {
		this.deps.store.patch({ clineMessages: [...this.deps.store.get().clineMessages, message] });
	}

	/** Publish the ask row together with its phase as a single webview snapshot. */
	private publish(message: HostClineMessage, phase: "awaiting_approval" | "awaiting_followup"): void {
		const turnState = this.deps.tracker.plan(phase, message.ts);
		this.deps.store.patch({ clineMessages: [...this.deps.store.get().clineMessages, message], turnState });
	}

	/** Unique and strictly increasing: the webview merges rows by `ts` identity. */
	private nextTs(): number {
		const existing = this.deps.store.get().clineMessages as Array<{ ts?: unknown }>;
		const tailTs = existing.length > 0 ? Number(existing[existing.length - 1]?.ts ?? 0) : 0;
		this.lastTs = Math.max(Date.now(), tailTs + 1, this.lastTs + 1);
		return this.lastTs;
	}
}
