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
import { buildToolRow, isUserInteractionTool } from "./tool-row";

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
	/**
	 * Ship live streamed rows down the wire before an ask row is patched into the store. The webview
	 * pins a row where it first arrives and never moves it, so a card that reached the screen before
	 * a streamed row would keep that row below it for the conversation. The runtime that owns the
	 * partial stream supplies this; the agent adapter also attaches its own via `attachStreamFlush`,
	 * since it is built after the coordinator.
	 */
	flushStream?: () => void;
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
	/**
	 * Approval cards the user already answered: tool call id -> the card's row id, kept so the transcript
	 * row for that call can take it over (`toolRowLifecycle`, wired in `cline-core-adapter`). Removing a
	 * row from host state cannot remove it from the screen — same-epoch webview merges never truncate — so
	 * without this an answered prompt sits under its own replacement forever. Bounded because a card whose
	 * turn was aborted before its tool call persisted will never be claimed.
	 */
	private readonly retiredCards = new Map<string, number>();
	/**
	 * Calls the user declined. Their error result carries the denial reason back to the model, and the
	 * projection skips a row for it: the command row already reads "Skipped" and the feedback bubble says
	 * why, so an extra row would be a third copy of one sentence.
	 */
	private readonly deniedCalls = new Set<string>();
	/** The runtime's partial-stream flush, from deps or attached later by the agent adapter. */
	private streamFlush: (() => void) | undefined;

	constructor(private readonly deps: AskCoordinatorDeps) {
		this.streamFlush = deps.flushStream;
	}

	/**
	 * Take the runtime's partial-stream flush. The stream lives in the agent adapter, which is built
	 * after this coordinator, so it attaches itself rather than being injected at construction — the
	 * same late binding `TurnTracker.onPhase` uses.
	 */
	attachStreamFlush(flush: () => void): void {
		this.streamFlush = flush;
	}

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

		// Asking permission to ask the user a question is a prompt about a prompt. The executor publishes
		// the question itself, so gating it put an Approve/Reject card in front of the thing the user was
		// supposed to read — two cards to get through, and the first one said nothing useful.
		if (isUserInteractionTool(request.toolName)) {
			this.deps.log?.(`passing through the user's own prompt tool: ${request.toolName}`);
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

	/** The tool call whose approval card is on screen awaiting the user. */
	pendingToolCallId(): string | undefined {
		return this.pending?.kind === "approval" ? this.pending.toolCallId : undefined;
	}

	/**
	 * Give a resolved approval card's row id to the transcript row for the same call, once.
	 *
	 * The projection asks here so the answered card is replaced in place instead of being left on screen
	 * under the row that stands for what the user decided.
	 */
	claimRetiredRow(toolCallId: string): number | undefined {
		const ts = this.retiredCards.get(toolCallId);
		if (ts === undefined) {
			return undefined;
		}
		this.retiredCards.delete(toolCallId);
		return ts;
	}

	/** True when the user pressed Reject on this call, so its error result should not become a row. */
	wasDenied(toolCallId: string): boolean {
		return this.deniedCalls.has(toolCallId);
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
			// …and only while the footer still says an answer is owed. The runtime can move on without
			// this promise — a turn that ended, a session closed while the app sat in the background — and
			// then the prompt owns nothing: consuming the next message as its "answer" resolves a promise
			// nobody awaits, so the text reaches neither the model nor the transcript, and the conversation
			// reads as having stopped listening. The phase is what the user was shown; if it no longer says
			// awaiting_followup, this is a follow-up, and it goes to the agent.
			const phase = this.deps.tracker.current();
			if (phase !== undefined && phase !== "awaiting_followup") {
				this.pending = undefined;
				this.retireStaleQuestion(pending.messageTs);
				this.deps.log?.(`dropping a question nothing is waiting on (footer says "${phase}")`);
				return false;
			}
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
		// The ask row has done its job: the transcript's own row for this call replaces it, taking the
		// card's id so the webview updates that row rather than appending a second one under a dead prompt.
		this.dropRow(pending.messageTs);
		this.retainCard(pending.toolCallId, pending.messageTs);
		if (!approved) {
			this.retainDenial(pending.toolCallId);
		}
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
			// The card stays on screen — the user should still see what was asked — and every caller pairs a
			// cancel with a conversation reset, so it cannot end up duplicated beside a later transcript row.
			pending.resolve({ approved: false, reason });
		} else {
			pending.reject(new Error(reason));
		}
		this.deps.log?.(`cancelled pending ${pending.kind}`);
	}

	/** Drop host-owned rows too; a new task must not inherit the last one's prompts and answers. */
	clearRows(): void {
		this.rows.length = 0;
		this.retiredCards.clear();
		this.deniedCalls.clear();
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

	/**
	 * Retag an unanswered question into an ordinary bubble.
	 *
	 * A row only leaves the screen by being retagged or adopted — the webview merges same-epoch
	 * transcripts and never truncates — so a question whose prompt died has to say something true in
	 * place. Left as an `ask` it keeps advertising an input affordance nothing can satisfy, which is
	 * the other half of why a conversation looks stuck: the card says answer me, and answering it
	 * does nothing.
	 */
	private retireStaleQuestion(ts: number): void {
		const row = this.messages().find((candidate) => candidate.ts === ts);
		const raw = typeof row?.text === "string" ? row.text : "";
		let text = raw;
		try {
			const parsed = JSON.parse(raw) as { question?: string };
			if (typeof parsed.question === "string" && parsed.question.length > 0) {
				text = parsed.question;
			}
		} catch {
			// Not the JSON envelope: keep whatever text the row already carried.
		}
		this.replaceRow(ts, { ts, type: "say", say: "text", text, partial: false });
	}

	/** Keep an answered card's id available for the transcript row that replaces it; newest entries win. */
	private retainCard(toolCallId: string | undefined, ts: number): void {
		if (!toolCallId) {
			return;
		}
		this.retiredCards.set(toolCallId, ts);
		while (this.retiredCards.size > 32) {
			const oldest = this.retiredCards.keys().next();
			if (oldest.done === true) {
				break;
			}
			this.retiredCards.delete(oldest.value);
		}
	}

	/** Remember a refusal for as long as the transcript row it produced could be re-projected. */
	private retainDenial(toolCallId: string | undefined): void {
		if (!toolCallId) {
			return;
		}
		this.deniedCalls.add(toolCallId);
		while (this.deniedCalls.size > 64) {
			const oldest = this.deniedCalls.values().next();
			if (oldest.done === true) {
				break;
			}
			this.deniedCalls.delete(oldest.value);
		}
	}

	/** Publish the ask row together with its phase as a single webview snapshot. */
	private publish(message: HostClineMessage, phase: "awaiting_approval" | "awaiting_followup"): void {
		// Before the card, never after: a streamed row that first arrives after the card is pinned
		// below it for the conversation, because the webview never moves a placed row.
		this.streamFlush?.();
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
