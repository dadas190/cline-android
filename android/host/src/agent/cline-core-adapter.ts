/**
 * The `@cline/core` adapter: turns a ClineCore session into host state.
 *
 * `ClineCoreLike` is a structural stand-in for `ClineCore` (create/start/send/abort/
 * stopSession/subscribe/readDisplayMessages) so this file typechecks and is unit tested
 * without the SDK dependency installed. Wiring it up is one line in the app:
 *
 * ```ts
 * const core = await ClineCore.create({ ... });
 * bridge.attachAgent(createClineCoreAgent({ core, store, tracker, buildStartInput }));
 * ```
 *
 * `start()` takes `StartSessionInput` (`config`, `prompt`, `userImages`, `userFiles`). The
 * provider `config` comes from host settings via `buildConfig`, because provider selection is
 * a product decision, not something this adapter should hardcode.
 */

import { primaryWorkspaceRoot, type HostStateStore } from "../rpc/host-state";
import {
	COMPACTION_FAILURE_MESSAGE,
	COMPACTION_NO_MESSAGES_MESSAGE,
	COMPACTION_NO_TASK_MESSAGE,
	COMPACTION_TURN_RUNNING_MESSAGE,
	COMPACTION_UNSUPPORTED_MESSAGE,
	buildCompactionRow,
	buildInfoRow,
	isInternalStatusNotice,
	parseCompactionNoticeMetadata,
	type HostCompactionInfo,
} from "./compaction-rows";
import { ACT_MODE_CONTINUATION_PROMPT, TASK_RESUMPTION_PROMPT } from "./canned-prompts";
import {
	displayUserText,
	projectDisplayMessages,
	retagCompletionRows,
	turnFinalSay,
	turnFinalTextTs,
	type DisplayMessageLike,
	type HostClineMessage,
} from "./display-mapping";
import type { HostSessionHistoryRecord } from "./history";
import { PartialStream } from "./partial-stream";
import { isPendingAskPhase, type TurnPhase, type TurnTracker } from "./turn-tracker";
import {
	ClineProviderBlockedError,
	type AgentClient,
	type AgentEvent,
	type ClineProviderGateVerdict,
	type ClineProviderGatePort,
	type EditAndRegenerateInput,
	type StartTaskInput,
} from "./agent-client";
import { asRecord } from "./tool-row";
import {
	extractUserText,
	findUserMessageIndexByOrdinal,
	formatModeSwitchNotice,
	isSyntheticUserMessage,
	type CanonicalMessageLike,
} from "./user-message-mapping";

/**
 * What the adapter passes to `ClineCore.start`, as a structural mirror of `StartSessionInput`.
 *
 * Deliberately not `Record<string, unknown>`: interfaces get no implicit index signature, so the
 * real `StartSessionInput` is not assignable to it and `ClineCore` fails to satisfy the port —
 * which is precisely what `check:sdk-conformance` reported. Naming the fields keeps the port
 * satisfiable and documents exactly what this adapter sends.
 */
export interface ClineCoreStartInputLike {
	config: unknown;
	prompt?: string;
	userImages?: string[];
	userFiles?: string[];
	/**
	 * Keep the session alive after its turn ends. Non-interactive runs are one-shot: the runtime shuts
	 * them down and deletes them as soon as the single turn finishes, so a later `send` finds nothing.
	 */
	interactive?: boolean;
	/**
	 * A stored conversation to start from, in the runtime's canonical message form (`readMessages`).
	 *
	 * Together with `config.sessionId` naming a session that already exists, this is the SDK's resume start
	 * (`isReadOnlyResumeStart` in `sdk/packages/core/src/runtime/host/local-runtime-host.ts`): that session's manifest
	 * and message file are reused, so the conversation continues where it stopped instead of becoming a second entry
	 * in history. A resume start carries no prompt — the follow-up arrives through `send`.
	 */
	initialMessages?: readonly unknown[];
	/**
	 * Metadata persisted with the session row when it is created. The desktop uses it to title a
	 * rebuilt conversation at start (`sessionMetadata: { title: historyTitle }` in
	 * `SdkController.performEditMessageAndRegenerate`): a seeded start carries no prompt, and the
	 * runtime would otherwise backfill the title from the first prompt sent into the session.
	 */
	sessionMetadata?: Record<string, unknown>;
}

/**
 * Structural mirror of the SDK's `CoreSessionEvent` (`sdk/packages/core/src/types/events.ts`).
 *
 * Everything the SDK emits is an envelope: `{ type, payload }`, with eight variants. Three map
 * onto host vocabulary; the rest only mean "the transcript may have changed". Keeping the port
 * this loose is what lets `ClineCore` satisfy it — a narrower union here is not assignable from
 * the wider real one, which is exactly the drift the conformance gate reports.
 */
export interface CoreSessionEventLike {
	type: string;
	payload?: unknown;
}

/**
 * Structural mirror of the SDK's `SessionConnectionUpdate` (`ConnectionUpdate` in
 * `sdk/packages/core/src/runtime/config/connection-update.ts`) — the fields
 * `updateSessionConnection` applies to a live session's connection.
 *
 * Named fields rather than `Record<string, unknown>` for the same reason as
 * `ClineCoreStartInputLike`: the real interface has to stay assignable to the port.
 * `providerConfig` is `unknown` because the SDK's `ProviderConfig` is an interface, and
 * interfaces get no implicit index signature — the same trap the start-input mirror documents.
 *
 * Field semantics are the runtime's: each is applied only when present, so an omitted field
 * leaves the session's value untouched. An explicit `undefined` is **not** "skip" — the
 * update's own normalization reads own-keys, so omit what the new selection does not own.
 */
export interface ClineCoreConnectionUpdateLike {
	providerId?: string;
	modelId?: string;
	apiKey?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	providerConfig?: unknown;
	/** The SDK's `ReasoningLevel`; `null` clears the session's effort. */
	reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
	/** `false`/`null` disables thinking and clears the effort and token budget with it. */
	thinking?: boolean | null;
	thinkingBudgetTokens?: number | null;
}

export interface ClineCoreLike {
	start(input: ClineCoreStartInputLike): Promise<{ sessionId: string }>;
	/**
	 * `RuntimeHost.runTurn` takes one `SendSessionInput` (`{ sessionId, prompt, ... }`).
	 * The JSDoc example on `ClineCore.send` shows `(sessionId, {...})` and is stale; the
	 * type is the source of truth here.
	 */
	send(input: {
		sessionId: string;
		prompt: string;
		userImages?: string[];
		userFiles?: string[];
	}): unknown;
	abort(sessionId: string, reason?: unknown): unknown;
	/** `ClineCore` exposes this as `stop`; the underlying RuntimeHost calls it `stopSession`. */
	stop(sessionId: string): unknown;
	subscribe(listener: (event: CoreSessionEventLike) => void): () => void;
	readDisplayMessages(sessionId: string): Promise<readonly DisplayMessageLike[]>;
	/**
	 * `ClineCore.readMessages` (`RuntimeHost.readSessionMessages`) — the model-facing history.
	 *
	 * A resumed session must be seeded with these rather than with display rows: the projection built for the screen
	 * drops the tool calls and results the next turn needs to pick up where the conversation left off. Optional
	 * because a core built without the session-store surface cannot resume anything; the RPC then says so instead of
	 * starting an empty chat under the old title.
	 */
	readMessages?(sessionId: string): Promise<readonly unknown[]>;
	/**
	 * `ClineCore.readLiveMessages` — the model-facing history, preferring the live in-memory
	 * conversation while the session is still resident in the runtime.
	 *
	 * The persisted transcript only catches up at assistant-message/turn boundaries, so
	 * `readMessages` can miss a turn that just ended — a mode-switch abort, for one. A session
	 * rebuilt from history must be seeded with what the conversation actually holds. Optional; the
	 * adapter falls back to `readMessages` when a core does not expose it.
	 */
	readLiveMessages?(sessionId: string): Promise<readonly unknown[]>;
	/**
	 * `ClineCore.listHistory`. Optional so a core built without the session-store surface still satisfies
	 * the port; the history RPCs then report an empty list rather than failing.
	 */
	listHistory?(options?: { hydrate?: boolean; limit?: number; offset?: number }): Promise<readonly HostSessionHistoryRecord[]>;
	/** `ClineCore.delete` (`RuntimeHost.deleteSession`). */
	delete?(sessionId: string): unknown;
	/** `ClineCore.update` (`RuntimeHost.updateSession`) — the metadata slice this host writes. */
	update?(sessionId: string, updates: { metadata?: Record<string, unknown> | null }): unknown;
	/**
	 * `ClineCore.updateSessionCompactionState` — persists a session's compacted working-context
	 * sidecar. Works for a live session and for a stored one the runtime is not holding
	 * (`LocalRuntimeHost.updateSessionCompactionState`'s non-active path), which is what lets
	 * manual compaction run against a conversation opened from history without resuming it.
	 *
	 * `state` is the SDK's `SessionCompactionState` — a zod-inferred type this package cannot
	 * name without the dependency, and deliberately opaque here: the adapter only ever hands
	 * back what the compaction runner produced. Typed `any` so the real method stays assignable
	 * to the port (`check:sdk-conformance` is what proves it).
	 */
	updateSessionCompactionState?(sessionId: string, state: any): Promise<{ updated: boolean } | undefined>;
	/**
	 * `ClineCore.updateSessionConnection` — switches a live session's provider/model connection
	 * in place, so the next turn runs on the new selection without replacing the session. The
	 * Android counterpart of the desktop's `SdkController.updateActiveSessionModel`.
	 *
	 * A session snapshots its config at `start` and `send` carries none, so without this a
	 * provider/model change made mid-conversation only takes effect after the chat is closed and
	 * reopened (which starts a fresh session from the saved selection). Optional because a core
	 * built without the session-update surface cannot do this live; the host then keeps the
	 * change for the next session start instead.
	 */
	updateSessionConnection?(
		sessionId: string,
		updates: ClineCoreConnectionUpdateLike,
	): Promise<unknown>;
}

/**
 * Did the runtime's session update land?
 *
 * `updateSession` answers `{ updated }`; a core that answers nothing at all is treated as having written,
 * because the alternative is reporting a failure for an operation that has no way to report success.
 */
function updateReportedSuccess(result: unknown): boolean {
	if (result && typeof result === "object" && "updated" in result) {
		return Boolean((result as { updated?: unknown }).updated);
	}
	return true;
}

/**
 * The title the rebuilt conversation carries in history — the desktop's `historyTitle` in
 * `SdkController.performEditMessageAndRegenerate`: the edited text when the opening message is
 * the one edited, otherwise the conversation's first user message, which is the title the
 * replaced task already carries. One title for the pair is what makes an edited chat read as a
 * revision of the conversation it came from instead of a second, unrelated one. Normalized the
 * way the runtime normalizes a prompt-derived title (`deriveTitleFromPrompt` in
 * `sdk/packages/core/src/services/session-data.ts`): display text — envelopes and notices
 * stripped — reduced to its first line.
 */
function editHistoryTitle(input: {
	userOrdinal: number;
	text: string;
	stored: readonly CanonicalMessageLike[];
}): string {
	const titleLine = (text: string): string => displayUserText(text).split("\n")[0]?.trim() ?? "";
	const edited = titleLine(input.text);
	if (input.userOrdinal === 1) {
		return edited;
	}
	const firstUserMessage = input.stored.find(
		(message) => message.role === "user" && !!extractUserText(message) && !isSyntheticUserMessage(message),
	);
	return (firstUserMessage ? titleLine(extractUserText(firstUserMessage)) : "") || edited;
}

/**
 * Manual compaction runner, from the core bundle (`compactSessionMessages` in `core-entry.ts`,
 * which mirrors `apps/vscode/src/sdk/sdk-compaction.ts`). The host bundle cannot import the SDK,
 * so the manual `/compact` path crosses this port: the adapter supplies the session's transcript
 * and the per-turn config, the runner builds the SDK's manual-mode compaction `prepareTurn` and
 * answers with the compacted messages plus the working-context sidecar state to persist.
 */
export interface ManualCompactionInput {
	/** The per-turn config `buildConfig` produces (provider credentials, model id, compaction opinion, …). */
	config: Record<string, unknown>;
	/** The session being compacted — telemetry keying and the sidecar's conversation id. */
	sessionId: string;
	/** The session's canonical (model-facing) messages, from `readMessages`. */
	messages: readonly unknown[];
	/**
	 * Receives the SDK's compaction status notices (started/completed/skipped with token +
	 * message counters) so the caller can drive the divider row, exactly as the desktop
	 * coordinator does.
	 */
	emitStatusNotice?: (message: string, metadata?: Record<string, unknown>) => void;
}

export interface ManualCompactionResult {
	/** False when there was nothing to compact or the strategy declined. */
	compacted: boolean;
	/** The compacted working-context messages. */
	messages: readonly unknown[];
	/** The `SessionCompactionState` to persist through `updateSessionCompactionState`. */
	compactionState?: unknown;
}

export type ManualCompactionPort = (input: ManualCompactionInput) => Promise<ManualCompactionResult>;

export interface ClineCoreAgentOptions {
	core: ClineCoreLike;
	store: HostStateStore;
	tracker: TurnTracker;
	/** Provider/model/workspace config for `start()`, from host settings. */
	buildConfig: () => Record<string, unknown>;
	/**
	 * Awaited before `core.start()`. The host uses it to let boot-time MCP connects settle, because `buildConfig` snapshots a
	 * cache those connects fill. It must not reject and must not hang — the caller treats a settled promise as permission.
	 */
	beforeStart?: () => Promise<void>;
	/**
	 * Called once per start at the moment this adapter learns which session the turn belongs to — from
	 * the first envelope carrying a session id, which is mid-turn: `core.start` resolves only when the
	 * turn ends. Covers every start flow that subscribes to envelopes (`startTask`, continuing a
	 * conversation reopened from history, an edited-message rebuild, a mode-switch restart); events
	 * from the conversation being retired are dropped before the adoption block, so this never names
	 * one of those.
	 *
	 * The host uses it to publish the session on screen while the first reply is still streaming: the
	 * webview's task header reads `currentTaskItem.id` to decide whether the delete button is
	 * actionable, and the session's record is already in the store by then — the runtime persists it
	 * at turn start — so a publish that waits for `core.start` to resolve leaves the button grayed out
	 * for the whole first turn of a new chat.
	 */
	onSessionIdAdopted?: (sessionId: string) => void;
	logger?: { warn(message: string): void };
	/**
	 * Maps a session end reason to the phase the UI should show. The SDK's `reason` is a free
	 * string, so this host does not pattern-match it — supply the mapping where the runtime's
	 * vocabulary is known. Defaults to `completed`.
	 */
	classifyEnd?: (reason: string) => TurnPhase;
	/**
	 * Rows the host appended itself — a pending approval prompt, an answered question, rejection
	 * feedback. A transcript refresh replaces `clineMessages` wholesale, so without this the row a
	 * user is being asked to act on would disappear mid-prompt.
	 */
	interactions?: {
		hostRows(): readonly HostClineMessage[];
		/** The tool call whose approval card is on screen awaiting the user. */
		pendingToolCallId?(): string | undefined;
		/** A resolved card's row id, handed over once so the projected row replaces it in place. */
		claimRetiredRow?(toolCallId: string): number | undefined;
		/** The user pressed Reject on this call. */
		wasDenied?(toolCallId: string): boolean;
		/**
		 * Receive the partial-stream flush. The adapter owns the live streamed rows; the coordinator
		 * calls this before patching an ask row so the card never lands above them.
		 */
		attachStreamFlush?(flush: () => void): void;
	};
	/** Coalescing window for streaming snapshots; tests shrink or widen it. */
	streamCoalesceMs?: number;
	/**
	 * How long to wait for a previous session to stop before starting the next task anyway. Stopping an
	 * interactive session whose loop is parked on a host prompt does not finish until that prompt
	 * settles, and a new task must never be held hostage by the conversation the user just left.
	 */
	stopPreviousSessionMs?: number;
	/**
	 * Ship streaming rows down a dedicated channel (`UiService/subscribeToPartialMessage`) instead of
	 * patching them into the state snapshot. Returns how many subscribers took them: zero means nobody is
	 * listening and the adapter keeps patching `clineMessages`, so streaming still works before the
	 * webview has subscribed.
	 */
	publishPartial?: (rows: readonly HostClineMessage[]) => number;
	/**
	 * The core bundle's manual compaction runner. Omit it — or omit a core that cannot read a
	 * transcript or persist the sidecar — and `compactConversation` answers the desktop's
	 * "Compaction is not supported by this runtime yet" info row instead of compacting.
	 */
	manualCompaction?: ManualCompactionPort;
	/**
	 * The Cline provider wind-down gate (the core bundle's `checkGate`). Omit — or omit a core
	 * bundle that cannot fetch flags — and every start, resume and edit runs ungated, exactly as
	 * builds before the retirement did.
	 */
	clineProviderGate?: ClineProviderGatePort;
}

export interface ClineCoreAgent extends AgentClient {
	/** Re-reads the transcript; coalesced while events are arriving fast. */
	refreshTranscript(): Promise<void>;
	/** Runs any queued refresh (tests, and before showing a snapshot synchronously). */
	flush(): Promise<void>;
	/** Narrows the optional [AgentClient.reportTargetConnectionLost]: the adapter always implements it. */
	reportTargetConnectionLost(detail: string): void;
}

/**
 * Translate an SDK envelope into host vocabulary, or `undefined` for variants the host has
 * nothing to act on (`hook`, `session_snapshot`, `pending_prompts`, `pending_prompt_submitted`,
 * `team_progress`) and for the non-streaming inner events of `agent_event`.
 *
 * Returning `undefined` is not an error: those still mean "re-read the transcript". Forwarding
 * them untouched instead would hand raw envelopes to host subscribers, whose switches would miss
 * silently — the mismatch this normalization exists to prevent.
 */
/**
 * The runtime's own end reason -> the footer's phase.
 *
 * A session that *ends* (as opposed to an interactive turn going idle) is one the user cannot continue:
 * if it was stopped, nothing finished and Resume Task is the honest offer; if it ran out, the only move is
 * a new task. `classifyEnd` overrides this where a host knows its runtime's vocabulary better.
 */
export function phaseForEndReason(reason: string): TurnPhase {
	return reason === "aborted" || reason === "cancelled" ? "resumable" : "completed";
}

/**
 * The red error line a lost workspace connection leaves at the end of the turn it stopped.
 *
 * Deliberately short and actionable: what happened, what the target said about it, and the one move that
 * continues. The raw failure goes underneath because it is what tells the user which side to look at — the
 * phone's network, the host, or the key — and the line does not claim the command never ran: a connection
 * can drop after the far side started it.
 */
export function connectionLostRowText(detail: string): string {
	const reason = detail.replace(/\s+/g, " ").trim().slice(0, 300);
	return [
		"Lost the connection to the workspace, so this task stopped.",
		...(reason ? ["", reason] : []),
		"",
		"Once the connection is back, tap Retry to continue.",
	].join("\n");
}

export function toHostEvent(envelope: CoreSessionEventLike | undefined): AgentEvent | undefined {

	const payload = asRecord(envelope?.payload);
	if (!payload) {
		return undefined;
	}
	const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
	if (sessionId.length === 0) {
		return undefined;
	}
	const ts = typeof payload.ts === "number" ? payload.ts : Date.now();

	switch (envelope?.type) {
		case "chunk": {
			const { stream, chunk } = payload;
			if ((stream !== "stdout" && stream !== "stderr" && stream !== "agent") || typeof chunk !== "string") {
				return undefined;
			}
			return { type: "chunk", payload: { sessionId, stream, chunk, ts } };
		}
		case "status":
			if (typeof payload.status !== "string") {
				return undefined;
			}
			return { type: "status", payload: { sessionId, status: payload.status } };
		case "ended":
			if (typeof payload.reason !== "string") {
				return undefined;
			}
			return { type: "ended", payload: { sessionId, reason: payload.reason, ts } };
		case "agent_event": {
			// The inner `event` is an `@cline/shared` AgentEvent. Only streaming text/reasoning
			// content becomes host vocabulary; the rest (`done`, `usage`, tool content, notices)
			// still means "re-read the transcript".
			const inner = asRecord(payload.event);
			if (!inner) {
				return undefined;
			}
			const kind = inner.contentType === "text" ? "text" : inner.contentType === "reasoning" ? "reasoning" : undefined;
			if (!kind) {
				return undefined;
			}
			if (inner.type === "content_start") {
				const source = kind === "text" ? inner.text : inner.reasoning;
				const chunk = typeof source === "string" ? source : undefined;
				const accumulated = typeof inner.accumulated === "string" ? inner.accumulated : undefined;
				if (chunk === undefined && accumulated === undefined) {
					return undefined;
				}
				return {
					type: "stream_delta",
					payload: {
						sessionId,
						kind,
						...(chunk !== undefined ? { chunk } : {}),
						...(accumulated !== undefined ? { accumulated } : {}),
						ts,
					},
				};
			}
			if (inner.type === "content_end") {
				const source = kind === "text" ? inner.text : inner.reasoning;
				return {
					type: "stream_end",
					payload: { sessionId, kind, ...(typeof source === "string" ? { text: source } : {}), ts },
				};
			}
			return undefined;
		}
		default:
			return undefined;
	}
}

/** Two rows hold the same paragraph when one text is a prefix of the other. */
function isSameParagraph(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) {
		return false;
	}
	return a === b || a.startsWith(b) || b.startsWith(a);
}

/**
 * The inner `AgentEvent` of an `agent_event` envelope when it is of the given `type`.
 *
 * `toHostEvent` only maps streaming content; the events the host acts on beyond that arrive
 * through here. Three matter for compaction parity (the desktop's message translator acts on
 * the same three): `notice` — status notices whose metadata carries compaction progress — and
 * the turn's terminal `done`/`error`, which close a compaction divider left dangling by an
 * abort. `payload.event` is the `@cline/shared` AgentEvent; `payload.sessionId` is already
 * fenced by the caller.
 */
export function innerAgentEventOfType(
	envelope: CoreSessionEventLike | undefined,
	type: string,
): Record<string, unknown> | undefined {
	if (envelope?.type !== "agent_event") {
		return undefined;
	}
	const payload = asRecord(envelope.payload);
	const inner = payload ? asRecord(payload.event) : undefined;
	return inner && inner.type === type ? inner : undefined;
}

/** The fresher of the two: keep the projected row's identity, take the longer text. */
function longerRow(projected: HostClineMessage, streaming: HostClineMessage): HostClineMessage {
	const projectedText = projected.text ?? "";
	const streamingText = streaming.text ?? "";
	return { ...projected, text: streamingText.length >= projectedText.length ? streamingText : projectedText, partial: true };
}

export function createClineCoreAgent(options: ClineCoreAgentOptions): ClineCoreAgent {
	const { core, store, tracker } = options;
	const warn = options.logger?.warn ?? ((message: string) => console.warn(message));

	let sessionId: string | null = null;
	/**
	 * True while `core.start()` is in flight. In this runtime that promise resolves only when the turn
	 * ends, so subscribing afterwards (as this used to) meant nothing published until the reply was done:
	 * the chat sat on "Thinking…" and an approval card came up as the transcript's only row. Events carry
	 * their session id, so the adapter subscribes first and adopts the id from the first one it sees.
	 */
	let startingSession = false;
	/**
	 * Whether the runtime has a turn running that has not reported its boundary yet.
	 *
	 * The footer's Thinking/Cancel comes from `turnState.phase`, and for an interactive session the only
	 * thing that closes a turn is its `status: idle` (or `ended`) envelope — there is no `ended` between
	 * turns. This records that such a boundary is still owed, so a call whose promise resolves only *after*
	 * the whole turn ran (`core.send` on an idle session runs it to completion in `runTurn`) can tell
	 * "the reply is over" from "the message was queued into a turn that is still going", and stamp the
	 * phase accordingly. Without it, a follow-up's completion event arrived and was then overwritten by a
	 * `streaming` phase set after the await: the footer sat on Thinking… with a Cancel button on a turn
	 * that had finished minutes ago.
	 */
	let turnInFlight = false;
	/**
	 * Set when the host itself starts or continues a turn (send, start, resume), cleared at every
	 * turn boundary. A `status: running` envelope arriving without it is a turn nothing asked for —
	 * the runtime draining a queued prompt, or a stray from a session the runtime kept around — and
	 * is logged as such: believing one unconditionally puts Thinking… and the keep-alive over a
	 * settled conversation, which is what a phantom "Working" notification after a finished turn is.
	 */
	let turnRequested = false;
	/** When the last turn-boundary envelope (`status: idle` / `ended`) arrived; null until the first. */
	let lastBoundaryAtMs: number | null = null;
	/**
	 * Whether the current turn ended with a final message (the completion tool), as read from the latest
	 * projection (`ProjectedTranscript.completedThisTurn`).
	 */
	let completionSeenThisTurn = false;
	/**
	 * Whether the current turn ended on a terminal error message (`ProjectedTranscript.erroredThisTurn`),
	 * as read from the latest projection. Settles the footer on `error` — the Retry affordance — instead of
	 * `completed`/`idle`, and keeps the completion-retag from crowning the error text as a finished answer.
	 */
	let erroredThisTurn = false;
	/**
	 * The user pressed Cancel, and nothing has started work since.
	 *
	 * A cancelled turn keeps talking for a moment: the runtime drains it and republishes `running`, then
	 * `idle` (and an `ended` whose reason is "aborted"). Following any of those would take the footer off
	 * Resume Task — first back to Thinking, then to Start New Task, which offers a fresh conversation for
	 * work that is merely interrupted. The desktop host guards the same straggler in
	 * `sdk-session-event-coordinator.ts`; here it is one flag, cleared by anything that genuinely starts
	 * work again (`startTask`, a follow-up) or leaves the conversation (`retireActiveSession`).
	 */
	let awaitingResume = false;
	/**
	 * The target's transport reported the connection gone mid-turn (`reportTargetConnectionLost`). The
	 * turn's teardown is then read as a connection failure rather than a completion or a user cancel: the
	 * footer lands on Retry, no completion box is retro-fitted onto the failure notice, and a trailing
	 * `running` cannot put Thinking… back over work the user cannot continue. Cleared wherever
	 * `awaitingResume` is cleared — both mean "the last turn is no longer the one that matters".
	 */
	let connectionLostAbort = false;
	/**
	 * A Cancel that arrived before there was a session id to abort.
	 *
	 * `core.start()` resolves only when the turn ends, so for the first seconds of a task neither this
	 * adapter nor `TaskService` has an id, and a Cancel pressed in that window aborted nothing: the run
	 * carried on, and its own events later walked the footer off Resume Task — Thinking…, then the end of
	 * the turn. The intent is held here and applied the moment an event reveals the id.
	 */
	let pendingStartAbort = false;
	/** Bumped by every `startTask`, so a Cancel that lands during its warm-up can be matched to it. */
	let startGeneration = 0;
	/**
	 * Which `startTask` a Cancel found nothing to abort while it was still warming up. Compared against
	 * `startGeneration` when that start resumes, so the task is never started against the user's wishes —
	 * and so a Cancel pressed on an idle screen cannot poison the next task.
	 */
	let cancelledStartGeneration = -1;
	/**
	 * True from a start's entry until the new session's id is adopted from its first envelope (or the
	 * start settles or refuses).
	 *
	 * A Cancel that lands in that window has nothing to abort yet, and the id the adapter can hand over —
	 * `currentSessionId()` — belongs to the conversation being retired, not the one about to run. `core.abort`
	 * answers a stale id with a silent no-op (`local-runtime-host.ts` drops it), so a Cancel pressed on the
	 * send button — `TaskService.cancelTask` passes exactly that id — used to stop nothing while the new task
	 * started anyway. The intent is held for the start instead, whichever id (if any) came with the call.
	 */
	let startWarmup = false;
	/**
	 * A user-initiated Plan/Act switch, recorded for the session it happened on, that the next
	 * user message to that session carries as a `<mode_notice>` marking it.
	 *
	 * Mirrors `createModeSwitchNoticeTracker` in `@cline/shared` — which the host bundle cannot
	 * import — including its round-trip cancellation (plan -> act -> plan before anything is sent
	 * means the mode the model last saw never effectively changed) and its session scoping (a
	 * notice recorded for one conversation must not leak onto another's messages).
	 */
	let pendingModeNotice: { sessionId: string; from: "plan" | "act"; to: "plan" | "act" } | null = null;

	/**
	 * The session this adapter deliberately left, whose events must be ignored.
	 *
	 * Stopping an interactive session does not silence it. On device its teardown arrived as a `status`
	 * flip plus mistake/error bookkeeping roughly 80 ms into the next task — and because the new session's
	 * id is unknown until its first envelope, an unguarded adapter adopted that id, read the abandoned
	 * conversation back through it, and republished those rows into the fresh epoch while the footer flipped
	 * to Thinking under a task that had already answered. One slot is enough: only the most recently left
	 * conversation can still be producing events.
	 */
	let abandonedSessionId: string | null = null;
	let unsubscribe: (() => void) | null = null;
	let seq = 0;
	let refreshInFlight: Promise<void> | null = null;
	let refreshQueued = false;
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;
	let reportedToolResults = 0;
	let lastPartialTs = 0;
	/** The last projected transcript; streaming patches reuse it instead of reading the SDK. */
	let lastProjected: HostClineMessage[] = [];
	/**
	 * Row identity for the current session (see `ProjectOptions.identity`). It lives here rather than
	 * in the projection because a projection call is stateless: this is the only place that knows two
	 * reads belong to the same conversation.
	 */
	let rowIdentity = new Map<string, number>();
	/**
	 * Rows retagged into a completion row, `ts` -> the `say` chosen when their turn ended.
	 *
	 * The runtime transcript keeps calling them `text`, so this has to be re-applied to every snapshot: a box
	 * that only lived until the next refresh would disappear from earlier answers as the conversation grew.
	 * The mode is captured at promotion time, so switching plan/act afterwards cannot restyle an old answer.
	 */
	let finalRowRetags = new Map<number, string>();
	/** The row promoted for the turn in flight; a new turn starts the search over. */
	let promotedFinalTsThisTurn: number | undefined;

	/**
	 * Rows the host minted from runtime events rather than from the transcript: compaction
	 * dividers, and the info rows every other status notice falls through to (the desktop
	 * translator's `case "notice"`). The projection is rebuilt from the SDK on every refresh
	 * and knows nothing about them, so they live here and `composeMessages` appends them —
	 * the same contract as `interactions.hostRows()`, for rows that report what the loop did
	 * rather than what it is asking.
	 */
	let eventRows: HostClineMessage[] = [];
	/**
	 * The open (still `started`) compaction divider's `ts`, so the terminal notice replaces
	 * that exact row instead of appending a second one — `openCompactionTs` in the desktop
	 * translator, deliberately not cleared by anything but a terminal notice or a turn end.
	 */
	let openCompactionTs: number | undefined;
	/**
	 * A manual compaction is running. Two `/compact` taps (or a tap mid-compaction) must not
	 * race: the desktop coordinator drops the second with a log line (`compactInFlight`).
	 */
	let compactInFlight = false;
	/**
	 * The keep-alive held for a compaction whose divider opened with no turn phase carrying it, released by the terminal
	 * notice or by `finalizeOpenCompaction` — whichever lands first. A one-shot holder rather than a counter because the
	 * divider itself is one: `openCompactionTs` above already says whether one is open.
	 */
	let compactionKeepAlive: (() => void) | undefined;

	/** Forget everything about the conversation being shown; the next one starts from nothing. */
	const forgetTranscript = (): void => {
		lastProjected = [];
		rowIdentity = new Map();
		streamedRows.length = 0;
		finalRowRetags = new Map();
		promotedFinalTsThisTurn = undefined;
		// Compaction dividers and notice info rows belong to the conversation being left: a
		// fresh task must not inherit the last one's "Context compacted" row.
		eventRows = [];
		openCompactionTs = undefined;
		// The next conversation's snapshot must reach the screen even if its rows happen to compose to
		// what the last one published (`snapshotSignature` is the only thing gating a patch).
		lastSnapshotSignature = "";
	};

	/** Unique and strictly increasing — the webview identifies rows by `ts`. */
	const nextTs = (): number => {
		const existing = store.get().clineMessages as Array<{ ts?: unknown }>;
		const tailTs = existing.length > 0 ? Number(existing[existing.length - 1]?.ts ?? 0) : 0;
		lastPartialTs = Math.max(Date.now(), tailTs + 1, lastPartialTs + 1);
		return lastPartialTs;
	};

	/**
	 * Ship the streaming rows down the dedicated partial channel.
	 *
	 * True means they reached the screen and no snapshot is needed — which is the point: a state patch
	 * re-serializes every row of the conversation to deliver one paragraph of new text, and on a phone
	 * that cost was paid once per provider flush (~every 20 tokens). Rows carry the current epoch because
	 * the webview's reducer drops unstamped (epoch 0) traffic once a task has raised the fence, and a
	 * `seq` from this adapter's own counter so each publish is fresher than the last for that row.
	 */
	const publishStreamingRows = (rows: readonly HostClineMessage[]): boolean => {
		if (!options.publishPartial || rows.length === 0) {
			return false;
		}
		const epoch = store.getTranscriptEpoch();
		const stamped = rows.map((row) => ({ ...row, epoch, seq: (seq += 1) }));
		return options.publishPartial(stamped) > 0;
	};

	const partial = new PartialStream({
		nextTs,
		onUpdate: () => {
			rememberStreamed();
			if (!publishStreamingRows(partial.current())) {
				store.patch({ clineMessages: composeMessages(lastProjected) });
			}
		},
		onFinal: (row) => {
			// Remember the finished paragraph under the id it streamed under: the transcript's
			// authoritative copy adopts that id instead of minting a second row for the same text,
			// and a later correction carries the whole paragraph instead of the last prefix.
			rememberStreamed([row]);
			// Through the store, not the partial channel: a channel frame is buffered behind the
			// webview's own flush window, so a question or approval card patched inside that window
			// would pin above the paragraph — the webview never moves a placed row. A state patch
			// shares the store's total order with everything patched after it, so the finished
			// paragraph is on screen, at its own id, before any card can follow. The seq rides along
			// so the row wins the reducer's merge over the partial prefix frames already pinned.
			// A transcript that already holds the paragraph merges with the streamed row by `ts` at
			// the next refresh, and a second copy on screen could never be removed (the webview never
			// truncates), so only carry it when the projection has nothing to replace it with yet.
			const tail = lastProjected[lastProjected.length - 1];
			const carried =
				tail !== undefined &&
				tail.type === "say" &&
				tail.say === row.say &&
				isSameParagraph(tail.text, row.text);
			if (!carried) {
				store.patch({ clineMessages: composeMessages(lastProjected, [{ ...row, seq: (seq += 1) }]) });
			}
		},
		...(options.streamCoalesceMs !== undefined ? { coalesceMs: options.streamCoalesceMs } : {}),
	});
	// The prompt coordinator must not patch a card past rows that are still streaming: flush them
	// first, so everything on screen when a question or approval is asked stays above it. The webview
	// pins a row where it first arrives and never moves it, so an inverted order is permanent.
	options.interactions?.attachStreamFlush?.(() => {
		if (partial.current().length > 0) {
			partial.flushNow();
		}
	});

	/**
	 * Rows that went out while streaming, newest last, and whether the transcript has taken their id yet.
	 * `PartialStream.end` drops a finished row before the next read produces its authoritative copy, so the
	 * id has to be remembered here: the webview merges by `ts` and never truncates, so a projected row minted
	 * with a fresh one shows the same paragraph twice.
	 */
	const streamedRows: Array<{
		say?: string;
		text: string;
		ts: number;
		adopted: boolean;
		/** Went out through the partial stream, so a copy of it is on screen flagged as still arriving. */
		streamed: boolean;
		/** Already corrected with `partial` cleared (see `collectStaleRows`); corrections are one-shot. */
		retired: boolean;
	}> = [];

	const rememberStreamed = (rows: readonly HostClineMessage[] = partial.current()): void => {
		for (const row of rows) {
			const existing = streamedRows.find((seen) => seen.ts === row.ts);
			if (existing) {
				existing.text = String(row.text ?? "");
				continue;
			}
			streamedRows.push({
				say: row.say,
				text: String(row.text ?? ""),
				ts: row.ts,
				adopted: false,
				streamed: true,
				retired: false,
			});
		}
		if (streamedRows.length > 64) {
			streamedRows.splice(0, streamedRows.length - 64);
		}
	};

	/**
	 * Stop the session the user is leaving without letting it hold up the one they are starting.
	 *
	 * Stopping an interactive session whose loop is parked on a host prompt (an approval or a question nobody
	 * answered) does not finish until that prompt settles. `TaskService.newTask` clears the transcript before
	 * calling this, so an unbounded await produced exactly what was reported from a device: a blank chat, no
	 * request in flight, and no error the user could act on. `newTask` settles pending prompts first; this is
	 * the backstop for any other way a stop can wedge.
	 */
	const stopWithinBudget = async (id: string): Promise<void> => {
		const budgetMs = options.stopPreviousSessionMs ?? 5000;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stalled = new Promise<"stalled">((resolve) => {
			timer = setTimeout(() => resolve("stalled"), budgetMs);
		});
		const outcome = await Promise.race([
			Promise.resolve(core.stop(id)).then(
				() => "stopped" as const,
				() => "failed" as const,
			),
			stalled,
		]);
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		if (outcome === "stalled") {
			warn(`[host-bridge] stopping session ${id} did not finish within ${budgetMs}ms; starting the new task anyway`);
		}
	};

	/**
	 * Streamed rows to publish one last time, complete.
	 *
	 * `partial: true` is how a row tells the webview "still arriving": a thinking row renders expanded with
	 * a shimmering title and its toggle disabled (`ChatRow.tsx`'s reasoning case), a command row spins. The
	 * replica merges rows by `ts` within an epoch and never truncates one, so a streaming row nothing ever
	 * supersedes — the user cancelled mid-block, the turn failed before `assistant-message` persisted it, or
	 * the provider streamed thinking it never wrote down — would claim to be streaming for the rest of the
	 * conversation: an expanded, un-clickable "Thinking…" that outlived its own turn.
	 *
	 * So once a row is no longer live and the transcript read still has not taken its id, it goes back out
	 * with `partial` cleared — collapsed by default and toggleable, exactly what the desktop shows for a
	 * finished thinking block. Each row is corrected once: the webview keeps it from there. The `seq` is
	 * stamped from the same counter the partial channel draws on, because the reducer keeps whichever copy
	 * of a `ts` carries the higher one — an unstamped correction would lose to the streaming row it fixes.
	 */
	const collectStaleRows = (): HostClineMessage[] => {
		const live = new Set(partial.current().map((row) => row.ts));
		const closed: HostClineMessage[] = [];
		for (const seen of streamedRows) {
			if (seen.adopted || seen.retired || !seen.streamed || seen.text.length === 0 || live.has(seen.ts)) {
				continue;
			}
			seen.retired = true;
			closed.push({ ts: seen.ts, type: "say", say: seen.say, text: seen.text, partial: false, seq: (seq += 1) });
		}
		return closed;
	};

	/** The id a streamed paragraph already holds on screen, so the projection takes it over instead of duplicating. */
	const adoptTs = (say: string | undefined, text: string): number | undefined => {
		for (const candidate of streamedRows) {
			if (candidate.adopted || candidate.say !== say || candidate.text.length === 0) {
				continue;
			}
			if (text.startsWith(candidate.text) || candidate.text.startsWith(text)) {
				candidate.adopted = true;
				return candidate.ts;
			}
		}
		return undefined;
	};

	/**
	 * What the webview sees: transcript rows, then whatever is still streaming, then streamed rows closing
	 * for good, then host rows.
	 *
	 * A partial text row and a projected text row are the same paragraph at different ages — display
	 * messages can already carry it while deltas are still arriving. The longer one wins, so the
	 * paragraph never shows up twice and never shortens mid-stream. Host rows (a pending approval, an
	 * answered question) go last, and the webview's first-arrival ordering makes that ordering matter:
	 * a streamed row that first arrived after a card would be pinned below it for the conversation. So
	 * nothing does — a finished block ships its completed row the moment it closes
	 * (`PartialStream.end`), and the coordinator flushes live rows before patching a card.
	 */
	const composeMessages = (
		projected: readonly HostClineMessage[],
		closedRows: readonly HostClineMessage[] = [],
	): HostClineMessage[] => {
		const hostRows = options.interactions?.hostRows() ?? [];
		// A streamed row has to sit *after* something. Its `ts` comes from the wall clock, so a row minted
		// before any transcript row exists sorts above the prompt — and same-epoch webview merges never move
		// it, which is how a half-finished reasoning line ended up as the task header. `startTask` seeds the
		// prompt row and a refresh never clears it (see `doRefresh`), so this only holds before any task at
		// all. Host rows (a pending approval) aren't ordered relative to the transcript, so those go out.
		if (projected.length === 0) {
			return retagCompletionRows([...closedRows, ...eventRows, ...hostRows], finalRowRetags);
		}
		const out: HostClineMessage[] = [...projected];
		for (const row of partial.current()) {
			const tail = out[out.length - 1];
			if (tail && tail.type === "say" && tail.say === row.say && isSameParagraph(tail.text, row.text)) {
				out[out.length - 1] = longerRow(tail, row);
				continue;
			}
			out.push(row);
		}
		// Rows closing for good ride along with the snapshot that noticed them. The replica keys on `ts`, so
		// this updates the copy already on screen in place rather than appending a second one.
		for (const row of closedRows) {
			if (!out.some((existing) => existing.ts === row.ts)) {
				out.push(row);
			}
		}
		// Event-minted rows (compaction dividers, notice info rows) follow the transcript rows read so
		// far: they report work the loop did, and their wall-clock `ts` keeps them below anything the
		// transcript mints afterwards. The webview keys on `ts` and never moves a row it has already
		// placed, so the snapshot's order only decides where a *new* row first lands — which here is
		// always at the bottom, exactly where the event happened.
		for (const row of eventRows) {
			if (!out.some((existing) => existing.ts === row.ts)) {
				out.push(row);
			}
		}
		return retagCompletionRows(hostRows.length > 0 ? [...out, ...hostRows] : out, finalRowRetags);
	};

	/**
	 * Everything a snapshot carries except text that is still arriving.
	 *
	 * Streaming rows go down the dedicated partial channel, so a refresh whose projection has not
	 * moved since the last patch brings nothing new to the screen — yet each one used to re-serialize
	 * and post the entire transcript. Measured on a phone mid-turn: 8–17 frames per second at ~50 KB
	 * each (500–950 KB/s), growing with the conversation. The webview parses every frame and re-renders
	 * the whole list, which is what made scrolling and typing seize up after a few turns.
	 *
	 * Rows still streaming are excluded because their text is on screen already; when the block ends,
	 * the projection takes it over and this signature moves. The row payload is compared in full (less
	 * `seq`/`epoch`, which are per-publish bookkeeping) so a change to any field — command completion,
	 * an image, a tool row's state — forces the snapshot through.
	 */
	const snapshotSignature = (rows: readonly HostClineMessage[]): string => {
		const streaming = new Set(partial.current().map((row) => Number(row.ts)));
		let out = "";
		for (const row of rows) {
			if (streaming.has(Number(row.ts))) {
				continue;
			}
			// `unknown` first: `HostClineMessage` is an interface, so it has no implicit index signature.
			const { seq: _seq, epoch: _epoch, ...content } = row as unknown as Record<string, unknown>;

			out += `${JSON.stringify(content)}\n`;
		}
		return out;
	};
	let lastSnapshotSignature = "";

	/* ---- Event-minted rows: compaction dividers and notice info rows ------------------------
	 *
	 * The desktop mints these inside its message translator as session events arrive
	 * (`message-translator.ts`, `case "notice"` / `finalizeDanglingCompaction`). The projection
	 * here is rebuilt from the SDK on every refresh and cannot carry them, so the adapter keeps
	 * them itself and publishes the moment one changes: a compaction's whole point is that its
	 * progress is visible *while* it runs, and the next coalesced refresh is not soon enough.
	 */

	/** Insert or replace an event row by `ts` (an in-place compaction update), newest last, capped. */
	const putEventRow = (row: HostClineMessage): void => {
		const existing = eventRows.findIndex((candidate) => candidate.ts === row.ts);
		if (existing >= 0) {
			eventRows[existing] = row;
		} else {
			eventRows.push(row);
		}
		if (eventRows.length > 128) {
			eventRows.splice(0, eventRows.length - 128);
		}
	};

	/** Publish the composed transcript with the event rows; same signature gate a refresh uses. */
	const publishEventRows = (): void => {
		const composed = composeMessages(lastProjected);
		const signature = snapshotSignature(composed);
		if (signature === lastSnapshotSignature) {
			return;
		}
		lastSnapshotSignature = signature;
		store.patch({ clineMessages: composed });
	};

	/** One of the desktop coordinator's refusal/failure sentences, as an info row. */
	const pushInfoRow = (text: string): void => {
		putEventRow(buildInfoRow(text, nextTs()));
		publishEventRows();
	};

	/**
	 * The wind-down gate's answer for one config's provider id, or `undefined` when no gate is
	 * attached — no core bundle, or a build with no PostHog key baked in, which is full
	 * functionality by design (the desktop sidecar's no-key behavior).
	 */
	const gateVerdictFor = (providerId: unknown): ClineProviderGateVerdict | undefined => {
		if (!options.clineProviderGate) {
			return undefined;
		}
		return options.clineProviderGate(typeof providerId === "string" ? providerId : undefined);
	};

	/**
	 * Refuse a start the wind-down gate blocked, the way the extension's blocked start reads: the
	 * guidance sentence as an error row under whatever is already on screen (the extension's
	 * `taskErrorText` gives the removal notice no prefix — the sentence *is* the explanation), then
	 * a throw `TaskService` recognizes to settle the phase without a second, generic note. Never
	 * returns.
	 */
	const refuseBlockedProvider = (verdict: { blocked: true; message: string }): never => {
		putEventRow({ ts: nextTs(), type: "say", say: "error", text: verdict.message });
		publishEventRows();
		throw new ClineProviderBlockedError(verdict.message);
	};

	/** Take (and clear) the open compaction divider's `ts` — the translator's `takeOpenCompactionTs`. */
	const takeOpenCompactionTs = (): number | undefined => {
		const ts = openCompactionTs;
		openCompactionTs = undefined;
		return ts;
	};

	/**
	 * Close a still-open compaction divider when the turn ends without its terminal notice (a
	 * mid-compaction abort or error) — the desktop's `finalizeDanglingCompaction`. The mode is
	 * "auto": only the turn-driven compaction can dangle across a turn boundary this way; the
	 * manual one finalizes its own row inside `compactConversation`.
	 */
	const finalizeOpenCompaction = (status: "cancelled" | "failed"): void => {
		releaseCompactionKeepAlive();
		const ts = takeOpenCompactionTs();
		if (ts === undefined) {
			return;
		}
		putEventRow(buildCompactionRow({ status, mode: "auto" }, ts));
		publishEventRows();
	};

	/**
	 * Hold the OS keep-alive for the auto-compaction that is open, and hand it back.
	 *
	 * A divider row is the only record an auto-compaction leaves in the host, and its notice can land at a moment when
	 * nothing else claims the app is busy: the turn that triggered it settles while its summarizer is still running, or
	 * the notice arrives on a session with no turn at all. Both leave the phase `idle` — where Android takes the
	 * foreground service and the wake lock away, so minimizing mid-compaction hands the process to the low-memory
	 * killer and the CPU sleeps under the summarizer's socket. Held per open divider, released by whichever of the
	 * terminal notice / turn end lands first; see `TurnTracker.holdWork`.
	 */
	const holdCompactionKeepAlive = (): void => {
		compactionKeepAlive ??= tracker.holdWork();
	};

	/** Give back the auto-compaction's keep-alive. Safe to call when none is held. */
	const releaseCompactionKeepAlive = (): void => {
		compactionKeepAlive?.();
		compactionKeepAlive = undefined;
	};

	/**
	 * One status notice in, zero or more rows out — the desktop translator's `case "notice"`
	 * verbatim: a compaction notice becomes a divider row updated in place (the open one keeps
	 * its `ts`), the known-internal diagnostic is dropped, and every other notice — status or
	 * not — falls through to an info row so nothing vanishes silently.
	 */
	const handleStatusNotice = (inner: Record<string, unknown>): void => {
		const message = typeof inner.message === "string" ? inner.message : "";
		if (inner.noticeType === "status") {
			const info = parseCompactionNoticeMetadata(inner.metadata);
			if (info) {
				if (info.status === "started") {
					openCompactionTs = nextTs();
					// The summarizer request this notice announces has not started yet — it begins after this returns,
					// and may run long after the turn that triggered it settled. Nothing else in the host knows work is
					// about to be happening, so the divider's own opening is what keeps the app awake for it.
					holdCompactionKeepAlive();
					putEventRow(buildCompactionRow(info, openCompactionTs));
				} else {
					releaseCompactionKeepAlive();
					const ts = takeOpenCompactionTs() ?? nextTs();
					putEventRow(buildCompactionRow(info, ts));
				}
				publishEventRows();
				return;
			}
			if (isInternalStatusNotice(message)) {
				return;
			}
		}
		putEventRow(buildInfoRow(message, nextTs()));
		publishEventRows();
	};

	/**
	 * Whether the turn is over without having produced its own final-message row: stopped mid-stream, blocked on
	 * an ask, cancelled, or ended by the completion tool all answer "no".
	 */
	const turnEndedQuietly = (): boolean =>
		!turnInFlight && !awaitingResume && !completionSeenThisTurn && !isPendingAskPhase(tracker.current());

	const doRefresh = async (): Promise<void> => {
		if (!sessionId) {
			return;
		}
		// The session this read belongs to and the screen's fence, captured before the await: a read that
		// outlives either was started for a conversation the screen no longer shows. Publishing it anyway
		// would stamp its rows into the *new* epoch — and the webview merges same-epoch transcripts and never
		// truncates, so the conversation the user just cleared would be back on screen for good. That is what
		// made the X button's first click read as "the task reloaded instead of clearing".
		const sessionAtStart = sessionId;
		const epochAtStart = store.getTranscriptEpoch();
		const display = await core.readDisplayMessages(sessionId);
		if (sessionId !== sessionAtStart || store.getTranscriptEpoch() !== epochAtStart) {
			return;
		}
		const projected = projectDisplayMessages(display, {
			// The allocator, not the clock: rows minted here must not collide with ids already published for
			// streamed or optimistic rows, which also come from `nextTs`.
			baseTs: nextTs(),
			// The store owns the fence: rows must carry the one the published snapshot carries, or the
			// webview's reducer drops them as stale (and a cleared transcript could never be replaced).
			epoch: epochAtStart,
			startSeq: seq,
			identity: rowIdentity,
			adoptTs,
			// An approval card stands in for its tool row while it is open and hands over its id once the
			// user answers, so the transcript row lands on top of the card instead of beside it.
			toolRowLifecycle: options.interactions
				? {
						isPending: (callId) => options.interactions?.pendingToolCallId?.() === callId,
						claim: (callId) => options.interactions?.claimRetiredRow?.(callId),
						wasDenied: (callId) => options.interactions?.wasDenied?.(callId) === true,
					}
				: undefined,
			// Rows speak the workspace's relative paths; see `ProjectOptions.cwd`.
			cwd: primaryWorkspaceRoot(store.get()),
		});
		seq = projected.nextSeq;
		// Whether this turn finished with a final message is a property of the transcript, so it is read
		// here rather than guessed from events — and before any early return below, or a quiet turn would
		// report whatever the previous one ended with.
		completionSeenThisTurn = projected.completedThisTurn;
		// The turn's failure notice, read off the same projection: a terminal error is a property of the
		// transcript (the runtime's `displayRole: "error"` message), so it is settled here rather than from
		// the event that announced it. See `settleTurnEnd` and the retag gate below.
		erroredThisTurn = projected.erroredThisTurn;
		// A turn that has not persisted anything yet reads back empty — display messages land at

		// `iteration_end`. Overwriting with nothing would erase the prompt row this adapter put on screen at
		// start, and `composeMessages` holds streamed rows back while the projection is empty (their
		// wall-clock `ts` would sort them above the prompt). Together that made every reply invisible until
		// the turn ended — text appearing in one shot, with no typing in between.
		if (projected.messages.length > 0) {
			lastProjected = projected.messages;
		}
		// Whatever this read did not take over is as finished as it is going to get, so it stops being
		// published as a streaming row. Collected before the patch: the snapshot has to carry the correction.
		const closing = collectStaleRows();
		let composed = composeMessages(lastProjected, closing);
		// A turn that stopped on plain text still ended with a final message, so crown its last text row the
		// completion row — the same inference desktop's `done` handler makes, and the only way an ordinary reply
		// gets the "Completed" box. Gated on the turn being genuinely over: mid-stream, blocked on an ask,
		// cancelled, or ended by the completion tool (which already rendered its own box) must not promote.
		// A turn that ended on a terminal error must never promote either — its last row is the failure notice,
		// and crowning it is exactly the "API error rendered as a Completed reply" bug. The same goes for a turn
		// the lost connection stopped: its last row is the connection error.
		if (turnEndedQuietly() && !erroredThisTurn && !connectionLostAbort) {
			const finalTs = turnFinalTextTs(composed);
			if (finalTs !== undefined && finalTs !== promotedFinalTsThisTurn) {
				const say = turnFinalSay(store.get().mode);
				promotedFinalTsThisTurn = finalTs;
				finalRowRetags.set(finalTs, say);
				composed = composed.map((row) => (row.ts === finalTs && row.say === "text" ? { ...row, say } : row));
			}
		}
		// Skip the snapshot when only in-flight text moved — see `snapshotSignature`. A row closing for
		// good is part of `composed` and was excluded while it streamed, so a correction always changes
		// the signature and never gets swallowed here.
		const signature = snapshotSignature(composed);
		if (signature === lastSnapshotSignature) {
			return;
		}
		lastSnapshotSignature = signature;
		store.patch({ clineMessages: composed });
		if (projected.unrenderedToolResults > reportedToolResults) {
			reportedToolResults = projected.unrenderedToolResults;
			// Intentional, but it should not be mysterious: a turn of reads and edits shows the
			// tool rows only, since pasting file contents into chat would bloat every snapshot.
			warn(
				`[host-bridge] ${projected.unrenderedToolResults} successful tool result(s) are intentionally ` +
					`not rendered (the tool row already names the action).`,
			);
		}
	};

	/**
	 * `doRefresh` with a bounded retry, for the callers that run at a turn boundary, where no further
	 * event will ever re-trigger the read: the settle read and the `ended` refresh are the last chances
	 * to carry the turn's tail into the store, and one transient failure — the bridge still waking from
	 * doze, the target reconnecting mid-minimize — used to strand the store one message behind the
	 * session file for the rest of the conversation. The screen then came back from a minimized turn
	 * missing the final reply (a page-side repair compares the page against the store and cannot see a
	 * stale store, and the resume reseed raced the same flaky read), until the user reopened the task by
	 * hand. `startTask`'s own read deliberately does NOT use this: a conversation whose first read fails
	 * is a conversation the caller must know about, and a retry there would hide it behind a resolved
	 * start.
	 */
	const doRefreshWithRetry = async (attempt = 1): Promise<void> => {
		try {
			await doRefresh();
		} catch (error) {
			warn(
				`[host-bridge] the turn-boundary transcript read failed (attempt ${attempt}): ${String(error)}`,
			);
			if (attempt <= 3) {
				await new Promise((resolve) => setTimeout(resolve, 750 * attempt));
				return doRefreshWithRetry(attempt + 1);
			}
			warn(`[host-bridge] giving up on the turn-boundary transcript read after ${attempt} attempts`);
		}
	};

	/** Coalesce bursts of events into one read, but never drop the last one. */
	const scheduleRefresh = (): void => {
		if (refreshTimer !== undefined) {
			refreshQueued = true;
			return;
		}
		refreshTimer = setTimeout(() => {
			refreshTimer = undefined;
			const trailing = refreshQueued;
			refreshQueued = false;
			void doRefresh().finally(() => {
				if (trailing) {
					scheduleRefresh();
				}
			});
		}, 0);
	};

	/**
	 * Where the footer sits once a turn stops, mirroring the desktop's turn-end rule
	 * (`sdk-session-event-coordinator.ts`): a cancelled turn stays resumable, a turn blocked on an ask keeps
	 * that phase, and "Start New Task" is offered only for a turn that ended with the completion tool — a
	 * model that simply stopped talking has not finished anything.
	 *
	 * The plain-stop case lands on `idle` rather than desktop's `awaiting_followup`. The composer is the
	 * same either way (`buttonConfig.ts` gives neither a primary button, and `useMessageHandlers.ts` accepts
	 * input in both), but on Android `awaiting_followup` additionally means "keep the foreground service up
	 * and post a 'Cline has a question' heads-up", which would fire after every ordinary reply. `idle` is
	 * also what opening a stored task publishes for this same situation, so the two agree.
	 */
	const settleTurnEnd = (): void => {
		// `turnInFlight` first: the settle runs after a transcript read (see `settleAfterRead`), and a
		// queued prompt can start the next turn while that read is in flight. Stamping the ended turn's
		// phase over the new turn's "Thinking…" would put the composer under work that is running.
		if (turnInFlight || awaitingResume || isPendingAskPhase(tracker.current())) {
			return;
		}
		// A boundary can settle twice — the envelope's own read and a send's post-await safety net — and
		// a second settle on unchanged evidence must not churn `seq` or re-fire the phase listener.
		// A terminal error outranks both: the turn did finish, but on a failure notice, so the footer offers
		// Retry rather than Start New Task (completed) or nothing (idle). Mirrors desktop, whose turn-state
		// coordinator lands a seen terminal error on `error` (`wasErrorSeen` -> the `api_req_failed` footer).
		// A turn the lost connection stopped is the same kind of terminal error — it did not complete, and
		// Retry is the offer that continues it.
		const next: TurnPhase =
			erroredThisTurn || connectionLostAbort ? "error" : completionSeenThisTurn ? "completed" : "idle";
		if (tracker.current() === next) {
			return;
		}
		tracker.setPhase(next);
	};

	/**
	 * Settle the turn boundary off the transcript's last word, not off the event that announced it.
	 *
	 * The completion tool's row lands moments before the runtime flips the session idle, but
	 * `completionSeenThisTurn` only updates inside `doRefresh` — a debounced, async read. Settling
	 * straight off the boundary event reads the previous refresh's value, and a turn that ended with
	 * the completion tool then classifies as a plain stop: the footer loses "Start New Task", and the
	 * end-of-turn notification — which only fires for a phase the app has attention copy for — never
	 * fires at all. The read is local and a boundary happens once per turn, so waiting it out costs
	 * nothing the footer can feel.
	 */
	const settleAfterRead = (): void => {
		void doRefreshWithRetry().finally(() => settleTurnEnd());
	};

	const handleEvent = (event: AgentEvent): void => {
		switch (event.type) {
			case "ended":
				// The transcript is authoritative once the turn closes; drop the live rows so the
				// final snapshot cannot carry a half-finished paragraph alongside the real one.
				turnInFlight = false;
				turnRequested = false;
				lastBoundaryAtMs = Date.now();
				partial.reset();
				// A compaction divider still open when the session ends never got its terminal
				// notice (the stop aborted it); close it the way the desktop's `done` handler does.
				finalizeOpenCompaction("cancelled");
				// A turn the lost connection stopped keeps its error phase: the runtime's own end reason —
				// usually "aborted", because the host aborted it — describes how it stopped, not why.
				if (!awaitingResume && !connectionLostAbort) {
					tracker.setPhase(options.classifyEnd?.(event.payload.reason) ?? phaseForEndReason(event.payload.reason));
				}

				void doRefreshWithRetry();
				return;
			case "status": {
				// An interactive session has no `ended` between turns: it flips `running` → `idle` each time
				// the model stops (`completeInteractiveTurn` → `markTurnIdle`) and only ends when the host
				// stops it. So this is where a turn boundary shows up, and the phase has to follow it —
				// otherwise the footer would sit on "Thinking…" forever after a reply.
				const status = event.payload.status;
				if (status === "idle") {
					// The boundary an interactive turn closes on. Whatever a caller was waiting for,
					// it is owed no more.
					turnInFlight = false;
					turnRequested = false;
					lastBoundaryAtMs = Date.now();
					partial.reset();
					// The interactive-session twin of the `ended` guard above: a compaction aborted
					// mid-flight surfaces here as the turn boundary instead of as a session end.
					finalizeOpenCompaction("cancelled");
					// The phase follows the transcript's last word, not this envelope: the completion
					// tool's row lands a beat before the runtime goes idle, and the read that carries it
					// is debounced and async. See `settleAfterRead`.
					settleAfterRead();
				} else if (status === "running" || status === "starting") {
					if (awaitingResume || connectionLostAbort) {
						// A cancelled turn draining, or a turn the lost connection already stopped: following
						// it would put Thinking… and Cancel back over work the user cannot continue.
						scheduleRefresh();
						return;
					}
					if (!turnRequested && lastBoundaryAtMs !== null) {
						// A turn status for a turn the host did not request: a drained queued prompt (the
						// runtime starts it itself when the previous turn ends) or a stray envelope from a
						// session the runtime kept alive. Log what arrived and against what — the gap since
						// the boundary is what tells a drain (milliseconds) from a stray (minutes).
						warn(
							`[host-bridge] status '${status}' for session ${sessionId ?? "?"} with no turn ` +
								`requested (phase '${tracker.current() ?? "?"}', turnInFlight=${turnInFlight}, ` +
								`${Date.now() - lastBoundaryAtMs}ms since the last boundary)`,
						);
					}
					turnInFlight = true;

					if (isPendingAskPhase(tracker.current())) {
						scheduleRefresh();
					} else {
						tracker.setPhase("streaming");
					}
				} else {
					scheduleRefresh();
				}
				return;
			}

			case "stream_delta":
				partial.delta(event.payload.kind, event.payload.chunk, event.payload.accumulated);
				return;
			case "stream_end":
				partial.end(event.payload.kind, event.payload.text);
				scheduleRefresh();
				return;
			case "chunk":
			default:
				// Anything structural triggers a (coalesced) re-read of the transcript.
				scheduleRefresh();
		}
	};

	/** SDK envelopes in, host behavior out; unmapped variants still refresh the transcript. */
	const handleEnvelope = (envelope: CoreSessionEventLike): void => {
		const eventSessionId = (envelope.payload as { sessionId?: unknown } | undefined)?.sessionId;
		// The conversation the user left is still tearing down and its events arrive here — dropping them is
		// what keeps that transcript, and the phase change that comes with it, out of the new one.
		if (typeof eventSessionId === "string" && eventSessionId === abandonedSessionId) {
			return;
		}
		if (startingSession && sessionId === null) {
			if (typeof eventSessionId === "string") {
				// `core.start` resolves only when the turn ends, so this is the first chance to learn the
				// id — and without it every refresh during the turn would have nothing to read. Any id that
				// gets this far is not the abandoned one (that case returned above), so the fence moves on.
				sessionId = eventSessionId;
				abandonedSessionId = null;
				// The id this adapter reports is the live session's now: a Cancel from here on aborts it
				// directly instead of being held for the start. See `startWarmup` and `abortTask`.
				startWarmup = false;
				if (pendingStartAbort) {
					pendingStartAbort = false;
					// Cancel was pressed before there was an id to abort. Honour it now, or the turn runs to
					// completion under a footer that already says Resume Task.
					void Promise.resolve(core.abort(sessionId)).catch(() => undefined);
				}
				// Announce the adopted id so the host can publish it as the session on screen now, instead
				// of when `core.start` resolves: the record is already in the session store (the runtime
				// persists it at turn start), and a publish that waits for the turn to end leaves the task
				// header's delete button grayed out for the whole first turn. Once per start — this block's
				// `sessionId === null` gate keeps later events for the same session from reaching it.
				options.onSessionIdAdopted?.(eventSessionId);
			}
		}
		// Notices and the turn's terminal events mint or close rows of their own — compaction
		// dividers — beyond the transcript refresh, at exactly the point the desktop's message
		// translator acts on them. `toHostEvent` still runs below and maps these envelopes as
		// usual (a notice maps to nothing, so the coalesced refresh still fires; harmless, and it
		// keeps the transcript and the divider consistent).
		const notice = innerAgentEventOfType(envelope, "notice");
		if (notice) {
			handleStatusNotice(notice);
		}
		if (innerAgentEventOfType(envelope, "done")) {
			// A divider still open when the turn ends means the compaction was aborted mid-flight.
			finalizeOpenCompaction("cancelled");
		}
		// Desktop parity: the message translator resets its streaming state on every
		// `iteration_start` (`message-translator.ts`), so a new attempt opens fresh rows instead of
		// appending to ones the previous iteration left open. An iteration can end without a
		// `content_end` — a steered request has its reasoning parts dropped from the recorded
		// message — and without this reset the next iteration's reasoning concatenates onto the
		// still-open row, showing the previous attempt's fragments over and over. The envelope maps
		// to no host event, so the coalesced refresh below still runs.
		if (innerAgentEventOfType(envelope, "iteration_start")) {
			partial.reset();
		}
		const errorEvent = innerAgentEventOfType(envelope, "error");
		if (errorEvent && errorEvent.recoverable !== true) {
			// Recoverable errors keep the turn alive (the desktop translator's guard), so they must
			// not close a divider that is still legitimately running.
			finalizeOpenCompaction("failed");
		}
		const mapped = toHostEvent(envelope);
		if (mapped) {
			handleEvent(mapped);
			return;
		}
		scheduleRefresh();
	};

	/**
	 * Stop whatever session is live so a new conversation can take its place.
	 *
	 * Unsubscribing first matters: `stop` emits `ended`, whose refresh would read the old transcript back into the
	 * conversation that is about to be shown. That session's teardown events keep arriving afterwards, which is what
	 * `abandonedSessionId` filters.
	 */
	/**
	 * Mirrors `createModeSwitchNoticeTracker`'s reduce, scoped to the session the switch happened
	 * on: a stale notice for another conversation is superseded rather than merged, and a round
	 * trip back to the pending notice's origin cancels it.
	 */
	const recordModeSwitchNotice = (
		sessionId: string,
		notice: { from: "plan" | "act"; to: "plan" | "act" },
	): void => {
		if (notice.from === notice.to) {
			return;
		}
		if (pendingModeNotice && pendingModeNotice.sessionId !== sessionId) {
			pendingModeNotice = null;
		}
		if (pendingModeNotice) {
			pendingModeNotice =
				pendingModeNotice.from === notice.to ? null : { ...pendingModeNotice, to: notice.to };
			return;
		}
		pendingModeNotice = { sessionId, ...notice };
	};

	/**
	 * Polls `predicate` until it holds or the budget runs out. The waits a mode switch needs (a
	 * start finishing its warm-up, an aborted turn reaching its boundary) both settle through
	 * session events this adapter already handles, so there is no promise to await — and a stuck
	 * runtime must not hold the switch hostage forever. The desktop bounds the same waits
	 * (`togglePlanActMode`'s `waitForSessionStarts`, `waitForTurnSend`'s 3s).
	 */
	const waitUntil = async (predicate: () => boolean, budgetMs: number): Promise<boolean> => {
		const deadline = Date.now() + budgetMs;
		while (!predicate() && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return predicate();
	};

	const retireActiveSession = async (): Promise<void> => {
		// Leaving a conversation ends any claim on it — a cancel, or a turn stopped by a lost connection —
		// wherever the next one starts.
		awaitingResume = false;
		// A start in progress owns the claim, though: `startTask` retires the old conversation *inside*
		// its warm-up, and a loss reported in that window belongs to the start's refusal, not to the
		// conversation being left — clearing it here would settle the refusal onto `idle` with the red
		// row already on screen.
		if (!startWarmup) {
			connectionLostAbort = false;
		}

		pendingStartAbort = false;
		if (!sessionId) {

			return;
		}
		const previous = sessionId;
		sessionId = null;
		abandonedSessionId = previous;
		unsubscribe?.();
		unsubscribe = null;
		await stopWithinBudget(previous);
	};

	/**
	 * Hand a follow-up to a live session, putting its row on screen first.
	 *
	 * A follow-up sent into an idle session runs its entire turn inside this promise: `runTurn` awaits
	 * `completeInteractiveTurn`, so the turn's `status: idle` envelope can arrive before `send` resolves. Marking the
	 * boundary as owed first is what lets the check at the end tell that case apart from a message queued into a turn
	 * that is still running.
	 *
	 * The row goes up *before* its turn can stream a single row. `ts` is both the webview's merge key and its order:
	 * `applyMessage` appends any row with an unseen `ts` and never re-sorts or truncates within an epoch, so leaving
	 * this to the transcript put the reply out first (streaming mints as it goes) and the user's own message in
	 * afterwards — a response rendered above the request that caused it, permanently. Minting here gives the request
	 * the lower id; `adoptTs` passes it to the projected row when the transcript catches up, so it is not duplicated.
	 * Same mechanism as the prompt row in `startTask`.
	 */
	/**
	 * Puts the user's own row on screen before its turn can stream a single row, and remembers its
	 * `ts` so the projection adopts it when the transcript catches up instead of minting a twin.
	 * The attachments ride on the row for the same reason as `startTask`'s prompt row: they are what
	 * confirms the page's optimistic copy of this submission.
	 */
	const echoPromptRow = (
		rowSay: "task" | "user_feedback",
		feedbackText: string,
		attachments?: { images?: string[]; files?: string[] },
	): void => {
		// The wall clock can land on a millisecond a row already on screen holds — an edit mints this
		// row within the same millisecond as the fence that published the prefix — and `ts` is the
		// webview's key: a collision overwrites one of the two. Clear whatever is on screen instead.
		const screenMax = (store.get().clineMessages as Array<{ ts?: number }>).reduce(
			(max, row) => Math.max(max, row.ts ?? 0),
			0,
		);
		const feedbackRow: HostClineMessage = {
			ts: Math.max(nextTs(), screenMax + 1),
			type: "say",
			say: rowSay,
			text: feedbackText,
			...(attachments?.images?.length ? { images: attachments.images } : {}),
			...(attachments?.files?.length ? { files: attachments.files } : {}),
		};
		lastProjected = [...lastProjected, feedbackRow];
		streamedRows.push({
			say: rowSay,
			text: feedbackText,
			ts: feedbackRow.ts,
			adopted: false,
			// Published once and never as a streaming row, so there is no `partial` flag to clear.
			streamed: false,
			retired: false,
		});
		store.patch({ clineMessages: composeMessages(lastProjected) });
	};

	const sendFollowUp = async (
		id: string,
		text: string,
		attachments?: { images?: string[]; files?: string[] },
		/**
		 * The `say` the row goes up under. A follow-up is feedback mid-conversation; the edited
		 * first message of a regenerated conversation is its task, and the projection issues the
		 * opening user row as `task` too (`taskRowEmitted` in `display-mapping.ts`) — seeding the
		 * same `say` is what lets `adoptTs` recognize the row when the transcript catches up.
		 */
		rowSay: "task" | "user_feedback" = "user_feedback",
		/**
		 * Whether the row goes on screen. A user-typed follow-up always does — it is the bubble the
		 * page confirms its optimistic copy against. The auto-continuation's canned prompt does
		 * not: the desktop sends it without echoing, and `isSyntheticUserMessage` keeps it out of
		 * the history's visible-user-message count, so a screen row for it would shift the message
		 * editor's ordinals. An attachment-only continuation still echoes — the attachments are a
		 * bubble.
		 */
		echoRow: boolean = true,
	): Promise<void> => {
		turnInFlight = true;
		turnRequested = true;
		// Anything the user sends from here on is a new turn: the previous one's final message and any
		// cancel that preceded it stop governing what the footer says.
		completionSeenThisTurn = false;
		erroredThisTurn = false;

		awaitingResume = false;
		// The Retry, or any typed follow-up, is a new turn: the connection loss that stopped the last one
		// must not settle this one's boundary onto error.
		connectionLostAbort = false;
		// A fresh turn looks for its own final row; the last one's box stays where it is.
		promotedFinalTsThisTurn = undefined;
		// A mode switch recorded for this session rides on the model-bound prompt as a <mode_notice>
		// (the desktop stamps it the same way in `fireAndForgetSend`); the on-screen row stays the
		// plain text the user typed, and the display path strips notices off persisted rows anyway.
		const notice = pendingModeNotice?.sessionId === id ? pendingModeNotice : null;
		if (notice) {
			pendingModeNotice = null;
		}
		const feedbackText = displayUserText(text);

		if (echoRow && feedbackText.length > 0) {
			echoPromptRow(rowSay, feedbackText, attachments);
		}
		await Promise.resolve(
			core.send({
				sessionId: id,
				prompt: notice ? `${formatModeSwitchNotice(notice.from, notice.to)}\n${text}` : text,
				...(attachments?.images?.length ? { userImages: attachments.images } : {}),
				...(attachments?.files?.length ? { userFiles: attachments.files } : {}),
			}),
		);
		// The reply finished while we were awaiting it and nothing else claimed the boundary: land the phase now, or
		// the footer keeps showing Thinking… + Cancel for a turn that is already over. Off a fresh read, for the
		// same reason the boundary uses one — see `settleAfterRead`.
		if (!turnInFlight && tracker.current() === "streaming") {
			settleAfterRead();
		}
		scheduleRefresh();

	};

	return {
		async startTask(input: StartTaskInput): Promise<string> {
			const generation = ++startGeneration;
			// From here the id this adapter reports names the conversation being retired, not the one about to
			// run — a Cancel in this window holds its intent for the start instead of aborting that stale id.
			// See `startWarmup` and `abortTask`.
			startWarmup = true;
			// Before the config is read: `buildConfig()` snapshots the MCP tool cache, which boot may still be filling. Never
			// let a hook's failure cost the user their message.
			await options.beforeStart?.().catch(() => undefined);
			if (cancelledStartGeneration === generation) {
				// Cancelled during the warm-up above — after the RPC cleared the transcript, before there was a
				// session to abort. Starting anyway is what made Cancel look ignored: the run began seconds later
				// and its own events walked the footer off Resume Task, ending on Start New Task for work nobody
				// let run. Nothing reached the runtime, so there is nothing to resume either — the composer is
				// what the user needs back, and `TaskService` says so in the transcript.
				startWarmup = false;
				cancelledStartGeneration = -1;
				pendingStartAbort = false;
				awaitingResume = false;
				forgetTranscript();
				partial.reset();
				// A connection loss reported during the warm-up stops the start for the same reason Cancel
				// does — but the phase it leaves is the error one, because the red row on screen says why.
				tracker.setPhase(connectionLostAbort ? "error" : "idle");
				return "";
			}
			// Interactive sessions outlive their turn, so the conversation being left still holds a live session.
			await retireActiveSession();
			// A Cancel that landed while the retirement was stopping the old session is still this start's
			// Cancel: the check above ran before the retire, and stopping the previous session can take
			// seconds. Starting anyway would begin the run under a footer that already says Resume Task — the
			// same "Cancel looks ignored" the early refusal exists for, and the retire already stopped the
			// conversation being left, so the refusal settles it the same way.
			if (pendingStartAbort || cancelledStartGeneration === generation) {
				startWarmup = false;
				cancelledStartGeneration = -1;
				pendingStartAbort = false;
				awaitingResume = false;
				forgetTranscript();
				partial.reset();
				// Same as the early refusal above: a loss stops the start, and leaves the error phase.
				tracker.setPhase(connectionLostAbort ? "error" : "idle");
				return "";
			}
			// A new session is a new conversation: drop the previous one's cached transcript and row
			// identity before anything can stream. Otherwise the first patch of the new turn composes
			// `lastProjected` — the conversation the user just cleared — back onto the screen.
			forgetTranscript();
			partial.reset();
			completionSeenThisTurn = false;
			erroredThisTurn = false;
			awaitingResume = false;
			// A new task is a new conversation: whatever the last one ended on — including a lost
			// connection — must not settle this one's boundary.
			connectionLostAbort = false;

			// Put the prompt on screen now, the way the desktop does. Until the transcript's first read there
			// is nothing to anchor a row, so whatever publishes next — an approval card, a streamed paragraph —
			// takes the top slot and keeps it: same-epoch webview merges never reorder. `adoptTs` hands this id
			// to the projected task row when the transcript catches up, so it is not duplicated.
			const promptText = displayUserText(input.text);
			// Attachments ride on the row the page sees, the way the desktop's initial task message
			// carries them: the webview clears its optimistic copy of this submission only against a
			// row whose text, images and files all match, and a row without them leaves that copy on
			// screen as a second copy of the prompt for the rest of the conversation.
			const promptRow: HostClineMessage = {
				ts: nextTs(),
				type: "say",
				say: "task",
				text: promptText,
				...(input.images?.length ? { images: input.images } : {}),
				...(input.files?.length ? { files: input.files } : {}),
			};
			lastProjected = [promptRow];
			streamedRows.push({
				say: "task",
				text: promptText,
				ts: promptRow.ts,
				adopted: false,
				// The prompt never goes out as a streaming row, so it has no `partial` flag to clear.
				streamed: false,
				retired: false,
			});
			store.patch({ clineMessages: composeMessages(lastProjected) });
			// The wind-down gate runs where the extension's does — after the prompt is on screen,
			// before any session starts — so a blocked task reads as prompt + guidance row rather
			// than a session that quietly refused. The prompt row stays up: the extension's blocked
			// start shows the prompt as the task row with the refusal underneath it.
			const config = options.buildConfig();
			const blocked = gateVerdictFor(config.providerId);
			if (blocked?.blocked) {
				startWarmup = false;
				refuseBlockedProvider(blocked);
			}
			// Subscribe *before* starting. `core.start` resolves only when the turn ends, so subscribing
			// afterwards meant nothing reached the screen while the agent worked: the chat sat on
			// "Thinking…", and an approval card arrived as the transcript's only row — no prompt above it.
			startingSession = true;
			// `core.start` resolves when the turn ends, so the boundary is owed from here on — including
			// for a session that never emits one because it was stopped instead of finished.
			turnInFlight = true;
			turnRequested = true;
			unsubscribe ??= core.subscribe(handleEnvelope);
			const started = await core
				.start({
					config,
					prompt: input.text,
					// A chat, not a one-shot run. Without this the runtime treats the session as a single
					// turn: `finalizeSingleRun` shuts it down and deletes it the moment the reply ends, so the
					// next message (`TaskService.askResponse` → `core.send`) died on `SessionNotFoundError`
					// and the composer looked dead. Interactive is what the CLI's TUI runs on, and it also
					// gives a message typed mid-turn queued delivery instead of an error.
					interactive: true,
					...(input.images?.length ? { userImages: input.images } : {}),
					...(input.files?.length ? { userFiles: input.files } : {}),
				})
				.finally(() => {
					startingSession = false;
					startWarmup = false;
				});
			sessionId = started.sessionId;
			// The live session is known now; nothing from the one we left can be mistaken for it.
			abandonedSessionId = null;
			await doRefresh();
			return started.sessionId;
		},

		/**
		 * Continue a conversation that is on screen from history but no longer resident in the runtime.
		 *
		 * Opening a stored task only reads its transcript; the session behind it was stopped when its turn ended, and
		 * `stop` is terminal. The runtime's resume start is the way back in: name the existing session id in the
		 * config, hand its canonical messages to `initialMessages`, start it interactive with no prompt, then send the
		 * follow-up. History keeps one entry for the conversation and the reply appends to the same transcript — which
		 * is what makes a chat opened from history behave like a chat at all.
		 */
		async continueStoredSession(
			id: string,
			text: string,
			attachments?: { images?: string[]; files?: string[] },
		): Promise<string> {
			if (!core.readMessages) {
				throw new Error("This runtime cannot read a stored transcript, so the conversation cannot be reopened.");
			}
			// The wind-down gate runs before anything else — the extension checks before tearing a
			// running session down, and the retire below is the teardown. A blocked resume leaves the
			// conversation on screen untouched, with the guidance row under it.
			const config: Record<string, unknown> = { ...options.buildConfig(), sessionId: id };
			const blocked = gateVerdictFor(config.providerId);
			if (blocked?.blocked) {
				refuseBlockedProvider(blocked);
			}
			// The id this adapter reports names the conversation being retired until the resume start reveals
			// the new one — a Cancel in that window holds its intent for the start. See `startWarmup`.
			startWarmup = true;
			// Retire before the read, for the reason `editAndRegenerate` documents: the await is a window
			// in which a straggler from the conversation being left can republish its transcript into the
			// epoch the reopen just fenced.
			await retireActiveSession();
			let stored: readonly unknown[];
			try {
				stored = await core.readMessages(id);
			} catch (error) {
				startWarmup = false;
				throw error;
			}
			if (!stored || stored.length === 0) {
				startWarmup = false;
				throw new Error(`Session ${id} has no stored messages to continue from.`);
			}
			// Deliberately not `forgetTranscript()`: the rows already on screen belong to this conversation. Dropping
			// their identity would mint a fresh `ts` for every one of them on the next read, and a same-epoch webview
			// merge never truncates — the whole transcript would appear twice, permanently.
			partial.reset();
			startingSession = true;
			unsubscribe ??= core.subscribe(handleEnvelope);
			const started = await core
				.start({
					config,
					initialMessages: stored,
					interactive: true,
				})
				.finally(() => {
					startingSession = false;
					startWarmup = false;
				});
			sessionId = started.sessionId || id;
			abandonedSessionId = null;
			// A resume start carries no prompt — that is what makes it reuse the stored artifacts — so the message the
			// user typed goes in as an ordinary follow-up, which also puts its row on screen before any reply can stream.
			await sendFollowUp(sessionId, text, attachments);
			return sessionId;
		},

		/**
		 * Edit a past user message and regenerate: truncate the conversation immediately before it
		 * and restart from the edited text.
		 *
		 * The desktop's counterpart (`SdkController.performEditMessageAndRegenerate`) maps the edited
		 * display row to the canonical history by ordinal, seeds a fresh session with everything
		 * before it, and sends the edited prompt. Same shape here, using the runtime's seeding start
		 * as the mechanism: a start that names no session id but carries `initialMessages` creates a
		 * brand-new conversation persisted from those messages right away (`ensureSessionPersisted`
		 * + `persistSessionMessages` in `local-runtime-host.ts`), so the regenerated chat is its own
		 * history entry and the replaced one survives — the desktop's fork semantics.
		 *
		 * The rebuilt session is titled the way the desktop titles it (`historyTitle`): the first
		 * user message's text — the title the replaced task carries — unless the opening message is
		 * the one edited. A seeded start carries no prompt, and the runtime backfills the title of
		 * a promptless session from the first prompt sent into it; without the title at start that
		 * prompt is the edited message, and the pair lands in history under two different titles —
		 * two chats that read as unrelated instead of one conversation's original and edited half.
		 */
		async editAndRegenerate(input: EditAndRegenerateInput): Promise<string> {
			if (!core.readMessages) {
				throw new Error("This runtime cannot read a stored transcript, so the conversation cannot be edited.");
			}
			// The wind-down gate, before any teardown — same placement as `continueStoredSession`.
			// `TaskService` asks `checkProviderGate` before it fences the transcript, so in the RPC
			// path this is the second line of defense, not the first.
			const config = options.buildConfig();
			const blocked = gateVerdictFor(config.providerId);
			if (blocked?.blocked) {
				refuseBlockedProvider(blocked);
			}
			// The id this adapter reports names the conversation being replaced until the restart reveals the
			// new one — a Cancel in that window holds its intent for the start. See `startWarmup`.
			startWarmup = true;
			// Retire the conversation being replaced *before* reading its transcript. The read is an
			// await, and until `retireActiveSession` runs the adapter still names the old session and is
			// still subscribed to it: a straggler envelope in that window republishes the old transcript
			// into the new epoch — a notice mints an info row through `publishEventRows`, which carries no
			// session or epoch guard of its own — and a same-epoch webview merge never truncates, so the
			// replaced exchange stays on screen for good. Retiring first closes the window: the read's own
			// session is `abandonedSessionId` from here on, its envelopes are dropped, and every refresh
			// early-returns while `sessionId` is null.
			await retireActiveSession();
			let stored: readonly unknown[];
			try {
				stored = await core.readMessages(input.sessionId);
			} catch (error) {
				startWarmup = false;
				throw error;
			}
			if (!stored || stored.length === 0) {
				startWarmup = false;
				throw new Error(`Session ${input.sessionId} has no stored messages to edit from.`);
			}
			// The ordinal the webview counted over display rows -> the index in the canonical history,
			// skipping the synthetic prompts that have no visible counterpart. Everything at or after
			// it is what the edit drops.
			// The cast is the same guarantee `continueStoredSession` relies on when it hands `stored`
			// to `initialMessages`: the session store holds messages, whatever the port's loose typing.
			const targetIndex = findUserMessageIndexByOrdinal(
				stored as readonly CanonicalMessageLike[],
				input.userOrdinal,
			);
			if (targetIndex === -1) {
				throw new Error("Could not map the edited message to the conversation history");
			}
			const initialMessages = stored.slice(0, targetIndex);

			// The title the rebuilt conversation carries in history — the desktop's `historyTitle`,
			// computed here because the seeding start below is the only chance to set it: the runtime
			// materializes a promptless session's row at start and backfills the title from the first
			// prompt sent into it afterwards (the edited message), which is not the conversation's title.
			const historyTitle = editHistoryTitle({
				userOrdinal: input.userOrdinal,
				text: input.text,
				stored: stored as readonly CanonicalMessageLike[],
			});

			// The conversation on screen is about to be rewritten. Everything belonging to the dropped
			// half goes: the projected transcript, whatever is still streaming, and the event-minted
			// rows (compaction dividers, notices). `rowIdentity` and `finalRowRetags` are kept on
			// purpose — the surviving prefix re-projects against the same canonical message ids, and
			// reusing their row ids and completion retags is what keeps a kept answer looking exactly
			// as it did before the edit.
			lastProjected = [];
			streamedRows.length = 0;
			eventRows = [];
			openCompactionTs = undefined;
			partial.reset();
			completionSeenThisTurn = false;
			promotedFinalTsThisTurn = undefined;
			// The snapshot gate must not swallow the rebuild: the rows about to publish may compose to
			// what the last patch published.
			lastSnapshotSignature = "";
			// The boundary is owed from here — the same reasoning as `startTask`: the edited prompt's
			// turn starts right below, and a refresh in between must not crown the prefix's last
			// answer as the conversation's final message.
			turnInFlight = true;
			turnRequested = true;

			// The edited row goes on screen *before* the new session starts, not after: the window
			// between the fence and `sendFollowUp` is exactly as long as retire, read and start, and
			// without the row the conversation ends at the previous answer while the rebuild warms
			// up. Minting here puts it in `streamedRows` so the projection adopts its `ts` when the
			// transcript catches up — the `sendFollowUp` below passes `echoRow: false` so it does not
			// mint a twin — and carries the `say` the projection would give it: the opening user
			// message of the rebuilt conversation is the task, later ones are feedback.
			echoPromptRow(
				input.userOrdinal === 1 ? "task" : "user_feedback",
				displayUserText(input.text),
				{
					...(input.images?.length ? { images: input.images } : {}),
					...(input.files?.length ? { files: input.files } : {}),
				},
			);

			startingSession = true;
			unsubscribe ??= core.subscribe(handleEnvelope);
			const started = await core
				.start({
					config,
					// An edit of the first message has no prefix to seed; every later one carries the
					// canonical messages that survive it. No prompt: as with a resume start, the edited
					// text goes in as a follow-up, which is what puts its row on screen before any
					// reply can stream.
					...(initialMessages.length > 0 ? { initialMessages } : {}),
					// The title the desktop stamps at start. The runtime keeps a title it is given
					// over the one it would backfill from the edited follow-up (`updateSession` in
					// `persistence-service.ts` prefers the stored title), so history shows the
					// rebuilt chat under the conversation's own title.
					sessionMetadata: { title: historyTitle },
					interactive: true,
				})
				.finally(() => {
					startingSession = false;
					startWarmup = false;
				});
			sessionId = started.sessionId;
			abandonedSessionId = null;
			// Publish the kept prefix *before* the edited row. A same-epoch webview merge never
			// reorders: a prefix row first seen after the edited row would render beneath it,
			// permanently. (`turnInFlight` above is what keeps this read from promoting the prefix's
			// last answer into a completion box — the conversation is not over; it is being rewritten.)
			await doRefresh();
			// The edited row takes the `say` the projection would give it — the opening user message
			// is the task, later ones are feedback — so `adoptTs` recognizes it when the transcript
			// catches up and it is not duplicated.
			await sendFollowUp(
				sessionId,
				input.text,
				{
					...(input.images?.length ? { images: input.images } : {}),
					...(input.files?.length ? { files: input.files } : {}),
				},
				input.userOrdinal === 1 ? "task" : "user_feedback",
				// The edited row is already on screen, minted before the start above; minting again
				// here would put the edited message under its own answer twice.
				false,
			);
			return sessionId;
		},

		/** The id adopted from the first session event, so asks and follow-ups work mid-turn. */
		currentSessionId: () => sessionId,

		/**
		 * The wind-down gate's current answer for the provider a new session would run on.
		 * `TaskService` asks before fencing an edit, so a blocked edit leaves the conversation (and
		 * its fence) untouched; `undefined` when no gate is attached.
		 */
		checkProviderGate: (): ClineProviderGateVerdict | undefined => gateVerdictFor(options.buildConfig().providerId),

		/**
		 * Manual context compaction — the Android counterpart of `SdkCompactionCoordinator.compactTask`
		 * (`apps/vscode/src/sdk/sdk-compaction-coordinator.ts`), reached from the webview's `/compact`
		 * (alias `/smol`) slash command and the task header's compact button via `SlashService/condense`.
		 *
		 * Reads the session's canonical transcript, runs a manual-mode compaction over it through the
		 * core bundle's runner, and persists the resulting working-context sidecar — the canonical
		 * transcript is never replaced, so the saved history stays intact while the next turn (and any
		 * resume) starts from the compacted context. A divider row tracks it live, updated in place
		 * from "started" to its terminal state, exactly like the desktop's.
		 *
		 * `targetSessionId` names a stored conversation on screen (opened from history) rather than the
		 * live session. The desktop resumes a displayed history task in a temporary host first; the
		 * runtime here persists compaction state for stored sessions directly
		 * (`LocalRuntimeHost.updateSessionCompactionState`'s non-active path), so no resume is needed —
		 * and nothing can interleave with a session that is not running.
		 */
		async compactConversation(targetSessionId?: string): Promise<void> {
			if (compactInFlight) {
				warn("[host-bridge] compactConversation: a compaction is already in progress; ignoring");
				return;
			}
			const live = sessionId;
			const target = targetSessionId?.trim() || live;
			if (!target) {
				pushInfoRow(COMPACTION_NO_TASK_MESSAGE);
				return;
			}
			if (target === live && (turnInFlight || startingSession)) {
				// A turn is still running; compacting mid-turn would race the live agent loop's own
				// message persistence. Ask the user to wait until it finishes, as the desktop does.
				pushInfoRow(COMPACTION_TURN_RUNNING_MESSAGE);
				return;
			}
			compactInFlight = true;
			// A manual compaction owns no turn phase: the row it mints and the summarizer request it makes happen at
			// whatever phase the conversation last settled in, which after a finished turn is `idle` — where Android has
			// already taken the foreground service and the wake lock back. Measured on a device: a `/compact` posted no
			// notification, started no service and held no wake lock for its entire 40 s run, so minimizing the app at
			// that moment left the summarizer to the low-memory killer. Held from here to the call's end.
			const releaseKeepAlive = tracker.holdWork();
			try {
				if (!options.manualCompaction || !core.readMessages || !core.updateSessionCompactionState) {
					pushInfoRow(COMPACTION_UNSUPPORTED_MESSAGE);
					return;
				}
				const messages = await core.readMessages(target);
				const messagesBefore = messages?.length ?? 0;
				if (messagesBefore === 0) {
					pushInfoRow(COMPACTION_NO_MESSAGES_MESSAGE);
					return;
				}
				// The live divider row, updated in place (same ts) from "started" to its terminal
				// state — the same UX as the desktop coordinator's, and the CLI's before it.
				const compactionTs = nextTs();
				// The desktop fences its rows the same way (`emitCompactionRow` / `emitInfo` check the
				// target session and drop rows for one that is no longer active): a compaction that
				// outlives its conversation must not paint dividers onto the conversation that
				// replaced it. The compaction itself still runs to completion — the sidecar it
				// persists is what the *stored* conversation resumes from, wherever the screen is.
				const generation = startGeneration;
				const rowsStillCurrent = (): boolean =>
					generation === startGeneration && (target !== live || sessionId === target);
				const emitCompactionRow = (info: HostCompactionInfo): void => {
					if (!rowsStillCurrent()) {
						warn(`[host-bridge] compactConversation: skipped compaction row for conversation ${target}`);
						return;
					}
					putEventRow(buildCompactionRow(info, compactionTs));
					publishEventRows();
				};
				emitCompactionRow({ status: "started", mode: "manual" });

				// The SDK reports the compaction's token/message counters through its status notices;
				// capture the terminal one for the final divider.
				let noticeInfo: HostCompactionInfo | undefined;
				try {
					const result = await options.manualCompaction({
						config: options.buildConfig(),
						sessionId: target,
						messages,
						emitStatusNotice: (_message, metadata) => {
							const parsed = parseCompactionNoticeMetadata(metadata);
							if (parsed && parsed.status !== "started") {
								noticeInfo = { ...parsed, mode: "manual" };
							}
						},
					});
					if (!result.compacted) {
						emitCompactionRow(noticeInfo ?? { status: "skipped", mode: "manual" });
						return;
					}
					if (!result.compactionState) {
						throw new Error("Compaction did not return durable state.");
					}
					const persisted = await core.updateSessionCompactionState(target, result.compactionState);
					if (!persisted || persisted.updated !== true) {
						throw new Error("Compaction sidecar could not be persisted.");
					}
					emitCompactionRow(
						noticeInfo?.status === "completed"
							? noticeInfo
							: { status: "completed", mode: "manual", messagesBefore, messagesAfter: result.messages.length },
					);
					warn(`[host-bridge] compacted session ${target}: ${messagesBefore} -> ${result.messages.length} messages`);
				} catch (error) {
					// Manual-mode counterpart of `finalizeOpenCompaction`, which handles the
					// turn-driven compaction — keep the terminal-state rules of the two in sync (the
					// desktop's translator and coordinator carry the same note). The failure is
					// reported through the rows, so — as on the desktop — the RPC itself resolves.
					emitCompactionRow({ status: "failed", mode: "manual" });
					if (rowsStillCurrent()) {
						pushInfoRow(COMPACTION_FAILURE_MESSAGE);
					}
					warn(`[host-bridge] compactConversation failed: ${String(error)}`);
				}
			} finally {
				compactInFlight = false;
				releaseKeepAlive();
			}
		},

		async sendInput(
			id: string,
			text: string,
			attachments?: { images?: string[]; files?: string[] },
		): Promise<void> {
			const hasText = typeof text === "string" && text.trim().length > 0;
			const hasAttachments = (attachments?.images?.length ?? 0) > 0 || (attachments?.files?.length ?? 0) > 0;
			// A confirmation carrying neither text nor attachments is the error row's Retry button: the
			// webview sends `yesButtonClicked` with nothing else (`useMessageHandlers.ts`'s `retry` case).
			// Desktop parity (`continueIdleSession` in `sdk-followup-coordinator.ts`): a bare confirmation
			// continues the live session with the canned resumption prompt, echoed nowhere — the failed
			// request is still in the canonical history, so the model runs it again. Re-sending the user's
			// last message (the old behaviour) put a duplicate of their bubble on screen and queued their
			// words as a new turn however old they were; the projection skips canned prompts, so no
			// machine-authored bubble appears either.
			if (!hasText && !hasAttachments) {
				await sendFollowUp(id, TASK_RESUMPTION_PROMPT, undefined, "user_feedback", false);
				return;
			}
			await sendFollowUp(id, text, attachments);
		},

		async abortTask(id: string): Promise<void> {
			// Before the abort resolves: its own teardown events (a trailing `running`, then `idle`, and an
			// `ended` with reason "aborted") must not move the phase off Resume Task. See `awaitingResume`.
			awaitingResume = true;
			// A start is in its warm-up, so the id in hand — if the caller has one — belongs to the conversation
			// being retired, not the one about to run: `core.abort` answers a stale id with a silent no-op, and
			// starting the new task anyway is what made Cancel look ignored. The intent is held for the start,
			// whichever id (if any) came with the call. See `startWarmup`.
			const target = startWarmup ? "" : id || sessionId || "";
			if (target) {
				await Promise.resolve(core.abort(target));
			} else {
				// Nothing to abort yet, and both windows for that are remembered rather than dropped: the runtime
				// has started but no envelope has revealed its id (`pendingStartAbort`), or a start is still in
				// its warm-up (`cancelledStartGeneration`), where that start declines to run at all.
				pendingStartAbort = true;
				cancelledStartGeneration = startGeneration;
			}

			tracker.turnAborted();
			await doRefresh();
		},

		/**
		 * The execution target's transport reported its connection gone — an ssh command could not be
		 * delivered even after the transport's retries ran out. The turn is stopped here rather than handed
		 * to the model as a tool error: every further step would fail the same way, and the user gets one
		 * clear error with a Retry instead of a transcript of the model working around a dead workspace.
		 *
		 * Inert outside a turn — the environment probe, mention search and the like all run commands that
		 * can hit a dead target with nothing to stop — and the session is aborted, not stopped, so Retry
		 * continues the same conversation once the connection is back.
		 */
		reportTargetConnectionLost(detail: string): void {
			warn(`[host-bridge] connection to the execution target was lost${detail ? `: ${detail}` : ""}`);
			if (!(turnInFlight || turnRequested || startingSession || startWarmup)) {
				return;
			}
			connectionLostAbort = true;
			// The row goes out immediately, the way a failed compaction's does: the turn is ending, and the
			// user should see why without waiting for the abort's teardown to settle.
			putEventRow({ ts: nextTs(), type: "say", say: "error", text: connectionLostRowText(detail) });
			publishEventRows();
			// The same two windows `abortTask` covers: a live session is aborted now; a start whose id no
			// envelope has revealed yet holds the abort for the first one, and a start still in its warm-up
			// declines to run at all.
			const target = startWarmup ? "" : sessionId || "";
			if (target) {
				void Promise.resolve(core.abort(target)).catch((error: unknown) => {
					warn(
						`[host-bridge] aborting the turn after the connection loss failed: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				});
			} else {
				pendingStartAbort = true;
				cancelledStartGeneration = startGeneration;
			}
			tracker.turnFailed();
		},

		/**
		 * Push the saved provider selection into the live session so the next turn runs on it.
		 *
		 * `options.buildConfig()` is the same factory the next `start` would use, so the update
		 * carries exactly what a freshly started session would: provider, model, credential, and —
		 * in `providerConfig` — the bridged `fetch` and the new model's declared options. The
		 * runtime's connection merge lets top-level fields win over `providerConfig` and only lets
		 * a `providerConfig` contribute when its `providerId` matches, so both copies have to come
		 * from the same fresh config (the desktop's update omits `providerConfig` and keeps the
		 * start-time one, which is why its `knownModels` can go stale; sending ours keeps the new
		 * model's limits and transport consistent).
		 *
		 * An in-flight turn keeps the connection it started with — the runtime resolves the model
		 * per execution, so the update lands on the next one. Returns `false` when there is no live
		 * session: the selection is already stored, and the next start snapshots it.
		 */
		async applyProviderSelectionToActiveSession(): Promise<boolean> {
			const target = sessionId;
			if (target === null) {
				return false;
			}
			const updateSessionConnection = core.updateSessionConnection;
			if (typeof updateSessionConnection !== "function") {
				warn("core.updateSessionConnection is unavailable; the saved provider selection applies on the next session start");
				return false;
			}
			const config = options.buildConfig() as {
				providerId?: string;
				modelId?: string;
				apiKey?: string;
				baseUrl?: string;
				headers?: Record<string, string>;
				thinking?: boolean;
				reasoningEffort?: string;
				providerConfig?: unknown;
			};
			await Promise.resolve(
				updateSessionConnection.call(core, target, {
					providerId: config.providerId,
					modelId: config.modelId,
					// Only fields the selection owns are sent: the update's own normalization reads
					// own-keys, so an explicit `undefined` would clear a field the session holds and
					// the new selection simply does not speak to.
					...(config.providerConfig !== undefined ? { providerConfig: config.providerConfig } : {}),
					...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
					...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
					...(config.headers !== undefined ? { headers: config.headers } : {}),
					...(config.thinking !== undefined ? { thinking: config.thinking } : {}),
					...(config.reasoningEffort !== undefined
						? { reasoningEffort: config.reasoningEffort as ClineCoreConnectionUpdateLike["reasoningEffort"] }
						: {}),
				}),
			);
			return true;
		},

		async stopTask(id: string): Promise<void> {
			if (refreshTimer !== undefined) {
				clearTimeout(refreshTimer);
				refreshTimer = undefined;
				refreshQueued = false;
			}
			// Unsubscribe *before* the stop, the way `retireActiveSession` does: `stop` emits `ended`, and its
			// refresh would read the stopped conversation back into the screen — after `clearTask` fenced it
			// off with a new epoch, the webview keeps it forever, and the X button's first click reads as "the
			// task reloaded instead of clearing".
			unsubscribe?.();
			unsubscribe = null;
			// Its teardown events keep arriving after the stop; see `abandonedSessionId`.
			abandonedSessionId = id;
			await Promise.resolve(core.stop(id));
			// A stopped session reports no boundary of its own, and nothing is owed after it.
			turnInFlight = false;
			turnRequested = false;
			sessionId = null;
			partial.reset();
			completionSeenThisTurn = false;
			erroredThisTurn = false;

			awaitingResume = false;
			connectionLostAbort = false;
			pendingStartAbort = false;
			// The cleared conversation must not survive in the cache: a later partial patch composes

			// `lastProjected`, and same-epoch webview merges mean those rows would never go away again.
			forgetTranscript();
		},

		/**
		 * Rebuild the live session for the mode the composer now shows — the mode switch a settings
		 * RPC made before this call is already in the store, and `options.buildConfig()` reads it
		 * per turn, so the resume start below carries the new mode's config.
		 *
		 * A session's system prompt, tool preset and plan-mode guard are fixed at start, so a
		 * mid-conversation switch cannot take effect without replacing the session — the desktop's
		 * `SdkModeCoordinator.performRebuildSessionForMode` does the same thing. The conversation
		 * survives the swap: the resume start names the same session id and re-seeds the canonical
		 * history (`continueStoredSession`'s mechanism), and the rows on screen are left exactly as
		 * they are. No turn is started here — the rebuilt session sits idle, and the next user
		 * message is an ordinary follow-up on it, carrying a `<mode_notice>` when one is pending for
		 * this session.
		 *
		 * `continuation` is the desktop's auto-continue: a switch into Act over a presented plan is
		 * the approval, so the rebuilt session gets its first turn right away instead of waiting
		 * for a message the user already sent. Returns whether a continuation was handed to the
		 * rebuilt session — the toggle answers the page's "was the composer's draft spent?" with
		 * it, the way the desktop's `performRebuildSessionForMode` returns `continuationSent`.
		 */
		async reseedForModeSwitch(
			notice?: { from: "plan" | "act"; to: "plan" | "act" },
			continuation?: { text?: string; images?: string[]; files?: string[] },
		): Promise<boolean> {
			// A start in warm-up built its config when it was called, so a toggle landing in that
			// window must not race it: wait it out (bounded), then treat whatever session exists as
			// the live one. A start that never produced one leaves nothing to rebuild — its turn was
			// refused or never began, and the next start reads the mode from the store anyway.
			await waitUntil(() => !startingSession && !startWarmup, 5000);
			const id = sessionId;
			if (!id) {
				return false;
			}
			if (turnInFlight) {
				// Cancel first, the way the desktop's `cancelRunningTurnForModeChange` does: the
				// runtime finalizes the aborted turn — flushing its messages, the user's prompt
				// included — and the footer lands on Resume Task exactly as a plain Cancel would.
				await this.abortTask(id);
				// `abort` resolves as soon as the runtime signals it; the turn closes a moment
				// later (`completeAbortedInteractiveTurn` flushes the transcript, then the
				// `idle`/`ended` envelope clears `turnInFlight`). Seeding the replacement before
				// that boundary would read a history still growing — the desktop waits the same
				// window (`waitForTurnSend`) and bails when it does not settle.
				if (!(await waitUntil(() => !turnInFlight, 5000))) {
					throw new Error(
						"The running turn did not settle after the abort, so the session was left as it was.",
					);
				}
			}
			const read = core.readLiveMessages?.bind(core) ?? core.readMessages?.bind(core);
			if (!read) {
				throw new Error(
					"This runtime cannot read a stored transcript, so the session cannot be rebuilt for the new mode.",
				);
			}
			// Live messages where the core has them: a turn that just ended exists in memory before
			// the persisted transcript catches up, and a replacement seeded from disk would drop it.
			const stored = await read(id);
			if (!stored || stored.length === 0) {
				throw new Error(`Session ${id} has no messages to rebuild from.`);
			}
			await retireActiveSession();
			// Deliberately not `forgetTranscript()`, for the same reason as `continueStoredSession`:
			// the rows on screen belong to this conversation, and dropping their identity would mint
			// a fresh `ts` for every one of them — the webview's same-epoch merge never truncates,
			// and the whole transcript would appear twice, permanently.
			partial.reset();
			startingSession = true;
			startWarmup = true;
			unsubscribe ??= core.subscribe(handleEnvelope);
			const started = await core
				.start({
					config: { ...options.buildConfig(), sessionId: id },
					initialMessages: stored,
					interactive: true,
				})
				.finally(() => {
					startingSession = false;
					startWarmup = false;
				});
			sessionId = started.sessionId || id;
			abandonedSessionId = null;
			// Recorded only after the session is actually replaced: a rebuild that fails earlier
			// leaves the session on the old mode, and a notice for a switch that never took effect
			// would lie to the model. The desktop records at the same point.
			if (notice) {
				recordModeSwitchNotice(sessionId, notice);
			}
			if (!continuation) {
				return false;
			}
			// Desktop's auto-continue (`performRebuildSessionForMode`'s `autoContinue`): the switch
			// spends itself — the rebuilt session gets its first turn right away, carrying the
			// `<mode_notice>` recorded above, so the model resumes with the approval in hand instead
			// of waiting for a message the user already sent. Fire-and-forget like the desktop's
			// `fireAndForgetSend`: the toggle answers now and the turn runs in the background, its
			// rows and phase following like any other turn's. The user's typed prompt (if the toggle
			// carried one, draft and attachments included) goes out verbatim and puts its row on
			// screen; without one the canned continuation does — synthetic on screen, exactly as the
			// desktop sends it, so the message editor's ordinals keep matching the history.
			const userText = continuation.text?.trim() ?? "";
			const images = continuation.images?.length ? continuation.images : undefined;
			const files = continuation.files?.length ? continuation.files : undefined;
			const hasUserContent = userText.length > 0 || images !== undefined || files !== undefined;
			const prompt = userText || ACT_MODE_CONTINUATION_PROMPT;
			void sendFollowUp(sessionId, prompt, { images, files }, "user_feedback", hasUserContent).catch(
				(error: unknown) => {
					// The continuation never reached the session. The rebuild itself succeeded, so
					// the session is live on the new mode — land the footer on Retry rather than
					// leave a phantom turn in flight. The desktop's `onAutoContinueFailed` does the
					// same for a hand-off that never happened.
					turnInFlight = false;
					turnRequested = false;
					tracker.turnFailed();
					warn(
						`[host-bridge] the auto-continue send after the mode switch failed: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				},
			);
			return true;
		},

		// ---- Stored sessions (history screens) -------------------------------------------------------
		// These read the session store rather than the live turn, so they work with no session running and
		// must not touch `lastProjected`: a saved conversation loaded here is not what the current turn
		// streams into.

		async listHistory(options?: { limit?: number; offset?: number }): Promise<readonly HostSessionHistoryRecord[]> {
			if (!core.listHistory) {
				return [];
			}
			// `hydrate: false` is the extension's choice too (`SdkController.getTaskHistory`): the list needs
			// each record's metadata, not every transcript, and hydrating turns a list into N file reads.
			const records = await core.listHistory({
				hydrate: false,
				...(options?.limit ? { limit: options.limit } : {}),
				...(options?.offset ? { offset: options.offset } : {}),
			});
			return records ?? [];
		},

		async readSessionTranscript(
			id: string,
			options: { quiet?: boolean } = {},
		): Promise<readonly HostClineMessage[]> {
			const display = await core.readDisplayMessages(id);
			// A fresh identity map — a saved session's message ids have nothing to do with the ones minted
			// for the conversation being left behind — and then, for a read that puts a conversation on
			// screen, *installed*: continuing it (`continueStoredSession`) against an empty map would mint a
			// new `ts` for every row, and the webview's same-epoch merge — which only ever adds — would show
			// the whole transcript twice.
			const identity = new Map<string, number>();
			const projected = projectDisplayMessages(display, {
				baseTs: nextTs(),
				epoch: store.getTranscriptEpoch(),
				startSeq: seq,
				identity,
				cwd: primaryWorkspaceRoot(store.get()),
			});
			seq = projected.nextSeq;
			// The completion retag a stored conversation's tail carries, inferred the way a reopen infers it
			// (desktop persists the retag; here it has to be derived from the transcript), so rows published
			// from this read show the box the turn showed live. A stored conversation that ended on a
			// terminal error keeps its error row exactly as it is: crowning its last text row would
			// misrepresent a failure as a finished answer — the same rule `doRefresh` applies to a live turn.
			const retags = new Map<number, string>();
			if (!projected.completedThisTurn && !projected.erroredThisTurn) {
				const storedFinalTs = turnFinalTextTs(projected.messages);
				if (storedFinalTs !== undefined) {
					retags.set(storedFinalTs, turnFinalSay(store.get().mode));
				}
			}
			const messages = retagCompletionRows(projected.messages, retags);
			if (options.quiet) {
				// The resume reseed's read: it compares and appends, so it must not touch the live
				// conversation's bookkeeping. Installing this read's identity map, clearing the streamed-row
				// adoptions, dropping the event-minted rows (compaction dividers, notice info rows) and the
				// completion retags all belong to putting a *different* conversation on screen; doing them
				// for a repair read made the next publish lose those rows, and the fresh ids it minted are
				// ids the webview never saw before.
				return messages;
			}
			rowIdentity = identity;
			streamedRows.length = 0;
			// A new conversation on screen: the previous one's event-minted rows belong to it, and a stored
			// transcript carries none of its own — compaction lives in the sidecar, not in the display
			// messages.
			eventRows = [];
			openCompactionTs = undefined;
			finalRowRetags = retags;
			promotedFinalTsThisTurn = retags.size > 0 ? [...retags.keys()][0] : undefined;
			erroredThisTurn = projected.erroredThisTurn;
			if (messages.length > 0) {
				lastProjected = messages;
			}
			return messages;
		},

		async deleteSession(id: string): Promise<boolean> {
			return Boolean(await core.delete?.(id));
		},

		async updateSessionMetadata(id: string, metadata: Record<string, unknown>): Promise<boolean> {
			if (!core.update) {
				return false;
			}
			return updateReportedSuccess(await core.update(id, { metadata }));
		},

		/** Host subscribers get host vocabulary, never raw SDK envelopes. */
		subscribe: (listener) =>
			core.subscribe((envelope) => {
				const mapped = toHostEvent(envelope);
				if (mapped) {
					listener(mapped);
				}
			}),

		async dispose(): Promise<void> {
			if (sessionId) {
				await this.stopTask(sessionId);
			}
		},

		async refreshTranscript(): Promise<void> {
			refreshInFlight ??= doRefresh().finally(() => {
				refreshInFlight = null;
			});
			await refreshInFlight;
		},

		async flush(): Promise<void> {
			if (refreshTimer !== undefined) {
				clearTimeout(refreshTimer);
				refreshTimer = undefined;
				refreshQueued = false;
			}
			await doRefresh();
		},
	};
}
