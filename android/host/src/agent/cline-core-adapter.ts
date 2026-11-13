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
import { projectDisplayMessages, type DisplayMessageLike } from "./display-mapping";
import type { TurnPhase, TurnTracker } from "./turn-tracker";
import type { AgentClient, AgentEvent, StartTaskInput } from "./agent-client";

export interface ClineCoreLike {
	start(input: Record<string, unknown>): Promise<{ sessionId: string }>;
	/**
	 * `RuntimeHost.runTurn` takes one `SendSessionInput` (`{ sessionId, prompt, ... }`).
	 * The JSDoc example on `ClineCore.send` shows `(sessionId, {...})` and is stale; the
	 * type is the source of truth here.
	 */
	send(input: { sessionId: string; prompt: string }): unknown;
	abort(sessionId: string, reason?: unknown): unknown;
	/** `ClineCore` exposes this as `stop`; the underlying RuntimeHost calls it `stopSession`. */
	stop(sessionId: string): unknown;
	subscribe(listener: (event: AgentEvent) => void): () => void;
	readDisplayMessages(sessionId: string): Promise<readonly DisplayMessageLike[]>;
}

export interface ClineCoreAgentOptions {
	core: ClineCoreLike;
	store: HostStateStore;
	tracker: TurnTracker;
	/** Provider/model/workspace config for `start()`, from host settings. */
	buildConfig: () => Record<string, unknown>;
	logger?: { warn(message: string): void };
	/**
	 * Maps a session end reason to the phase the UI should show. The SDK's `reason` is a free
	 * string, so this host does not pattern-match it — supply the mapping where the runtime's
	 * vocabulary is known. Defaults to `completed`.
	 */
	classifyEnd?: (reason: string) => TurnPhase;
}

export interface ClineCoreAgent extends AgentClient {
	/** Re-reads the transcript; coalesced while events are arriving fast. */
	refreshTranscript(): Promise<void>;
	/** Runs any queued refresh (tests, and before showing a snapshot synchronously). */
	flush(): Promise<void>;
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
	let reportedToolBlocks = 0;

	const doRefresh = async (): Promise<void> => {
		if (!sessionId) {
			return;
		}
		const display = await core.readDisplayMessages(sessionId);
		const projected = projectDisplayMessages(display, { baseTs: Date.now(), epoch: 1, startSeq: seq });
		seq = projected.nextSeq;
		store.patch({ clineMessages: projected.messages });
		if (projected.skippedToolBlocks > reportedToolBlocks) {
			reportedToolBlocks = projected.skippedToolBlocks;
			warn(
				`[host-bridge] ${projected.skippedToolBlocks} tool block(s) in the transcript are not rendered yet; ` +
					`the chat shows text only.`,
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
				tracker.setPhase(options.classifyEnd?.(event.payload.reason) ?? "completed");
				void doRefresh();
				return;
			case "chunk":
			default:
				// Text arrives in the transcript rather than as per-token events, so anything
				// structural triggers a (coalesced) re-read.
				scheduleRefresh();
		}
	};

	return {
		async startTask(input: StartTaskInput): Promise<string> {
			const started = await core.start({
				config: options.buildConfig(),
				prompt: input.text,
				...(input.images?.length ? { userImages: input.images } : {}),
				...(input.files?.length ? { userFiles: input.files } : {}),
			});
			sessionId = started.sessionId;
			unsubscribe ??= core.subscribe(handleEvent);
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
		},

		subscribe: (listener) => core.subscribe(listener as (event: AgentEvent) => void),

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
