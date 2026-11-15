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

import type { HostStateStore } from "../rpc/host-state";
import { projectDisplayMessages, type DisplayMessageLike, type HostClineMessage } from "./display-mapping";
import { PartialStream } from "./partial-stream";
import type { TurnPhase, TurnTracker } from "./turn-tracker";
import type { AgentClient, AgentEvent, StartTaskInput } from "./agent-client";
import { asRecord } from "./tool-row";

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

export interface ClineCoreLike {
	start(input: ClineCoreStartInputLike): Promise<{ sessionId: string }>;
	/**
	 * `RuntimeHost.runTurn` takes one `SendSessionInput` (`{ sessionId, prompt, ... }`).
	 * The JSDoc example on `ClineCore.send` shows `(sessionId, {...})` and is stale; the
	 * type is the source of truth here.
	 */
	send(input: { sessionId: string; prompt: string }): unknown;
	abort(sessionId: string, reason?: unknown): unknown;
	/** `ClineCore` exposes this as `stop`; the underlying RuntimeHost calls it `stopSession`. */
	stop(sessionId: string): unknown;
	subscribe(listener: (event: CoreSessionEventLike) => void): () => void;
	readDisplayMessages(sessionId: string): Promise<readonly DisplayMessageLike[]>;
}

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
	interactions?: { hostRows(): readonly HostClineMessage[] };
	/** Coalescing window for streaming snapshots; tests shrink or widen it. */
	streamCoalesceMs?: number;
}

export interface ClineCoreAgent extends AgentClient {
	/** Re-reads the transcript; coalesced while events are arriving fast. */
	refreshTranscript(): Promise<void>;
	/** Runs any queued refresh (tests, and before showing a snapshot synchronously). */
	flush(): Promise<void>;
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
	let unsubscribe: (() => void) | null = null;
	let seq = 0;
	let refreshInFlight: Promise<void> | null = null;
	let refreshQueued = false;
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;
	let reportedToolResults = 0;
	let lastPartialTs = 0;
	/** The last projected transcript; streaming patches reuse it instead of reading the SDK. */
	let lastProjected: HostClineMessage[] = [];

	/** Unique and strictly increasing — the webview identifies rows by `ts`. */
	const nextTs = (): number => {
		const existing = store.get().clineMessages as Array<{ ts?: unknown }>;
		const tailTs = existing.length > 0 ? Number(existing[existing.length - 1]?.ts ?? 0) : 0;
		lastPartialTs = Math.max(Date.now(), tailTs + 1, lastPartialTs + 1);
		return lastPartialTs;
	};

	const partial = new PartialStream({
		nextTs,
		onUpdate: () => store.patch({ clineMessages: composeMessages(lastProjected) }),
		...(options.streamCoalesceMs !== undefined ? { coalesceMs: options.streamCoalesceMs } : {}),
	});

	/**
	 * What the webview sees: transcript rows, then whatever is still streaming, then host rows.
	 *
	 * A partial text row and a projected text row are the same paragraph at different ages — display
	 * messages can already carry it while deltas are still arriving. The longer one wins, so the
	 * paragraph never shows up twice and never shortens mid-stream. Host rows (a pending approval, an
	 * answered question) go last: nothing else can be appended while one is outstanding, because the
	 * agent loop is blocked waiting for the answer.
	 */
	const composeMessages = (projected: readonly HostClineMessage[]): HostClineMessage[] => {
		const out: HostClineMessage[] = [...projected];
		for (const row of partial.current()) {
			const tail = out[out.length - 1];
			if (tail && tail.type === "say" && tail.say === row.say && isSameParagraph(tail.text, row.text)) {
				out[out.length - 1] = longerRow(tail, row);
				continue;
			}
			out.push(row);
		}
		const hostRows = options.interactions?.hostRows() ?? [];
		return hostRows.length > 0 ? [...out, ...hostRows] : out;
	};

	const doRefresh = async (): Promise<void> => {
		if (!sessionId) {
			return;
		}
		const display = await core.readDisplayMessages(sessionId);
		const projected = projectDisplayMessages(display, { baseTs: Date.now(), epoch: 1, startSeq: seq });
		seq = projected.nextSeq;
		lastProjected = projected.messages;
		store.patch({ clineMessages: composeMessages(projected.messages) });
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

	const handleEvent = (event: AgentEvent): void => {
		switch (event.type) {
			case "ended":
				// The transcript is authoritative once the turn closes; drop the live rows so the
				// final snapshot cannot carry a half-finished paragraph alongside the real one.
				partial.reset();
				tracker.setPhase(options.classifyEnd?.(event.payload.reason) ?? "completed");
				void doRefresh();
				return;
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
		const mapped = toHostEvent(envelope);
		if (mapped) {
			handleEvent(mapped);
			return;
		}
		scheduleRefresh();
	};

	return {
		async startTask(input: StartTaskInput): Promise<string> {
			// Before the config is read: `buildConfig()` snapshots the MCP tool cache, which boot may still be filling. Never
			// let a hook's failure cost the user their message.
			await options.beforeStart?.().catch(() => undefined);
			const started = await core.start({
				config: options.buildConfig(),
				prompt: input.text,
				...(input.images?.length ? { userImages: input.images } : {}),
				...(input.files?.length ? { userFiles: input.files } : {}),
			});
			sessionId = started.sessionId;
			unsubscribe ??= core.subscribe(handleEnvelope);
			partial.reset();
			await doRefresh();
			return started.sessionId;
		},

		async sendInput(id: string, text: string): Promise<void> {
			await Promise.resolve(core.send({ sessionId: id, prompt: text }));
			scheduleRefresh();
		},

		async abortTask(id: string): Promise<void> {
			await Promise.resolve(core.abort(id));
			tracker.turnAborted();
			await doRefresh();
		},

		async stopTask(id: string): Promise<void> {
			if (refreshTimer !== undefined) {
				clearTimeout(refreshTimer);
				refreshTimer = undefined;
				refreshQueued = false;
			}
			await Promise.resolve(core.stop(id));
			unsubscribe?.();
			unsubscribe = null;
			sessionId = null;
			partial.reset();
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
