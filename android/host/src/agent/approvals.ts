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
import { buildToolRow } from "./tool-row";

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

export interface AskCoordinatorDeps {
	store: HostStateStore;
	tracker: TurnTracker;
	log?: (message: string) => void;
	/**
	 * The AutoApproveBar's answer for a tool, read at the moment the call is made. When it says yes the
	 * call runs without ever reaching the screen — no ask row, no phase change, nothing to tap.
	 *
	 * Optional because a host with no auto-approval UI can leave prompts unconditional; see
	 * `agent/auto-approve.ts` for the settings-backed implementation.
	 */
	shouldAutoApprove?: (toolName: string) => boolean;
	/**
	 * The workspace root tool rows are displayed against, so a prompt about
	 * `/data/data/com.termux/files/home/proj/src/a.ts` reads as `src/a.ts`. Read per prompt rather than captured at
	 * construction: the profile can change between turns, and a stale root would shorten nothing.
	 */
	getCwd?: () => string | undefined;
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

/** Row shapes live in `tool-row.ts` so approval rows and transcript rows cannot drift. */
export { parseMcpToolName } from "./tool-row";

/** The ask row for a pending tool approval, shaped the way the webview renders it. */
export function buildToolApprovalAskMessage(
	toolName: string,
	input: unknown,
	ts: number,
	cwd?: string,
): HostClineMessage {
	return buildToolRow(toolName, input, ts, "ask", cwd);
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
	/**
	 * Rows this host appended that a transcript refresh must not drop. The agent's transcript is the
	 * webview's message list, and refreshing it replaces the array wholesale — which would erase a
	 * pending approval prompt out from under the user, or an answer they just typed.
	 */
	private readonly rows: HostClineMessage[] = [];

	constructor(private readonly deps: AskCoordinatorDeps) {}

	/** Rows the host owns; the adapter appends these after the projected transcript. */
	hostRows(): readonly HostClineMessage[] {
		return this.rows;
	}

	/** Bound so it can be handed straight to `ClineCore` as the `requestToolApproval` capability. */
	readonly requestToolApproval = (request: HostToolApprovalRequest): Promise<HostToolApprovalResult> => {
		if (request?.policy?.autoApprove === true) {
			this.deps.log?.(`auto-approving tool: ${request.toolName}`);
			return Promise.resolve({ approved: true });
		}

		// The user's toggles decide next, per call rather than per session: a policy is fixed at start, so
		// this is the only place a settings change mid-conversation can take effect. Nothing is published
		// when it says yes — an approval card for something already agreed to is noise the desktop does not
		// make either.
		if (this.deps.shouldAutoApprove?.(request.toolName)) {
			this.deps.log?.(`auto-approved by settings: ${request.toolName}`);
			return Promise.resolve({ approved: true });
		}

		const message = buildToolApprovalAskMessage(request.toolName, request.input, this.nextTs(), this.deps.getCwd?.());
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
			const answer = text ?? "";
			// The answer never becomes a transcript row of its own — it reaches the model as a tool
			// result — so the ask row is retagged into the user's reply and stays visible.
			this.replaceRow(pending.messageTs, {
				ts: pending.messageTs,
				type: "say",
				say: "user_feedback",
				text: answer,
				partial: false,
			});
			pending.resolve(answer);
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
		// The ask row has done its job: an approved call gets a transcript row of its own, and a
		// rejection is carried by the feedback row below plus whatever the model says next.
		this.dropRow(pending.messageTs);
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

	/** Drop host-owned rows too; a new task must not inherit the last one's prompts and answers. */
	clearRows(): void {
		this.rows.length = 0;
	}

	private messages(): HostClineMessage[] {
		return this.deps.store.get().clineMessages as HostClineMessage[];
	}

	private patchMessages(messages: readonly HostClineMessage[]): void {
		this.deps.store.patch({ clineMessages: [...messages] });
	}

	/** A row the host owns and a transcript refresh must keep (feedback, an answered question). */
	private append(message: HostClineMessage): void {
		this.rows.push(message);
		this.patchMessages([...this.messages(), message]);
	}

	private replaceRow(ts: number, replacement: HostClineMessage): void {
		const at = this.rows.findIndex((row) => row.ts === ts);
		if (at >= 0) {
			this.rows[at] = replacement;
		} else {
			this.rows.push(replacement);
		}
		this.patchMessages(this.messages().map((row) => (row.ts === ts ? replacement : row)));
	}

	private dropRow(ts: number): void {
		const at = this.rows.findIndex((row) => row.ts === ts);
		if (at >= 0) {
			this.rows.splice(at, 1);
		}
		this.patchMessages(this.messages().filter((row) => row.ts !== ts));
	}

	/** Publish the ask row together with its phase as a single webview snapshot. */
	private publish(message: HostClineMessage, phase: "awaiting_approval" | "awaiting_followup"): void {
		const turnState = this.deps.tracker.plan(phase, message.ts);
		this.rows.push(message);
		this.deps.store.patch({ clineMessages: [...this.messages(), message], turnState });
	}

	/** Unique and strictly increasing: the webview merges rows by `ts` identity. */
	private nextTs(): number {
		const existing = this.deps.store.get().clineMessages as Array<{ ts?: unknown }>;
		const tailTs = existing.length > 0 ? Number(existing[existing.length - 1]?.ts ?? 0) : 0;
		this.lastTs = Math.max(Date.now(), tailTs + 1, this.lastTs + 1);
		return this.lastTs;
	}
}
