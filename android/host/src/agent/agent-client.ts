/**
 * The agent boundary the host depends on.
 *
 * `AgentClient` is a port: the only implementation that imports `@cline/core` lives in
 * `cline-core-adapter.ts` (excluded from tsconfig until the SDK dependency is wired into
 * this package), so everything else — including the RPC services and the whole test suite
 * — runs without the SDK installed.
 *
 * The event shapes below are a structural subset of `CoreSessionEvent`
 * (`sdk/packages/core/src/types/events.ts`). Only the variants the host can act on today
 * are declared; the SDK's wider union stays assignable to it.
 */

import type { HostClineMessage } from "./display-mapping";
import type { HostSessionHistoryRecord } from "./history";

export interface AgentChunkEvent {
	type: "chunk";
	payload: { sessionId: string; stream: "stdout" | "stderr" | "agent"; chunk: string; ts: number };
}

export interface AgentStatusEvent {
	type: "status";
	payload: { sessionId: string; status: string };
}

export interface AgentEndedEvent {
	type: "ended";
	payload: { sessionId: string; reason: string; ts: number };
}

/**
 * A streaming text/reasoning delta, normalized out of the SDK's `agent_event` envelope.
 *
 * The SDK fires `content_start` for **every** delta (not once per block) and includes
 * `accumulated` for local sessions; hub-hosted sessions send only the delta, so both fields are
 * carried and the projector decides which to trust.
 */
export interface AgentStreamDeltaEvent {
	type: "stream_delta";
	payload: { sessionId: string; kind: "text" | "reasoning"; chunk?: string; accumulated?: string; ts: number };
}

/** The model closed that content block (`content_end`); the transcript row supersedes the partial. */
export interface AgentStreamEndEvent {
	type: "stream_end";
	payload: { sessionId: string; kind: "text" | "reasoning"; text?: string; ts: number };
}

export type AgentEvent =
	| AgentChunkEvent
	| AgentStatusEvent
	| AgentEndedEvent
	| AgentStreamDeltaEvent
	| AgentStreamEndEvent;

export interface StartTaskInput {
	text: string;
	images?: string[];
	files?: string[];
}

/**
 * `AgentClient.editAndRegenerate`'s input: which conversation to rebuild from, which of its
 * visible user messages the edit replaces, and the edited prompt to regenerate with.
 */
export interface EditAndRegenerateInput {
	/**
	 * The session the conversation on screen belongs to: the live one, or a stored one opened from
	 * history. Its canonical messages are what gets truncated and reseeded.
	 */
	sessionId: string;
	/**
	 * The 1-based ordinal of the visible user message being edited, counted over `say: "task"` /
	 * `say: "user_feedback"` transcript rows — the same count the webview's editor takes. The
	 * conversation is truncated immediately before it; everything after is dropped.
	 */
	userOrdinal: number;
	text: string;
	images?: string[];
	files?: string[];
}

/**
 * The Cline provider wind-down gate's answer for one provider id. Mirrors the extension's
 * `isClineProviderRemoved` + `clineProviderRemovedMessage` (`apps/vscode/src/sdk/cline-provider-gate.ts`):
 * blocked only once the stage flag reaches "removed" *and* the provider is one Cline manages.
 */
export type ClineProviderGateVerdict = { blocked: false } | { blocked: true; message: string };

/** The port the adapter calls before starting, resuming or regenerating a session. */
export type ClineProviderGatePort = (providerId: string | undefined) => ClineProviderGateVerdict;

/**
 * The wind-down stage port the host publishes and refreshes — `clineProviderStage` in the state
 * frame, the same field the extension publishes from `getStateToPostToWebview.ts`. The stage is
 * plain JSON (`{ stage, announcement? } | undefined`); the webview derives every retirement UI
 * from it via `clineProviderCapabilities`, so the host interprets it only through `checkGate`.
 */
export interface ClineProviderStagePort {
	/** The last known stage — hydrated from the persistent flag cache when the port is built. */
	getStage(): unknown;
	/** Poll the flag provider and return the fresh stage. Never rejects: a failed fetch keeps the last known one. */
	refresh(): Promise<unknown>;
	/** Point the flag service at the signed-in account; the extension re-polls its flags on login the same way. */
	setAccount?(account: { id?: string; email?: string }): void;
	/** The removed-provider gate for one provider id. */
	checkGate(providerId?: string): ClineProviderGateVerdict;
}

export interface AgentClient {
	/** Starts a task and returns its session id. */
	startTask(input: StartTaskInput): Promise<string>;
	/**
	 * The session the agent is currently on, as soon as it is known.
	 *
	 * `startTask` resolves only when the turn ends, so a caller that needs the id mid-turn — an approval
	 * reply, a message typed while the agent is still working — reads it here instead. Implementations
	 * adopt it from the first session event they see.
	 */
	currentSessionId?(): string | null;
	/**
	 * Sends a follow-up prompt or an approval response into a running session. Attachments, when the
	 * message carries any, ride along so the runtime sees them and the row put on screen for the
	 * message carries them too — the page confirms its optimistic copy against that row.
	 */
	sendInput(sessionId: string, text: string, attachments?: { images?: string[]; files?: string[] }): Promise<void>;
	/** Aborts the in-flight work; the session stays alive and can be resumed. */
	abortTask(sessionId: string): Promise<void>;
	/** Stops the session for good. */
	stopTask(sessionId: string): Promise<void>;
	/**
	 * The execution target's transport has reported its connection is gone — an ssh command could not be
	 * delivered even after the transport's retries ran out. The turn is stopped with a retryable error
	 * instead of being handed to the model as a tool failure it would only repeat.
	 *
	 * Optional because only an agent that owns turn state can act on it; a host with no turn running has
	 * nothing to stop, and the failure stays the ordinary tool result it already is.
	 */
	reportTargetConnectionLost?(detail: string): void;
	/**
	 * Push the saved provider selection into the live session so the next turn runs on it —
	 * the Android counterpart of the desktop's `SdkController.updateActiveSessionModel`.
	 *
	 * A session snapshots its provider config at start and follow-ups carry no config, so
	 * without this a model change made mid-conversation only takes effect after the chat is
	 * closed and reopened (which starts a fresh session from the saved selection). An
	 * in-flight turn keeps the connection it started with; the update lands on the next one.
	 * Returns `false` when there is no live session to update: the selection is already
	 * stored, and the next session start snapshots it.
	 */
	applyProviderSelectionToActiveSession?(): Promise<boolean>;
	subscribe(listener: (event: AgentEvent) => void): () => void;
	dispose?(): Promise<void>;
	/**
	 * Stored sessions, newest first — the backing list for the history screens.
	 *
	 * Optional because it belongs to the core rather than to a turn: an agent built without one (a test
	 * double, a host with no session store) leaves the history UI empty instead of failing every task RPC.
	 */
	listHistory?(options?: { limit?: number; offset?: number }): Promise<readonly HostSessionHistoryRecord[]>;
	/** A stored session's transcript, projected into webview rows, for opening a task from history. */
	/**
	 * The stored conversation projected for the screen. The default puts a *new* conversation on screen
	 * (installs the row identity, clears the previous one's bookkeeping); `options.quiet` — the resume
	 * reseed's read — must not disturb the live conversation's state.
	 */
	readSessionTranscript?(
		sessionId: string,
		options?: { quiet?: boolean },
	): Promise<readonly HostClineMessage[]>;
	/**
	 * Continue a stored conversation that is on screen but no longer resident in the runtime.
	 *
	 * Opening a task from history only reads its transcript — the session itself was stopped when its turn ended.
	 * The runtime takes a start that names an existing session id and carries that conversation's messages back, so
	 * a follow-up typed into a saved chat lands in the same conversation instead of being refused. Returns the id
	 * the conversation continues under (the same one, when the runtime accepts it).
	 */
	continueStoredSession?(
		sessionId: string,
		text: string,
		options?: { images?: string[]; files?: string[] },
	): Promise<string>;
	/**
	 * Edit a past user message and regenerate the conversation after it — the Android counterpart
	 * of the desktop's `SdkController.editMessageAndRegenerate`, reached from the message editor's
	 * "Reset Chat" button via `TaskService/editMessageAndRegenerate`.
	 *
	 * The conversation is truncated immediately before the Nth visible user message (`userOrdinal`)
	 * and a fresh session starts seeded with the canonical messages that survive it — tool calls and
	 * results included, display rows excluded — so the rebuilt conversation keeps the context the
	 * edit sits in. The edited text is then sent as the rebuilt conversation's first prompt.
	 * Returns the new session's id; the replaced session stays in history as its own entry, the
	 * same way the desktop forks on edit.
	 *
	 * Optional because it needs the session-store surface: an agent built without `readMessages`
	 * cannot read the history to truncate, and the RPC says so instead of starting an empty chat
	 * under the old title.
	 */
	editAndRegenerate?(input: EditAndRegenerateInput): Promise<string>;
	/**
	 * Rebuild the live session for the mode the composer now shows — the Android counterpart of the
	 * desktop's `SdkModeCoordinator.performRebuildSessionForMode`.
	 *
	 * A session's mode is fixed when it starts: the system prompt, the runtime's tool preset and
	 * plan-mode guard, and the `<user_input mode="…">` stamp all come from the start config. A
	 * mid-conversation switch therefore has to replace the session — the runtime's resume start
	 * reuses the same session id and re-seeds the canonical history, so the conversation continues
	 * and the next user message lands on a session that actually runs the new mode. A turn that is
	 * running is aborted first (the same gesture as Cancel); the runtime finalizes it before the
	 * history is read back.
	 *
	 * `notice` marks the switch as user-initiated so the next message to *this* session carries a
	 * `<mode_notice>` (the desktop stamps the same element in `fireAndForgetSend`); a round trip
	 * before anything is sent cancels it. Omit it to rebuild silently.
	 *
	 * `continuation` is the desktop's auto-continue (`SdkModeCoordinator`'s `autoContinue`): the
	 * rebuilt session gets its first turn right away — the user's typed prompt when the switch
	 * carried one, the canned plan-approval continuation otherwise — sent fire-and-forget so the
	 * caller answers now. The resolved boolean is whether a continuation was handed to the session,
	 * which is what tells the page its composer draft was spent.
	 *
	 * Optional because it needs the session-store surface: an agent built without `readMessages`
	 * cannot read the history to re-seed, and the caller keeps the session on the old mode.
	 */
	reseedForModeSwitch?(
		notice?: { from: "plan" | "act"; to: "plan" | "act" },
		continuation?: { text?: string; images?: string[]; files?: string[] },
	): Promise<boolean>;
	/**
	 * Manual context compaction — the `/compact` (alias `/smol`) slash command and the task header's
	 * compact button, answered through `SlashService/condense`. The Android counterpart of the desktop's
	 * `SdkCompactionCoordinator.compactTask`: reads the session's transcript, compacts it through the
	 * core bundle's manual-mode runner, persists the working-context sidecar, and reports progress as
	 * `say: "compaction"` divider rows.
	 *
	 * `targetSessionId` names a stored conversation on screen (opened from history) rather than the
	 * live session; omit it to compact whichever session is running. Optional because it needs the core
	 * bundle's compaction runner — an agent built without one answers the RPC with the desktop's
	 * "not supported by this runtime" info row instead of compacting.
	 */
	compactConversation?(targetSessionId?: string): Promise<void>;
	/** Permanently deletes a stored session along with its transcript. */
	deleteSession?(sessionId: string): Promise<boolean>;
	/**
	 * Writes a session's metadata object.
	 *
	 * The caller supplies the whole object, merged over what is stored — the same order the extension uses
	 * (`SdkTaskHistory.updateSession` reads, merges, then calls `update`), because favorites live in this
	 * metadata and a blind write would drop whatever else the runtime recorded there.
	 */
	updateSessionMetadata?(sessionId: string, metadata: Record<string, unknown>): Promise<boolean>;
	/**
	 * The wind-down gate's current answer for the provider a new session would run on. `TaskService`
	 * asks before fencing an edit, so a blocked edit leaves the conversation (and its transcript
	 * fence) untouched. `undefined` when no gate is attached — no core bundle, or a build with no
	 * PostHog key baked in — which runs ungated exactly as builds before the retirement did.
	 */
	checkProviderGate?(): ClineProviderGateVerdict | undefined;
}

/** Thrown when a task RPC arrives before an agent has been attached to the bridge. */
export class NoAgentError extends Error {
	constructor(method: string) {
		super(`No agent client attached; cannot handle ${method}. Wire one in registerBootServices().`);
		this.name = "NoAgentError";
	}
}

/**
 * A task start, resume or edit the Cline provider wind-down gate refused. The adapter has already
 * put the guidance row on screen by the time this is thrown; `TaskService` recognizes it to settle
 * the phase without stacking a generic failure note over the guidance.
 */
export class ClineProviderBlockedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ClineProviderBlockedError";
	}
}
