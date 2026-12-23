/**
 * `TaskService` handlers: the chat input's entry points.
 *
 * Shapes verified against proto/cline/task.proto — `newTask` takes `NewTaskRequest` and
 * returns `String` (the session id), `cancelTask`/`clearTask` take `EmptyRequest`, and
 * `askResponse` takes `AskResponseRequest`.
 */

import { ClineProviderBlockedError, NoAgentError, type AgentClient } from "../../agent/agent-client";
import type { AskCoordinator } from "../../agent/approvals";
import { isPendingAskPhase, type TurnTracker } from "../../agent/turn-tracker";
import type { HostStateStore } from "../host-state";
import type { RpcRouter } from "../router";

export interface TaskServiceDeps {
	store: HostStateStore;
	tracker: TurnTracker;
	/** Null until an agent is attached; task RPCs then fail with a clear message. */
	getAgent: () => AgentClient | null;
	/** Pending approval/ask prompts, if the host enabled interactive approvals. */
	interactions?: AskCoordinator | undefined;
	/**
	 * Called whenever the session on screen changes (started, adopted mid-turn, cleared).
	 *
	 * The history service listens so its list and the conversation being lived in cannot drift apart — a
	 * finished task that never appears in history reads as a task that was never saved.
	 */
	onSessionChange?: (sessionId: string | null) => void;
	/**
	 * A stored conversation the user opened from history, if that is what is on screen.
	 *
	 * Opening a saved task reads its transcript; the session behind it was stopped when its turn ended, so there is
	 * nothing live to send into. A follow-up then continues that conversation — `AgentClient.continueStoredSession`
	 * restarts it under its own id with its stored messages — rather than dropping the message on the floor, which is
	 * what made a chat opened from history look dead: the webview swallows a rejected send and restores the draft.
	 */
	openedSessionId?: () => string | null;
	/**
	 * Where each message actually went: which session a follow-up landed in, or why it could not.
	 * A rejected send is invisible to the user — the webview rolls its optimistic state back and
	 * says nothing — so this is the only record of what the host did with the text, and the only way
	 to tell "the session was gone" from "the composer never sent anything" after the fact.
	 */
	log?: (message: string) => void;
}

export class TaskService {
	private sessionId: string | null = null;

	constructor(private readonly deps: TaskServiceDeps) {}

	currentSessionId(): string | null {
		return this.sessionId;
	}

	/**
	 * The session to route this RPC into, adopting the id the agent learned from its first event.
	 *
	 * `newTask` only returns once the turn has ended, so `this.sessionId` lags the running session by a
	 * whole reply. Every message typed during or right after that reply used to hit the `!this.sessionId`
	 * guard and come back as "no active session" — which the webview swallows, so the send looked like
	 * nothing at all happened.
	 *
	 * The agent's own id wins whenever it has one, because the cache can name a conversation that no
	 * longer exists: `newTask` stores the id of the turn that just ended and keeps it until the next one
	 * resolves, so through a *second* task's first turn the cache still points at the first. `core.abort`
	 * answers an id the runtime does not hold with a silent no-op, which made Cancel move the footer and
	 * leave the run going. Reading the live id first is also what the port asks for — `currentSessionId`
	 * exists precisely for "the id mid-turn, before `startTask` resolves".
	 */
	private resolveSessionId(agent: AgentClient): string | null {
		const live = agent.currentSessionId?.() ?? null;
		if (live) {
			if (live !== this.sessionId) {
				this.sessionId = live;
				this.deps.onSessionChange?.(live);
			}
			return live;
		}
		return this.sessionId;
	}

	/** `NewTaskRequest` as JSON (camelCase). */
	async newTask(request: { text?: string; images?: string[]; files?: string[]; executionTarget?: string }): Promise<{ value: string }> {
		const text = request?.text?.trim();
		if (!text) {
			throw new Error("newTask requires non-empty text");
		}
		if (request.executionTarget === "cloud") {
			// Better an explicit refusal than silently running locally what the user asked to run in the cloud.
			throw new Error("Cloud execution is not available on this host");
		}
		const agent = this.deps.getAgent();
		if (!agent) {
			throw new NoAgentError("TaskService.newTask");
		}

		// Settle anything the conversation being left behind is still waiting on, before its session is
		// stopped. The agent loop blocks on an unanswered approval/question, and stopping that session does
		// not finish until the prompt settles — while `startTask` stops it first. Without this, starting a
		// new task over a pending ask cleared the transcript and then never sent anything: a blank chat with
		// no request in flight and nothing on screen to explain it. `cancelTask`/`clearTask` already settle
		// prompts for exactly this reason.
		this.deps.interactions?.cancelPending("A new task was started before this request was answered.");
		// …and drop the rows those prompts put on screen. Host-owned rows (an approval card, an answered
		// question, rejection feedback) are appended after the transcript by the adapter, so a settled card
		// from the conversation being left behind would otherwise reappear at the end of the new one.
		this.deps.interactions?.clearRows();

		// Raise the fence *before* the session starts, not after it returns. `core.start()` resolves only
		// once the turn ends, and the adapter publishes rows throughout it: bumping afterwards wiped the
		// reply that had just landed (a finished chat went blank), and any row that arrived during the
		// start merged into the previous conversation — which same-epoch webview merges can never undo.
		// The trade-off matches the desktop, where New Task clears before sending: a turn that fails to
		// start leaves an empty transcript rather than the old conversation.
		//
		// …and drop the id that goes with it. `startTask` does not resolve until its turn ends, so the
		// previous conversation's id would otherwise sit in the cache through the whole warm-up: a Cancel
		// pressed in that window would be handed a non-empty id, the adapter would abort it instead of
		// holding the intent, and the new session would start unopposed. An empty id is what makes the
		// adapter remember the cancel and fire it on the first envelope.
		this.sessionId = null;
		this.deps.store.beginTranscript({ clineMessages: [], queuedPrompts: [] });
		this.deps.tracker.turnStarted();
		try {
			const sessionId = await agent.startTask({
				text,
				...(request.images?.length ? { images: request.images } : {}),
				...(request.files?.length ? { files: request.files } : {}),
			});
			if (!sessionId) {
				// Cancelled while the task was still warming up — before there was a session to abort. Nothing
				// reached the runtime, so there is nothing to resume either; the adapter already put the phase
				// back to idle. Say so, or the composer comes back with no explanation at all.
				this.noteInTranscript("Cancelled before the task started — nothing was sent.");
				return { value: "" };
			}

			this.sessionId = sessionId;
			// The turn just ended, which is when its record lands in the session store — so this is the
			// moment history gains an entry. Nothing else tells the user their conversation was saved.
			this.deps.onSessionChange?.(sessionId);
			return { value: sessionId };
		} catch (error) {
			// The wind-down gate refused the start. The adapter already put the prompt and the
			// guidance row on screen, so settle the phase and end the RPC the way the cancel path
			// does — a rejection would land in a webview that swallows it, and a generic "nothing
			// was sent" note would sit beside a row that explains everything.
			if (error instanceof ClineProviderBlockedError) {
				this.deps.tracker.turnFailed();
				return { value: "" };
			}
			this.deps.tracker.turnFailed();
			throw error;
		}
	}

	/**
	 * `EditMessageAndRegenerateRequest`: edit a past user message, drop everything after it, and
	 * regenerate from the edited text — the message editor's "Reset Chat" button.
	 *
	 * The desktop's counterpart (`SdkController.performEditMessageAndRegenerate`) maps the edited
	 * display row to the canonical history by ordinal and restarts the session seeded with everything
	 * before it. Here the agent owns that rebuild (`AgentClient.editAndRegenerate`); this side finds
	 * the row, counts the ordinal the same way the desktop does, settles the conversation being left,
	 * and raises the transcript fence first — the webview merges same-epoch transcripts and never
	 * truncates, so without a new epoch the rows after the edited message would stay on screen forever.
	 */
	async editMessageAndRegenerate(request: {
		messageTs?: number | string;
		text?: string;
		images?: string[];
		files?: string[];
		restoreWorkspace?: boolean;
	}): Promise<Record<string, never>> {
		const editedText = request?.text?.trim() ?? "";
		const images = request?.images ?? [];
		const files = request?.files ?? [];
		if (!editedText && images.length === 0 && files.length === 0) {
			throw new Error("Edited message cannot be empty");
		}
		if (request.restoreWorkspace) {
			// This host does not maintain the extension's shadow-git checkpoints, so there is no
			// workspace state to restore for a past message — the desktop's own sentence for a message
			// without a checkpoint. (The editor's "Reset Code" button is already disabled by that
			// absence, so this is the backstop for any other caller asking for the same thing.)
			throw new Error("No workspace checkpoint is available for this message");
		}
		const agent = this.deps.getAgent();
		if (!agent) {
			throw new NoAgentError("TaskService.editMessageAndRegenerate");
		}
		if (!agent.editAndRegenerate) {
			// The SDK adapter implements this; an agent without the method gets a sentence rather than
			// a silent no-op that would look like a successful edit.
			throw new Error("This build cannot edit and regenerate: the attached agent exposes no edit support.");
		}

		// The row the editor pointed at. The generated client's `toJSON` rounds the int64 `messageTs`
		// to a number, but proto JSON also permits the string spelling — normalize both, and compare
		// the way the transcript's timestamps are already read.
		const messageTs = Number(request?.messageTs);
		if (!Number.isFinite(messageTs)) {
			throw new Error("editMessageAndRegenerate requires a message timestamp");
		}
		const rows = this.deps.store.get().clineMessages as Array<Record<string, unknown>>;
		const isUserRow = (row: Record<string, unknown> | undefined): boolean =>
			row?.type === "say" && (row.say === "task" || row.say === "user_feedback");
		const targetIndex = rows.findIndex((row) => Number(row?.ts) === messageTs);
		if (targetIndex === -1) {
			throw new Error("Message to edit was not found");
		}
		if (!isUserRow(rows[targetIndex])) {
			throw new Error("Only user messages can be edited");
		}
		// The ordinal the canonical-history mapping counts in: visible user messages up to and
		// including the edited one — the same count the desktop takes over `clineMessages`. Synthetic
		// prompts are already absent from the projected transcript, so they cannot shift it.
		const userOrdinal = rows.slice(0, targetIndex + 1).filter(isUserRow).length;

		// The conversation to rebuild. A stored conversation opened from history wins over the agent's
		// current id: it is what is on screen, and the adapter's live session can still name the
		// *previous* conversation in that case (same precedence as `askResponse`).
		const source = this.deps.openedSessionId?.() ?? this.resolveSessionId(agent);
		if (!source) {
			throw new Error("Cannot edit a message with no conversation to regenerate from");
		}

		// The wind-down gate before anything is touched: the fence below is what would drop the
		// rows after the edited message, and a blocked edit must leave the conversation — and its
		// transcript — exactly as it is, with the guidance row under it.
		const gate = agent.checkProviderGate?.();
		if (gate?.blocked) {
			this.deps.tracker.turnFailed();
			this.noteInTranscript(gate.message);
			return {};
		}

		// Settle whatever the conversation being left is still waiting on before its session is stopped
		// — the agent loop blocks on an unanswered approval or question, and stopping the session does
		// not complete until the prompts are settled — and drop the rows those prompts put on screen:
		// they belong to the conversation being rebuilt.
		this.deps.interactions?.cancelPending("Superseded by an edited message");
		this.deps.interactions?.clearRows();

		this.sessionId = null;
		// Raise the fence before the rebuild: everything on screen belongs to the conversation being
		// rewritten, and the webview will never remove a row on its own. The fence carries the kept
		// prefix rather than an empty list: an empty snapshot resets the webview's transcript to
		// nothing, and with no rows left the chat renders the welcome screen until the rebuild's
		// first publish lands — the redirect an edit used to flash. The prefix rows keep their
		// identity across the rebuild (the adapter re-projects them against the same canonical
		// message ids), so the rebuild's first snapshot upserts them in place instead of stacking a
		// second copy; the dropped rows are still gone at the fence, and a straggler from the
		// replaced session is dropped by the adapter's session guard, not by this list. An edit of
		// the very first message has no prefix, and there the empty fence — and its brief welcome
		// flash — is unavoidable: keeping the old task row would strand a twin beneath the rebuilt one.
		const keptPrefix = (this.deps.store.get().clineMessages as Array<Record<string, unknown>>).slice(
			0,
			targetIndex,
		);
		this.deps.store.beginTranscript({ clineMessages: keptPrefix, queuedPrompts: [] });
		this.deps.tracker.turnStarted();
		try {
			const sessionId = await agent.editAndRegenerate({
				sessionId: source,
				userOrdinal,
				text: editedText,
				...(images.length ? { images } : {}),
				...(files.length ? { files } : {}),
			});
			this.sessionId = sessionId;
			// The rebuilt conversation is a new session: history gains an entry for it, and the screen
			// stops being "a stored conversation being read".
			this.deps.onSessionChange?.(sessionId);
			this.deps.log?.(`edited message ${messageTs} (ordinal ${userOrdinal}); regenerated as session ${sessionId}`);
			return {};
		} catch (error) {
			this.deps.tracker.turnFailed();
			// The wind-down gate refused the edit. The adapter's guidance row already says why; the
			// generic "could not be edited" note would sit under it saying less.
			if (error instanceof ClineProviderBlockedError) {
				return {};
			}
			// The transcript was already fenced for the rebuild, so a failure here would otherwise
			// leave a blank chat with nothing but an editor error. Say the reason in the transcript —
			// the webview swallows the rejected RPC's details.
			this.noteInTranscript(
				`That message could not be edited: ${error instanceof Error ? error.message : String(error)}`,
			);
			throw error;
		}
	}

	async cancelTask(): Promise<Record<string, never>> {
		// Settle a pending prompt first: the agent loop is blocked on it, and after cancel the
		// user can no longer answer it.
		this.deps.interactions?.cancelPending("The task was cancelled before this request was answered.");
		const agent = this.deps.getAgent();
		const session = agent ? this.resolveSessionId(agent) : null;
		let failure: string | undefined;
		if (agent) {
			// Hand the cancel to the agent even with no id yet. During a task's first seconds `core.start()`
			// has not resolved and there is nothing abortable, so the adapter holds the intent and aborts as
			// soon as an event reveals the id. Skipping the call here meant Cancel pressed early stopped
			// nothing: the run carried on behind a footer that already said Resume Task, and its own events
			// then overwrote that phase (Thinking…, then the turn's end).
			try {
				await agent.abortTask(session ?? "");
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
				this.deps.log?.(`cancelTask: aborting ${session ?? "(no id yet)"} failed: ${failure}`);
			}
		}
		// The footer moves off Cancel whether or not the abort landed. A rejection here is swallowed by the
		// page — its `finally` re-enables the buttons and nothing else is said — so letting it escape left
		// the phase on `streaming`: a Cancel button over a turn nobody could stop, and every later tap
		// refused the same way. Settle it, and put the reason where the user can read it.
		this.deps.tracker.turnAborted();
		if (failure !== undefined) {
			this.noteInTranscript(`Cancel could not reach the running task: ${failure}`);
		}

		return {};
	}

	async clearTask(): Promise<Record<string, never>> {
		this.deps.interactions?.cancelPending("The task was cleared before this request was answered.");
		const agent = this.deps.getAgent();
		const session = agent ? this.resolveSessionId(agent) : null;
		if (agent && session) {
			await agent.stopTask(session);
		}
		this.sessionId = null;
		this.deps.onSessionChange?.(null);
		// A fence bump, not just an empty list: the webview merges same-epoch transcripts and never
		// truncates, so without a new epoch the cleared conversation stays on screen.
		this.deps.store.beginTranscript({ clineMessages: [], queuedPrompts: [] });
		this.deps.interactions?.clearRows();
		this.deps.tracker.idle();
		return {};
	}

	/** `AskResponseRequest`: an approval button or a typed answer to a pending ask. */
	async askResponse(request: { responseType?: string; text?: string; images?: string[]; files?: string[] }): Promise<Record<string, never>> {
		const responseType = request?.responseType;
		const text = request?.text;
		// The follow-up's attachments in the shape the agent port takes, omitted when empty the way
		// the request itself leaves them out. The row the agent puts on screen carries them, which is
		// what confirms the page's optimistic copy of this submission.
		const attachments = {
			...(request.images?.length ? { images: request.images } : {}),
			...(request.files?.length ? { files: request.files } : {}),
		};

		// An approval/question in flight owns the reply. `resolvePending` returns false for a
		// typed message (the prompt stays open) so its text still falls through to the agent as
		// an ordinary follow-up, matching how the extension routes queued messages.
		const settled = this.deps.interactions?.resolvePending(responseType, text) ?? false;
		if (settled) {
			return {};
		}

		const agent = this.deps.getAgent();
		if (!agent) {
			throw new NoAgentError("TaskService.askResponse");
		}
		const session = this.resolveSessionId(agent);
		if (!session) {
			const stored = this.deps.openedSessionId?.();
			// A conversation opened from history has no live session: reading it does not load it, and its session was
			// stopped when its turn ended. Continuing it under its own id is what the runtime's resume start exists
			// for, and it puts the message in the chat the user is actually looking at.
			if (stored && agent.continueStoredSession && text?.trim()) {
				this.deps.tracker.turnStarted();
				try {
					const continued = await agent.continueStoredSession(stored, text, attachments);
					this.sessionId = continued;
					this.deps.onSessionChange?.(continued);
				} catch (error) {
					this.deps.tracker.turnFailed();
					// The wind-down gate refused the resume. The adapter's guidance row already says
					// why, and "starting a new task is the way forward" would be wrong — a new task
					// is gated the same way.
					if (error instanceof ClineProviderBlockedError) {
						return {};
					}
					this.noteInTranscript(
						`That conversation could not be reopened: ${error instanceof Error ? error.message : String(error)} ` +
							"— starting a new task is the way forward from here.",
					);
					throw error;
				}
				return {};
			}
			// Fail visibly. A rejected ask response is swallowed by the webview (it only rolls its
			// optimistic state back), so without a phase change the user just watches their message sit
			// in the composer with nothing said about why.
			this.deps.tracker.turnFailed();
			if (stored) {
				this.noteInTranscript(
					"This conversation could not be continued — starting a new task is the way forward from here.",
				);
			}
			throw new Error(`Cannot respond to an ask (${responseType ?? "unknown"}) with no active session`);
		}
		// Any answer hands the turn back to the agent, streaming or not; the adapter sets
		// awaiting_approval/awaiting_followup again when the next ask arrives. A message typed while the
		// agent is still working is queued by the runtime and drained when that turn ends.
		//
		// Stamp the phase *before* the await, not after it: `core.send` runs an interactive turn to
		// completion before resolving (`runTurn` → `completeInteractiveTurn`), so stamping afterwards wrote
		// `streaming` over the `completed` phase that turn's own `status: idle` had just set — and nothing
		// flipped it back. The footer sat on Thinking… + Cancel beneath a reply that had already finished.
		// A prompt still open on screen keeps its footer; its text routes as a follow-up either way.
		if (!isPendingAskPhase(this.deps.tracker.current())) {
			this.deps.tracker.turnStarted();
		}
		try {
			await agent.sendInput(session, text ?? "", attachments);
			this.deps.log?.(`follow-up handed to session ${session}`);
			return {};
		} catch (error) {
			// A session can die with its conversation still on screen: the app sat in the background and
			// Android reclaimed it, or the runtime closed the session along with its turn. Nothing tells the
			// page, so the footer keeps offering a composer pointed at a session that is gone, and every
			// message typed into it comes back as this error. The text still belongs to that conversation,
			// and reopening it under its own id is what makes the send work — exactly what the user was doing
			// by hand when they closed the chat and opened it again, since opening a stored task is what sets
			// `openedSessionId`. Without this the rejection lands in a webview that swallows it: draft back in
			// the box, footer flipped to error, and no reason ever said out loud.
			const reason = error instanceof Error ? error.message : String(error);
			this.deps.log?.(`session ${session} refused input (${reason}); reopening its conversation`);
			this.sessionId = null;
			const reopened = await this.reopenAndSend(
				agent,
				[session, this.deps.openedSessionId?.()],
				text ?? "",
				attachments,
			);
			if (reopened) {
				return {};
			}
			this.deps.tracker.turnFailed();
			throw error;
		}
	}

	/**
	 * Send `text` by reopening one of these stored conversations, trying each id once.
	 *
	 * Only attempted when there is text to carry: an approval button press has no message, and
	 * restarting a conversation to deliver nothing would run the agent over old ground. Ids are
	 * deduped and empties skipped, so a caller can hand over "the session I just tried, then
	 * whatever was opened from history" without checking either. Returns the id the message landed
	 * in, or null when nothing reopened — the caller turns that into the failure the user can see.
	 */
	private async reopenAndSend(
		agent: AgentClient,
		candidates: Array<string | null | undefined>,
		text: string,
		attachments?: { images?: string[]; files?: string[] },
	): Promise<string | null> {
		if (!text.trim() || !agent.continueStoredSession) {
			return null;
		}
		// Reopening costs a hydration from disk plus a whole turn before anything streams, and this path can be entered
		// from an ask phase — `respondToAsk` stamps the turn only when the footer was not already waiting on a card. A
		// waiting phase keeps the process alive but lets the CPU go, which is right for a human who owes input and wrong
		// for work the runtime is doing by itself: minimized, the hydration stalls on a suspended socket. So claim the
		// turn for as long as this runs. A caller whose candidates all fail releases it again (`turnFailed`), and a
		// successful reopen hands off to the resumed session's own phase reports.
		const phase = this.deps.tracker.current();
		if (phase !== "streaming") {
			this.deps.tracker.turnStarted();
		}
		const tried = new Set<string>();
		for (const candidate of candidates) {
			if (!candidate || tried.has(candidate)) {
				continue;
			}
			tried.add(candidate);
			try {
				const continued = await agent.continueStoredSession(candidate, text, attachments);
				this.sessionId = continued;
				this.deps.onSessionChange?.(continued);
				this.deps.log?.(`follow-up reopened conversation ${continued}`);
				return continued;
			} catch (reopenError) {
				this.deps.log?.(
					`reopening ${candidate} failed: `
					+ `${reopenError instanceof Error ? reopenError.message : String(reopenError)}`,
				);
			}
		}
		return null;
	}
	/**
	 * Put a line in the transcript, at the current fence.
	 *
	 * The webview swallows a rejected RPC — the draft comes back and nothing is said — so anything the user
	 * needs to know has to arrive as a message. An `error` row is what the desktop uses for this.
	 */
	private noteInTranscript(text: string): void {
		const rows = this.deps.store.get().clineMessages as unknown[];
		this.deps.store.patch({
			clineMessages: [...rows, { ts: Date.now(), type: "say", say: "error", text, partial: false }],
		});
	}


}

export function registerTaskService(router: RpcRouter, deps: TaskServiceDeps): TaskService {
	const service = new TaskService(deps);

	router.registerUnary("TaskService", "newTask", (message) => service.newTask(message));
	router.registerUnary("TaskService", "editMessageAndRegenerate", (message) => service.editMessageAndRegenerate(message));
	router.registerUnary("TaskService", "cancelTask", () => service.cancelTask());
	router.registerUnary("TaskService", "clearTask", () => service.clearTask());
	router.registerUnary("TaskService", "askResponse", (message) => service.askResponse(message));

	return service;
}
