import { describe, expect, it } from "bun:test";
import {
	COMPACTION_FAILURE_MESSAGE,
	COMPACTION_NO_MESSAGES_MESSAGE,
	COMPACTION_NO_TASK_MESSAGE,
	COMPACTION_TURN_RUNNING_MESSAGE,
	COMPACTION_UNSUPPORTED_MESSAGE,
} from "../src/agent/compaction-rows";
import {
	createClineCoreAgent,
	toHostEvent,
	type ClineCoreConnectionUpdateLike,
	type ClineCoreLike,
	type ClineCoreStartInputLike,
	type CoreSessionEventLike,
	type ManualCompactionPort,
} from "../src/agent/cline-core-adapter";
import { ClineProviderBlockedError, type AgentEvent, type ClineProviderGatePort } from "../src/agent/agent-client";
import { AskCoordinator } from "../src/agent/approvals";
import { TASK_RESUMPTION_PROMPT } from "../src/agent/canned-prompts";
import type { DisplayMessageLike, HostClineMessage } from "../src/agent/display-mapping";
import { HostStateStore } from "../src/rpc/host-state";
import { TurnTracker } from "../src/agent/turn-tracker";

class FakeCore implements ClineCoreLike {
	startInputs: ClineCoreStartInputLike[] = [];
	sent: Array<{ sessionId: string; prompt: string; userImages?: string[]; userFiles?: string[] }> = [];
	aborted: string[] = [];
	stopped: string[] = [];
	displayReads = 0;
	/** Canonical (model-facing) messages per session — what a resume start is seeded with. */
	canonical = new Map<string, readonly unknown[]>();
	/** Lets a test fire session events while `start` is still in flight. */
	duringStart: ((emit: (event: CoreSessionEventLike) => void) => void) | null = null;
	/**
	 * Fires while `send` is still in flight — the shape of a follow-up sent into an idle session, where
	 * `runTurn` awaits `completeInteractiveTurn` before resolving.
	 */
	duringSend: ((emit: (event: CoreSessionEventLike) => void) => void) | null = null;
	/** Stands in for a stop that never finishes because the loop is parked on a host prompt. */
	hangOnStop = false;
	/** How long `start` stays pending, standing in for a turn that has not ended. */
	startDelayMs = 0;
	transcript: DisplayMessageLike[] = [{ message: { role: "user", content: "do the thing", id: "u1" } }];
	private listener: ((event: CoreSessionEventLike) => void) | null = null;
	unsubscribed = 0;

	/** What `start` reports as the new session id; tests move it to stand in for a second conversation. */
	nextSessionId = "sess-1";

	async start(input: ClineCoreStartInputLike): Promise<{ sessionId: string }> {
		this.startInputs.push(input);
		// Stands in for the real runtime, where `start` resolves only when the turn ends and events flow
		// throughout it.
		this.duringStart?.((event) => this.listener?.(event));
		if (this.startDelayMs > 0) {
			await nap(this.startDelayMs);
		}
		return { sessionId: this.nextSessionId };
	}
	send(input: { sessionId: string; prompt: string; userImages?: string[]; userFiles?: string[] }): unknown {
		this.sent.push(input);
		this.duringSend?.((event) => this.listener?.(event));
		return undefined;
	}
	abort(sessionId: string): unknown {
		this.aborted.push(sessionId);
		return undefined;
	}
	stop(sessionId: string): unknown {
		this.stopped.push(sessionId);
		if (this.hangOnStop) {
			return new Promise(() => {});
		}
		return undefined;
	}
	/** Compaction sidecars persisted per session, in call order — what a manual `/compact` writes. */
	compactionPersisted: Array<{ sessionId: string; state: unknown }> = [];
	/** Lets a test make the sidecar write fail, the way a full disk or a stale session would. */
	compactionPersistFails = false;
	async updateSessionCompactionState(sessionId: string, state: unknown): Promise<{ updated: boolean }> {
		if (this.compactionPersistFails) {
			return { updated: false };
		}
		this.compactionPersisted.push({ sessionId, state });
		return { updated: true };
	}
	/** Connection updates applied to the live session, in call order — what a model switch writes. */
	connectionUpdates: Array<{ sessionId: string; updates: ClineCoreConnectionUpdateLike }> = [];
	/** Stands in for a runtime whose session is gone: the update rejects instead of landing. */
	failConnectionUpdate: string | null = null;
	async updateSessionConnection(sessionId: string, updates: ClineCoreConnectionUpdateLike): Promise<void> {
		if (this.failConnectionUpdate) {
			throw new Error(this.failConnectionUpdate);
		}
		this.connectionUpdates.push({ sessionId, updates });
	}
	subscribe(listener: (event: CoreSessionEventLike) => void): () => void {
		this.listener = listener;
		return () => {
			this.unsubscribed += 1;
			this.listener = null;
		};
	}
	async readDisplayMessages(): Promise<readonly DisplayMessageLike[]> {
		this.displayReads += 1;
		return this.transcript;
	}
	async readMessages(sessionId: string): Promise<readonly unknown[]> {
		return this.canonical.get(sessionId) ?? [];
	}

	emit(event: CoreSessionEventLike): void {
		this.listener?.(event);
	}
}

function setup() {
	const core = new FakeCore();
	const store = new HostStateStore({ platform: "android" });
	const tracker = new TurnTracker(store);
	const warnings: string[] = [];
	const agent = createClineCoreAgent({
		core,
		store,
		tracker,
		buildConfig: () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }),
		logger: { warn: (message) => warnings.push(message) },
	});
	return { core, store, tracker, agent, warnings };
}

const endedEvent = (reason = "completed"): AgentEvent => ({ type: "ended", payload: { sessionId: "sess-1", reason, ts: 1 } });
const chunkEvent = (): AgentEvent => ({
	type: "chunk",
	payload: { sessionId: "sess-1", stream: "agent", chunk: "hi", ts: 1 },
});

describe("createClineCoreAgent", () => {
	it("starts a session with host config and the prompt, then loads the transcript", async () => {
		const { core, store, agent } = setup();

		const sessionId = await agent.startTask({ text: "do the thing" });

		expect(sessionId).toBe("sess-1");
		expect(core.startInputs[0]).toMatchObject({
			prompt: "do the thing",
			config: { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
			// A one-shot session is deleted when its turn ends, and every follow-up message then dies on
			// `SessionNotFoundError`. The chat has to be interactive.
			interactive: true,
		});
		const messages = store.get().clineMessages as Array<{ say: string; text: string }>;
		expect(messages[0]).toMatchObject({ say: "task", text: "do the thing" });
	});

	it("awaits beforeStart before the turn config is read", async () => {
		const order: string[] = [];
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const agent = createClineCoreAgent({
			core,
			store,
			tracker: new TurnTracker(store),
			buildConfig: () => {
				order.push("config");
				return {};
			},
			beforeStart: async () => {
				await Promise.resolve();
				order.push("before");
			},
		});
		const original = core.start.bind(core);
		core.start = async (input: Parameters<typeof original>[0]) => {
			order.push("start");
			return original(input);
		};

		await agent.startTask({ text: "x" });
		// The config snapshots the MCP tool cache, so the wait has to happen before it is read, not merely before `start`.
		expect(order).toEqual(["before", "config", "start"]);
	});

	it("still starts the turn when beforeStart rejects", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const agent = createClineCoreAgent({
			core,
			store,
			tracker: new TurnTracker(store),
			buildConfig: () => ({}),
			beforeStart: async () => {
				throw new Error("the wait itself failed");
			},
		});

		await expect(agent.startTask({ text: "x" })).resolves.toBe("sess-1");
	});

	it("announces the session id it adopts from the first envelope, once per start", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const adopted: string[] = [];
		const agent = createClineCoreAgent({
			core,
			store,
			tracker: new TurnTracker(store),
			buildConfig: () => ({}),
			onSessionIdAdopted: (sessionId) => adopted.push(sessionId),
		});
		// The runtime's first envelopes reveal the session mid-turn — while `start` is still pending.
		core.startDelayMs = 10;
		core.duringStart = (emit) => {
			emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
			// A second envelope for the session already adopted: the announcement is once per start.
			emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		};

		const starting = agent.startTask({ text: "x" });
		// Let the adapter reach `core.start` (it awaits the warm-up hooks first): the announcement must
		// land while the turn is still running — that is the point: the host publishes the session on
		// screen (the task header's delete button reads `currentTaskItem.id`) before the reply lands,
		// instead of waiting for `start` to resolve.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(adopted).toEqual(["sess-1"]);
		await expect(starting).resolves.toBe("sess-1");
	});

	it("does not announce a session the start retired", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const adopted: string[] = [];
		const agent = createClineCoreAgent({
			core,
			store,
			tracker: new TurnTracker(store),
			buildConfig: () => ({}),
			onSessionIdAdopted: (sessionId) => adopted.push(sessionId),
		});

		// The first conversation ends with its id live…
		await agent.startTask({ text: "first" });
		// …and a second start retires it: its straggler events must not be announced — only the new
		// session's id, or the host would publish the wrong task as the one on screen.
		core.nextSessionId = "sess-2";
		core.startDelayMs = 5;
		core.duringStart = (emit) => {
			emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
			emit({ type: "status", payload: { sessionId: "sess-2", status: "running" } });
		};

		const starting = agent.startTask({ text: "second" });
		await expect(starting).resolves.toBe("sess-2");
		expect(adopted).toEqual(["sess-2"]);
	});

	it("coalesces an event burst into one transcript read without dropping the last", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "x" });
		const readsAfterStart = core.displayReads;

		for (let i = 0; i < 5; i += 1) {
			core.emit(chunkEvent());
		}
		await new Promise((resolve) => setTimeout(resolve, 5));

		expect(core.displayReads).toBeLessThanOrEqual(readsAfterStart + 2);
	});

	// A phone pays for every snapshot in full: the host serializes the whole transcript, ships it over
	// the JS bridge, and the webview re-renders the list. Measured mid-turn that was 8–17 frames per
	// second at ~50 KB each, which is what made scrolling and typing seize up on a longer chat — even
	// though most of those events carried nothing new (streamed text goes down the partial channel).
	it("does not re-post the transcript for an event that changed nothing", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		let snapshots = 0;
		const stop = store.subscribe(() => {
			snapshots += 1;
		});
		for (let i = 0; i < 5; i += 1) {
			core.emit(chunkEvent());
		}
		await agent.flush();
		stop();

		expect(snapshots).toBe(0);
	});

	it("posts the transcript again as soon as a row is new", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		let snapshots = 0;
		const stop = store.subscribe(() => {
			snapshots += 1;
		});
		core.transcript = [
			...core.transcript,
			{ message: { role: "assistant", content: "here you go", id: "a1" } },
		];
		core.emit(chunkEvent());
		await agent.flush();
		stop();

		expect(snapshots).toBeGreaterThan(0);
		expect((store.get().clineMessages as HostClineMessage[]).some((m) => m.text === "here you go")).toBe(true);
	});

	it("publishes the usage row the context meter reads, from the transcript's stamped metrics", async () => {
		// The runtime persists a model call's token usage on the assistant message it produced; the
		// projection turns that into an `api_req_started` row, which is the only place the webview's
		// context meter (`getLastApiReqTotalTokens`) reads usage from. Without it the meter sat at zero.
		const { core, store, agent } = setup();
		core.transcript = [
			{ message: { role: "user", content: "do the thing", id: "u1" } },
			{
				message: {
					role: "assistant",
					content: [{ type: "text", text: "here you go" }],
					id: "a1",
					metrics: { inputTokens: 900, outputTokens: 120, cacheReadTokens: 400, cacheWriteTokens: 100, cost: 0.004 },
				},
			},
		];

		await agent.startTask({ text: "do the thing" });

		const messages = store.get().clineMessages as HostClineMessage[];
		const usage = messages.find((m) => m.say === "api_req_started");
		expect(usage).toBeDefined();
		// Cache buckets come out disjoint from tokensIn, the spelling the webview's metrics expect.
		expect(JSON.parse(usage?.text ?? "{}")).toEqual({
			tokensIn: 400,
			tokensOut: 120,
			cacheWrites: 100,
			cacheReads: 400,
			cost: 0.004,
		});
		// The answer itself still renders, and the usage row rides along after it.
		expect(messages.some((m) => m.say === "text" && m.text === "here you go")).toBe(true);
		expect(messages[messages.length - 1]?.say).toBe("api_req_started");
	});

	it("sends a follow-up prompt as SendSessionInput", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "x" });

		await agent.sendInput("sess-1", "keep going");

		expect(core.sent).toEqual([{ sessionId: "sess-1", prompt: "keep going" }]);
	});

	it("completes the turn when the session ends", async () => {
		const { store, agent, core } = setup();
		await agent.startTask({ text: "x" });

		core.emit(endedEvent());
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "completed" });
	});

	it("closes an interactive turn on the runtime's idle status", async () => {
		const { core, store, tracker, agent } = setup();
		await agent.startTask({ text: "x" });
		expect(tracker.current()).toBeUndefined();

		// An interactive session never emits `ended` between turns — it flips `running` → `idle` each time
		// the model stops, and that is the only turn boundary the host gets.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();

		// A stop is not a finished task: with no completion tool in the transcript the footer offers the
		// composer, not Start New Task. See `settleTurnEnd`.
		expect(store.get().turnState).toMatchObject({ phase: "idle" });
	});

	it("settles a turn that ended on a terminal error onto Retry, not Completed", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		// The runtime appends the failure as a display-only `displayRole: "error"` message and flips the
		// interactive session idle — the turn boundary. The error is the turn's last word.
		core.transcript = [
			{ message: { role: "user", content: "do the thing", id: "u1" } },
			{
				message: {
					role: "assistant",
					content: "SocketException: Software caused connection abort",
					id: "error_1",
					metadata: { displayOnly: true, displayRole: "error" },
				},
			},
		];
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();

		// The footer offers Retry (phase `error`) — not Start New Task (completed) or nothing (idle). This
		// is what makes the webview render the `api_req_failed` Retry button.
		expect(store.get().turnState).toMatchObject({ phase: "error" });
		// The failure renders as an error row and is never crowned as a completion_result — the exact
		// "API error rendered as an assistant reply" bug this prevents.
		const messages = store.get().clineMessages as Array<{ say: string; text?: string }>;
		expect(messages.some((m) => m.say === "error" && (m.text ?? "").includes("connection abort"))).toBe(true);
		expect(messages.some((m) => m.say === "completion_result")).toBe(false);
	});

	it("continues the session with the canned resumption prompt when Retry arrives with no text", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });
		core.sent.length = 0;

		// The error row's Retry button sends a bare confirmation: empty text, no attachments.
		await agent.sendInput("sess-1", "");

		// Desktop parity (`continueIdleSession`): the retry continues the live session with the canned
		// resumption prompt — the failed request is still in the canonical history, so the model runs it
		// again — instead of re-sending the user's message, which would duplicate their bubble on screen
		// and queue their words as a new turn however old they are.
		expect(core.sent).toEqual([{ sessionId: "sess-1", prompt: TASK_RESUMPTION_PROMPT }]);
		// Synthetic on screen: no row of its own, exactly as the desktop sends it.
		const messages = store.get().clineMessages as Array<{ say: string; text?: string }>;
		expect(messages.some((m) => m.say === "user_feedback")).toBe(false);
	});

	it("retries with the canned prompt even when the last user message is turns old", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "do the thing" });
		await agent.sendInput("sess-1", "a follow-up turns ago");
		core.sent.length = 0;

		await agent.sendInput("sess-1", "");

		// The old behaviour re-sent the most recent user message ("a follow-up turns ago"); the retry
		// re-runs the failed request instead, whatever the conversation holds by now.
		expect(core.sent).toEqual([{ sessionId: "sess-1", prompt: TASK_RESUMPTION_PROMPT }]);
	});

	it("settles a completion-tool turn whose row landed after the last read", async () => {
		const { core, store, agent } = setup();
		// The production shape of the race: the turn starts from a transcript with no completion row,
		// and the row lands in the same beat as the boundary — before any debounced refresh can carry
		// it into the adapter's evidence. Settling off the envelope alone reads the stale value and
		// files a completed task under "plain stop": no Start New Task, and no end-of-turn notice,
		// which only fires for a phase the app has attention copy for.
		await agent.startTask({ text: "x" });
		core.transcript = [
			{ message: { role: "user", content: "do the thing", id: "u1" } },
			{
				message: {
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "submit_and_exit", input: { summary: "all done" } }],
				},
			},
		];
		core.emit(chunkEvent());
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "completed" });
	});

	it("does not stamp a queued turn's start back over the boundary that preceded it", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		// The runtime drains a prompt typed mid-turn as a new turn right behind the boundary — the
		// settle's read is still in flight when it starts. The phase belongs to the running turn.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "streaming" });
	});


	it("does not log a status for a turn the host itself started", async () => {
		const { core, agent, store, warnings } = setup();
		await agent.startTask({ text: "x" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		await agent.flush();

		expect(warnings.some((w) => w.includes("no turn requested"))).toBe(false);
		expect(store.get().turnState).toMatchObject({ phase: "streaming" });
	});

	it("names a turn status that arrives with no turn requested, and follows it", async () => {
		const { core, agent, store, warnings } = setup();
		await agent.startTask({ text: "x" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		// The boundary of the turn that just ended, then a status for a turn nothing asked for: a
		// drained queued prompt or a stray envelope from a session the runtime kept around. It is
		// still followed (the runtime's word governs), but named in the log — this is what puts a
		// phantom "Working" row over a settled chat.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "streaming" });
		expect(warnings.some((w) => w.includes("no turn requested"))).toBe(true);
	});
	it("does not let a status flip steal a pending approval", async () => {
		const { core, store, tracker, agent } = setup();
		core.duringStart = (emit) => {
			tracker.awaitingApproval(7);
			emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
			emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		};

		await agent.startTask({ text: "x" });

		expect(store.get().turnState).toMatchObject({ phase: "awaiting_approval", anchorTs: 7 });
	});

	it("stops the previous session before starting the next conversation", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "first" });

		await agent.startTask({ text: "second" });

		// Interactive sessions outlive their turn, so without this every chat in an app session keeps a
		// live runtime session behind it.
		expect(core.stopped).toEqual(["sess-1"]);
		expect(core.startInputs).toHaveLength(2);
	});

	it("honours a host-supplied end-reason classification", async () => {
		const core = new FakeCore();
		const store = new HostStateStore();
		const tracker = new TurnTracker(store);
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({}),
			classifyEnd: (reason) => (reason === "aborted" ? "resumable" : "completed"),
		});
		await agent.startTask({ text: "x" });

		core.emit(endedEvent("aborted"));

		expect(store.get().turnState).toMatchObject({ phase: "resumable" });
	});

	it("aborting aborts the session and offers resume", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });

		await agent.abortTask("sess-1");

		expect(core.aborted).toEqual(["sess-1"]);
		expect(store.get().turnState).toMatchObject({ phase: "resumable" });
	});

	it("keeps offering Resume through a cancelled turn's teardown events", async () => {
		const { core, store, tracker, agent } = setup();
		await agent.startTask({ text: "x" });

		await agent.abortTask("sess-1");
		expect(tracker.current()).toBe("resumable");

		// The runtime does not go quiet on abort: it drains the turn and republishes `running`, then closes
		// it with `idle` (and an `ended` whose reason is "aborted"). Following any of those took the footer
		// off Resume Task — first back to Thinking…, then onto Start New Task, which offers a fresh
		// conversation for work the user merely interrupted. The desktop host guards the same straggler in
		// `sdk-session-event-coordinator.ts`.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		core.emit(endedEvent("aborted"));
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "resumable" });
	});

	it("honours a Cancel pressed before the runtime reports a session id", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const agent = createClineCoreAgent({ core, store, tracker, buildConfig: () => ({}) });
		// Stands in for the real runtime, where `start` resolves only when the turn ends — so for the first
		// seconds of a task there is no id to abort, which is exactly when Cancel gets pressed.
		core.startDelayMs = 40;

		const started = agent.startTask({ text: "write an essay" });
		await nap(5);
		await agent.abortTask("");

		expect(core.aborted).toEqual([]);
		expect(tracker.current()).toBe("resumable");

		// The first envelope reveals the id, and the held cancel fires on it. Following that event's
		// `running` status would have put Thinking… back over a turn the user had already stopped.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		await nap(5);

		expect(core.aborted).toEqual(["sess-1"]);
		expect(tracker.current()).toBe("resumable");
		await started;
	});

	it("does not start a task that was cancelled during its warm-up", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		let releaseWarmup!: () => void;
		const warmup = new Promise<void>((resolve) => {
			releaseWarmup = resolve;
		});
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({}),
			beforeStart: () => warmup,
		});

		// The MCP/config snapshot at the top of `startTask` takes seconds on a cold boot, and Cancel pressed
		// in that window has no session to abort. Starting anyway made Cancel look ignored — the run began and
		// its own events walked the footer off Resume Task, ending on Start New Task.
		const started = agent.startTask({ text: "write an essay" });
		await nap(5);
		await agent.abortTask("");
		releaseWarmup();
		const sessionId = await started;

		expect(sessionId).toBe("");
		expect(core.startInputs).toHaveLength(0);
		// Nothing reached the runtime, so there is nothing to resume: the composer comes back, and
		// `TaskService` says why in the transcript.
		expect(tracker.current()).toBe("idle");
	});

	it("honours a Cancel that was handed the previous session's id while a task is starting", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		// The warm-up gate is armed after the first task, so only the start under test parks here.
		let releaseWarmup: (() => void) | undefined;
		let armed = false;
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({}),
			beforeStart: async () => {
				if (!armed) {
					return;
				}
				await new Promise<void>((resolve) => {
					releaseWarmup = resolve;
				});
			},
		});
		await agent.startTask({ text: "first" });
		expect(agent.currentSessionId?.()).toBe("sess-1");
		core.nextSessionId = "sess-2";
		armed = true;

		// The second task is inside `beforeStart` when Cancel arrives, and `currentSessionId()` still names
		// the conversation being retired — which is exactly what `TaskService.cancelTask` hands over. Aborting
		// that id stops nothing (the runtime holds it, but its turn is over), and starting the new task anyway
		// is what made Cancel look ignored.
		const started = agent.startTask({ text: "second" });
		await nap(5);
		await agent.abortTask("sess-1");

		releaseWarmup?.();
		const sessionId = await started;

		expect(sessionId).toBe("");
		expect(core.startInputs).toHaveLength(1);
		expect(core.aborted).toEqual([]);
		expect(tracker.current()).toBe("idle");
	});

	it("does not start a task that was cancelled while its predecessor was being stopped", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		// Stands in for the real runtime, where stopping the previous session can take seconds: its loop may
		// be parked somewhere that does not notice the stop right away.
		core.hangOnStop = true;
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({}),
			stopPreviousSessionMs: 30,
		});
		await agent.startTask({ text: "first" });

		// The second task is inside `retireActiveSession` — past its cancel check, before its turn — when
		// Cancel arrives. The intent has nowhere to fire until this start settles, and starting anyway would
		// begin the run under a footer that already says Resume Task.
		const started = agent.startTask({ text: "second" });
		await nap(5);
		await agent.abortTask("");

		const sessionId = await started;

		expect(sessionId).toBe("");
		expect(core.startInputs).toHaveLength(1);
		expect(core.aborted).toEqual([]);
		expect(tracker.current()).toBe("idle");
	});

	it("returns to streaming when the user resumes a cancelled turn", async () => {


		const { core, tracker, agent } = setup();
		await agent.startTask({ text: "x" });
		await agent.abortTask("sess-1");

		// Holding the cancel phase must not outlive the cancel itself: pressing Resume starts a real turn,
		// and its Thinking…/Cancel footer has to come back.
		await agent.sendInput("sess-1", "continue");
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		await agent.flush();

		expect(tracker.current()).toBe("streaming");
	});

	it("offers Start New Task only for a turn that ended with the completion tool", async () => {
		const { core, store, agent } = setup();
		core.transcript = [
			{ message: { role: "user", content: "do the thing", id: "u1" } },
			{
				message: {
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "submit_and_exit", input: { summary: "all done" } }],
				},
			},
		];

		await agent.startTask({ text: "x" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "completed" });
	});


	it("stops listening once the session is stopped", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "x" });
		const readsAfterStart = core.displayReads;

		await agent.stopTask("sess-1");
		core.emit(chunkEvent());
		await agent.flush();

		expect(core.stopped).toEqual(["sess-1"]);
		expect(core.unsubscribed).toBe(1);
		expect(core.displayReads).toBe(readsAfterStart);
	});

	it("does not read a stopped conversation back while it is being stopped", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		await agent.flush();
		const readsAfterStart = core.displayReads;

		// The real runtime does not go quiet on stop: `stop` emits `ended` while it is in flight, and the
		// adapter's refresh would read the stopped conversation back into the screen — after `clearTask`
		// fenced it off with a new epoch, the webview keeps it forever, and the X button's first click reads
		// as "the task reloaded instead of clearing". `stopTask` unsubscribes first, the way
		// `retireActiveSession` does.
		const originalStop = core.stop.bind(core);
		core.stop = async (sessionId: string) => {
			core.emit(endedEvent("stopped"));
			return originalStop(sessionId);
		};

		await agent.stopTask("sess-1");
		// The clear the X button drives, exactly as `TaskService.clearTask` does it.
		store.beginTranscript({ clineMessages: [], queuedPrompts: [] });
		await agent.flush();
		await nap(5);

		expect(core.stopped).toEqual(["sess-1"]);
		expect(core.displayReads).toBe(readsAfterStart);
		expect(store.get().clineMessages).toEqual([]);
	});

	it("drops a refresh whose read outlived the clear that followed it", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		await agent.flush();
		expect((store.get().clineMessages as unknown[]).length).toBeGreaterThan(0);

		// A refresh already in flight when the X button is pressed — the shape of a slow device, where the
		// transcript read lands after the clear that follows it. Publishing it would stamp the old
		// conversation's rows into the *new* epoch, and the webview — which merges same-epoch transcripts and
		// never truncates — would keep them on screen for good: the first click "reloading" the task it just
		// cleared.
		let release!: () => void;
		const gatedRead = new Promise<void>((resolve) => {
			release = resolve;
		});
		let armed = true;
		const originalRead = core.readDisplayMessages.bind(core);
		core.readDisplayMessages = async () => {
			if (armed) {
				armed = false;
				await gatedRead;
			}
			return originalRead();
		};

		const refresh = agent.refreshTranscript();
		await nap(0);
		// `TaskService.clearTask`: stop the session, then fence the screen off with a new epoch.
		await agent.stopTask("sess-1");
		store.beginTranscript({ clineMessages: [], queuedPrompts: [] });
		release();
		await refresh;
		await nap(0);

		expect(store.get().clineMessages).toEqual([]);
	});

	it("retries a transcript read that failed at the turn boundary and converges the store", async () => {
		const { core, store, agent, warnings } = setup();
		await agent.startTask({ text: "do the thing" });
		await agent.flush();
		// The turn's tail: what the runtime persisted after the last successful read.
		core.transcript = [
			...core.transcript,
			{ message: { role: "assistant", content: "the final reply", id: "a9" } },
		];
		const originalRead = core.readDisplayMessages.bind(core);
		let failed = false;
		core.readDisplayMessages = async () => {
			if (!failed) {
				failed = true;
				throw new Error("bridge still waking from doze");
			}
			return originalRead();
		};

		// The boundary an interactive turn closes on: its settle read is the only read left to carry the
		// tail, and after it no further event arrives to re-trigger one.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle", ts: 1 } });
		// The failed read retries on a 750 ms backoff; give it room.
		await nap(1500);
		await agent.flush();

		const messages = store.get().clineMessages as Array<{ text?: string }>;
		expect(messages.some((message) => message.text === "the final reply")).toBe(true);
		expect(warnings.some((w) => w.includes("turn-boundary transcript read failed"))).toBe(true);
	});

	it("keeps the live conversation's event rows when the resume reseed reads quietly", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });
		core.emit(startedNotice());
		await agent.flush();
		expect(compactionRowsOf(store)).toHaveLength(1);

		// The reseed's read: it compares and appends, so it must not install this read's identity map,
		// clear the streamed-row adoptions, or drop the event-minted dividers of the conversation on screen.
		if (!agent.readSessionTranscript) {
			throw new Error("the adapter must expose readSessionTranscript");
		}
		await agent.readSessionTranscript("sess-1", { quiet: true });

		// A later publish composes from the bookkeeping; the divider must still be in it.
		core.emit(noticeEnvelope({ noticeType: "status", message: "overflow-recovery-compacted" }));
		await agent.flush();
		expect(compactionRowsOf(store)).toHaveLength(1);
		expect(infoRowsOf(store).some((row) => row.text === "overflow-recovery-compacted")).toBe(true);
	});

	it("warns once about tool results it deliberately does not render", async () => {
		const { core, agent, warnings } = setup();
		core.transcript = [
			{
				message: {
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "read_file", input: { path: "/a.ts" } }],
				},
			},
			{ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "file body" }] } },
		];

		await agent.startTask({ text: "x" });
		await agent.flush();

		// The call itself renders; only the successful read output is omitted, and only logged once.
		expect(warnings.filter((w) => w.includes("not rendered"))).toHaveLength(1);
	});

	it("still refreshes the transcript for unmapped SDK events", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "x" });
		const before = core.displayReads;

		core.emit({ type: "agent_event", payload: { sessionId: "sess-1", event: { type: "tool_call" } } });
		await agent.flush();

		expect(core.displayReads).toBeGreaterThan(before);
	});

	it("hands host subscribers mapped events only, never raw envelopes", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "x" });

		const seen: AgentEvent[] = [];
		agent.subscribe((event) => seen.push(event));
		core.emit({ type: "hook", payload: { sessionId: "sess-1", hookEventName: "tool_call" } });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });

		expect(seen.map((event) => event.type)).toEqual(["status"]);
	});

	it("closes the turn when a follow-up's boundary arrives before `send` resolves", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const agent = createClineCoreAgent({ core, store, tracker, buildConfig: () => ({}) });
		await agent.startTask({ text: "write an essay" });
		tracker.turnStarted();

		// An interactive follow-up sent into an idle session runs its whole turn inside `send`, boundary
		// event included, so the phase must already be settled by the time the promise resolves.
		core.duringSend = (emit) => emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.sendInput("sess-1", "again");

		expect(tracker.current()).toBe("idle");
	});


	it("keeps a follow-up queued into a running turn streaming", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const agent = createClineCoreAgent({ core, store, tracker, buildConfig: () => ({}) });
		await agent.startTask({ text: "write an essay" });
		tracker.turnStarted();

		// Queued delivery resolves while the turn is still going: no boundary has been reported, so nothing
		// may close it — a blanket "send resolved, therefore done" would cut the footer mid-reply.
		core.duringSend = (emit) => emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		await agent.sendInput("sess-1", "and again");

		expect(tracker.current()).toBe("streaming");
	});

	it("leaves a rejected command as one Skipped row plus the user's reason", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const interactions = new AskCoordinator({ store, tracker });
		const agent = createClineCoreAgent({ core, store, tracker, buildConfig: () => ({}), interactions });
		await agent.startTask({ text: "list files" });

		const deciding = interactions.requestToolApproval({
			toolCallId: "c1",
			toolName: "run_commands",
			input: { commands: ["ls"] },
		});
		await Promise.resolve();
		core.transcript = [
			entry("user", "do the thing"),
			entry("assistant", [{ type: "tool_use", id: "c1", name: "run_commands", input: { commands: ["ls"] } }]),
			entry("user", [
				{
					type: "tool_result",
					tool_use_id: "c1",
					name: "run_commands",
					is_error: true,
					content: '{"error":"The run_commands call was rejected and did NOT run."}',
				},
			]),
		];

		interactions.resolvePending("noButtonClicked", "use tabs instead");
		await deciding;
		await agent.flush();

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.filter((row) => row.say === "command")).toHaveLength(1);
		expect(rows.some((row) => row.say === "error")).toBe(false);
		expect(rows.some((row) => row.say === "user_feedback" && row.text === "use tabs instead")).toBe(true);
		expect(rows.some((row) => (row.text ?? "").includes('{"error"'))).toBe(false);
	});

	it("replaces an answered approval card with the transcript row instead of stacking them", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const interactions = new AskCoordinator({ store, tracker });
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({}),
			interactions,
		});
		await agent.startTask({ text: "list files" });

		const deciding = interactions.requestToolApproval({
			toolCallId: "c1",
			toolName: "run_commands",
			input: { commands: ["ls"] },
		});
		await Promise.resolve();
		// The runtime persists the assistant message (tool call included) while the prompt is still open.
		core.transcript = [
			entry("user", "do the thing"),
			entry("assistant", [{ type: "tool_use", id: "c1", name: "run_commands", input: { commands: ["ls"] } }]),
		];
		await agent.flush();

		const whilePending = store.get().clineMessages as HostClineMessage[];
		const card = whilePending.find((row) => row.ask === "command");
		expect(card).toBeDefined();
		// One row per command: the card on screen stands in for the transcript's.
		expect(whilePending.filter((row) => row.say === "command")).toHaveLength(0);

		interactions.resolvePending("yesButtonClicked");
		await deciding;
		await agent.flush();

		const after = store.get().clineMessages as HostClineMessage[];
		const commandRows = after.filter((row) => row.say === "command");
		expect(commandRows).toHaveLength(1);
		// It landed on the card's id, so the webview updates that row rather than appending under it.
		expect(commandRows[0]?.ts).toBe(card?.ts);
		expect(after.some((row) => row.ask === "command")).toBe(false);
	});

	it("puts a follow-up above the reply it asks for", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const agent = createClineCoreAgent({ core, store, tracker: new TurnTracker(store), buildConfig: () => ({}) });
		core.transcript = [entry("user", "first"), entry("assistant", "one")];
		await agent.startTask({ text: "first" });

		core.transcript = [
			entry("user", "first"),
			entry("assistant", "one"),
			entry("user", "again"),
			entry("assistant", "two"),
		];
		// The invariant is *when the row appears*, not where it sits in an array: the webview's replica
		// appends every unseen `ts` and never re-sorts within an epoch, so a request whose id is minted
		// after its reply's rows renders above them for the rest of the conversation. Streaming mints ids as
		// it goes, and display messages are only written at `iteration_end`, so waiting for the transcript
		// always loses that race.
		let beforeStream: Array<{ say?: string; text?: string; ts: number }> = [];
		core.duringSend = (emit) => {
			beforeStream = (store.get().clineMessages as HostClineMessage[]).map((row) => ({
				say: row.say,
				text: row.text,
				ts: row.ts,
			}));
			emit(contentStart({ type: "content_start", contentType: "text", accumulated: "two" }));
		};

		await agent.sendInput("sess-1", "again");
		await nap(20);

		// The request is on screen the moment the runtime takes it, before anything of its turn exists.
		const early = beforeStream.filter((row) => row.say === "user_feedback");
		expect(early).toHaveLength(1);
		expect(early[0]?.text).toBe("again");
		expect(beforeStream.some((row) => row.text === "two")).toBe(false);

		// The transcript's own copy takes that id rather than adding a second bubble, and stays above the answer.
		const rows = store.get().clineMessages as HostClineMessage[];
		const feedback = rows.filter((row) => row.say === "user_feedback");
		expect(feedback).toHaveLength(1);
		expect(feedback[0]?.ts).toBe(early[0]?.ts);
		expect(rows.findIndex((row) => row.say === "user_feedback")).toBeLessThan(rows.length - 1);
	});

	it("ignores events from a session it stopped", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const agent = createClineCoreAgent({ core, store, tracker, buildConfig: () => ({}) });
		await agent.startTask({ text: "first" });

		// Stopping a session does not silence it: teardown events arrive during the next task. The new
		// session's id is unknown until its first envelope, so an unguarded adapter adopts the old one and
		// reads that abandoned conversation back into the fresh epoch.
		core.nextSessionId = "sess-2";
		core.duringStart = (emit) => {
			emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
			emit({ type: "ended", payload: { sessionId: "sess-1", reason: "aborted", ts: 5 } });
		};

		await agent.startTask({ text: "second" });

		// The abandoned session's `status: running` must not drive the footer of the task that just started.
		expect(tracker.current()).toBeUndefined();
		expect(agent.currentSessionId?.()).toBe("sess-2");
	});

	it("starts the next task even when stopping the previous session never finishes", async () => {
		const core = new FakeCore();
		core.hangOnStop = true;
		const store = new HostStateStore({ platform: "android" });
		const warnings: string[] = [];
		const agent = createClineCoreAgent({
			core,
			store,
			tracker: new TurnTracker(store),
			buildConfig: () => ({}),
			stopPreviousSessionMs: 20,
			logger: { warn: (message) => warnings.push(message) },
		});
		await agent.startTask({ text: "first" });

		await agent.startTask({ text: "second" });

		// The transcript was already cleared for the new task; blocking on a wedged stop left a blank chat
		// with no request in flight and no error the user could act on.
		expect(core.startInputs.map((input) => input.prompt)).toEqual(["first", "second"]);
		expect(warnings.join("\n")).toInclude("did not finish within 20ms");
	});
});

describe("toHostEvent", () => {
	it("maps the three envelope variants the host acts on", () => {
		expect(toHostEvent({ type: "chunk", payload: { sessionId: "s", stream: "agent", chunk: "hi", ts: 5 } })).toEqual({
			type: "chunk",
			payload: { sessionId: "s", stream: "agent", chunk: "hi", ts: 5 },
		});
		expect(toHostEvent({ type: "status", payload: { sessionId: "s", status: "running" } })).toEqual({
			type: "status",
			payload: { sessionId: "s", status: "running" },
		});
		expect(toHostEvent({ type: "ended", payload: { sessionId: "s", reason: "aborted", ts: 7 } })).toEqual({
			type: "ended",
			payload: { sessionId: "s", reason: "aborted", ts: 7 },
		});
	});

	it("drops the SDK variants the host has no behavior for", () => {
		for (const type of [
			"agent_event",
			"hook",
			"session_snapshot",
			"pending_prompts",
			"pending_prompt_submitted",
			"team_progress",
		]) {
			expect(toHostEvent({ type, payload: { sessionId: "s" } })).toBeUndefined();
		}
	});

	it("rejects payloads that do not carry what the host needs", () => {
		expect(toHostEvent({ type: "ended", payload: { sessionId: "", reason: "done", ts: 1 } })).toBeUndefined();
		expect(toHostEvent({ type: "ended", payload: { sessionId: "s" } })).toBeUndefined();
		expect(toHostEvent({ type: "chunk", payload: { sessionId: "s", stream: "agent", chunk: 42, ts: 1 } })).toBeUndefined();
		expect(toHostEvent({ type: "status", payload: { sessionId: "s", status: 7 } })).toBeUndefined();
		expect(toHostEvent({ type: "status" })).toBeUndefined();
	});

	it("fills a timestamp when the SDK omits one", () => {
		const mapped = toHostEvent({ type: "ended", payload: { sessionId: "s", reason: "completed" } });
		const ts = mapped && mapped.type === "ended" ? typeof mapped.payload.ts : "none";
		expect(ts).toBe("number");
	});

	it("normalizes streaming content_start into a host delta", () => {
		expect(
			toHostEvent({
				type: "agent_event",
				payload: { sessionId: "s", event: { type: "content_start", contentType: "text", text: "Hel", accumulated: "Hello" }, ts: 1 },
			}),
		).toEqual({ type: "stream_delta", payload: { sessionId: "s", kind: "text", chunk: "Hel", accumulated: "Hello", ts: 1 } });

		expect(
			toHostEvent({
				type: "agent_event",
				payload: { sessionId: "s", event: { type: "content_start", contentType: "reasoning", reasoning: "hmm" } },
			}),
		).toMatchObject({ type: "stream_delta", payload: { kind: "reasoning", chunk: "hmm" } });

		expect(
			toHostEvent({ type: "agent_event", payload: { sessionId: "s", event: { type: "content_end", contentType: "text", text: "done" } } }),
		).toMatchObject({ type: "stream_end", payload: { kind: "text", text: "done" } });
	});

	it("leaves non-streaming agent events to the transcript refresh", () => {
		for (const event of [
			{ type: "content_start", contentType: "tool", toolName: "editor" },
			{ type: "done", reason: "completed", text: "", iterations: 1 },
			{ type: "usage", inputTokens: 1, outputTokens: 2, totalInputTokens: 1, totalOutputTokens: 2 },
			{ type: "content_start" },
		]) {
			expect(toHostEvent({ type: "agent_event", payload: { sessionId: "s", event } })).toBeUndefined();
		}
	});
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const nap = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const entry = (role: string, content: unknown): DisplayMessageLike => ({ message: { role, content } });

function streamSetup(
	options: {
		transcript?: DisplayMessageLike[];
		hostRows?: HostClineMessage[];
		publishPartial?: (rows: readonly HostClineMessage[]) => number;
	} = {},
) {
	const core = new FakeCore();
	if (options.transcript) {
		core.transcript = options.transcript;
	}
	const store = new HostStateStore({ platform: "android" });
	const tracker = new TurnTracker(store);
	const agent = createClineCoreAgent({
		core,
		store,
		tracker,
		buildConfig: () => ({}),
		streamCoalesceMs: 0,
		interactions: { hostRows: () => options.hostRows ?? [] },
		...(options.publishPartial ? { publishPartial: options.publishPartial } : {}),
	});
	return { core, store, tracker, agent };
}

const contentStart = (event: Record<string, unknown>): CoreSessionEventLike => ({
	type: "agent_event",
	payload: { sessionId: "sess-1", event },
});

describe("streaming partial messages", () => {
	it("streams over an unpersisted transcript instead of waiting for the turn to end", async () => {
		// The runtime writes display messages at `iteration_end`, so mid-turn the read comes back empty.
		// That must not take the prompt row with it: streamed rows are held back while the projection is
		// empty, so a wiped projection hid the entire reply until the turn finished.
		const { core, store, agent } = streamSetup({ transcript: [] });
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", text: "Hel", accumulated: "Hel" }));
		await tick();

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.map((row) => [row.say, row.text])).toEqual([
			["task", "go"],
			["text", "Hel"],
		]);
		expect(rows.at(-1)?.partial).toBe(true);
	});

	it("grows one text row as deltas arrive", async () => {
		const { core, store, agent } = streamSetup();
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", text: "He" }));
		await tick();
		let rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.at(-1)).toMatchObject({ say: "text", text: "He", partial: true });
		const rowTs = rows.at(-1)?.ts;

		core.emit(contentStart({ type: "content_start", contentType: "text", text: "llo" }));
		await tick();
		rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.at(-1)).toMatchObject({ ts: rowTs, text: "Hello", partial: true });
	});

	it("keeps reasoning in its own live row", async () => {
		const { core, agent, store } = streamSetup();
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "reasoning", reasoning: "thinking" }));
		core.emit(contentStart({ type: "content_start", contentType: "text", text: "answer" }));
		await tick();

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.slice(-2).map((row) => [row.say, row.text])).toEqual([
			["reasoning", "thinking"],
			["text", "answer"],
		]);
	});

	it("never shows the same paragraph twice while the transcript catches up", async () => {
		const { core, agent, store } = streamSetup({
			transcript: [entry("user", "go"), entry("assistant", "Hello world")],
		});
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", text: "Hello" }));
		await tick();

		const rows = (store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "text");
		expect(rows).toHaveLength(1);
		// The projected row is longer, so it wins; the partial flag keeps the caret visible.
		expect(rows[0]).toMatchObject({ text: "Hello world", partial: true });
	});

	it("closes the live row instead of leaving it streaming when the transcript has no copy", async () => {
		const { core, agent, store } = streamSetup();
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", text: "half a paragraph" }));
		await tick();
		core.emit(contentStart({ type: "content_end", contentType: "text", text: "half a paragraph" }));
		await agent.flush();

		// The block closed and the transcript has nothing to replace it with. Dropping it would lose what the
		// user watched being written; leaving it would leave a row claiming to still arrive. It goes back out
		// once, complete.
		const rows = (store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "text");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.partial ?? false).toBe(false);
	});

	it("stops streaming a thinking row the turn ended without persisting", async () => {
		// The reported bug's shape: reasoning streamed, then the turn ended (cancelled, failed, or a provider
		// that streamed thinking it never wrote down) with no transcript copy. `partial: true` renders the
		// block expanded with its toggle disabled, so an unreplaced row is a "Thinking…" that never stops and
		// can never be collapsed.
		const { core, agent, store } = streamSetup({ transcript: [entry("user", "the prompt")] });
		await agent.startTask({ text: "the prompt" });

		core.emit(
			contentStart({ type: "content_start", contentType: "reasoning", reasoning: "weighing two options" }),
		);
		await tick();
		const streaming = (store.get().clineMessages as HostClineMessage[]).find((row) => row.say === "reasoning");
		expect(streaming?.partial).toBe(true);

		core.emit(endedEvent("aborted"));
		await tick();

		const rows = store.get().clineMessages as HostClineMessage[];
		const thinking = rows.filter((row) => row.say === "reasoning");
		expect(thinking).toHaveLength(1);
		expect(thinking[0]?.text).toBe("weighing two options");
		expect(thinking[0]?.partial ?? false).toBe(false);
		// Nothing on screen may still claim to be arriving once the turn is over.
		expect(rows.some((row) => row.partial === true)).toBe(false);
	});

	it("corrects an unreplaced streaming row exactly once", async () => {
		const { core, agent, store } = streamSetup({ transcript: [entry("user", "the prompt")] });
		const snapshots: HostClineMessage[][] = [];
		store.subscribe((json) => snapshots.push(JSON.parse(json).clineMessages as HostClineMessage[]));

		await agent.startTask({ text: "the prompt" });
		core.emit(contentStart({ type: "content_start", contentType: "reasoning", reasoning: "a thought" }));
		await tick();
		core.emit(endedEvent("aborted"));
		await tick();
		await agent.refreshTranscript();
		await agent.refreshTranscript();

		const withThinking = snapshots.filter((rows) => rows.some((row) => row.say === "reasoning"));
		expect(withThinking.length).toBeGreaterThan(0);
		// Streaming snapshots carry it as `partial`; the closing correction is the only non-partial copy. The
		// replica keeps that row from then on, so repeating it in later snapshots would show a second
		// paragraph rather than update the one already on screen.
		expect(
			withThinking.filter((rows) => rows.some((row) => row.say === "reasoning" && !row.partial)),
		).toHaveLength(1);
	});

	it("opens a fresh reasoning row when the next iteration starts", async () => {
		// A steered request has its reasoning parts dropped from the recorded message, so its
		// iteration ends without a `content_end` and the reasoning row stays open. Desktop resets
		// streaming state on `iteration_start` for exactly this; without it the next iteration's
		// reasoning concatenates onto the same row, repeating the previous attempt's fragments.
		const { core, agent, store } = streamSetup({ transcript: [entry("user", "the prompt")] });
		await agent.startTask({ text: "the prompt" });

		core.emit(contentStart({ type: "content_start", contentType: "reasoning", reasoning: "first attempt" }));
		await tick();
		const firstTs = (store.get().clineMessages as HostClineMessage[])
			.find((row) => row.say === "reasoning")
			?.ts;
		expect(firstTs).toBeDefined();

		core.emit({ type: "agent_event", payload: { sessionId: "sess-1", event: { type: "iteration_start" } } });
		core.emit(contentStart({ type: "content_start", contentType: "reasoning", reasoning: "second attempt" }));
		await tick();

		const rows = (store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "reasoning");
		// No row carries the concatenation appending to the open row would have produced…
		expect(rows.some((row) => (row.text ?? "").includes("first attemptsecond attempt"))).toBe(false);
		// …and the new attempt streams on a fresh row.
		const live = rows.find((row) => row.partial === true);
		expect(live?.text).toBe("second attempt");
		expect(live?.ts).not.toBe(firstTs);
	});

	it("keeps host-owned rows through a refresh", async () => {
		const askRow: HostClineMessage = { ts: 999_999, type: "ask", ask: "tool", text: "{\"tool\":\"editor\"}", partial: false };
		const { agent, store } = streamSetup({ hostRows: [askRow] });
		await agent.startTask({ text: "go" });

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.at(-1)).toMatchObject({ ts: 999_999, ask: "tool" });
	});
});

/**
 * A session snapshots its provider config at start and `send` carries none, so a model change
 * saved mid-conversation has to be pushed into the live session — otherwise it only takes effect
 * after the chat is closed and reopened. The desktop does the same in-place update
 * (`SdkController.updateActiveSessionModel`).
 */
describe("applying the saved provider selection to the live session", () => {
	const providerSetup = (buildConfig: () => Record<string, unknown>) => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const warnings: string[] = [];
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig,
			logger: { warn: (message) => warnings.push(message) },
			streamCoalesceMs: 0,
		});
		if (!agent.applyProviderSelectionToActiveSession) {
			throw new Error(
				"the adapter must offer applyProviderSelectionToActiveSession, or a saved model cannot reach a live chat",
			);
		}
		return {
			core,
			store,
			tracker,
			agent,
			warnings,
			applyProviderSelection: agent.applyProviderSelectionToActiveSession.bind(agent),
		};
	};

	it("pushes the current selection into the live session", async () => {
		const providerConfig = { providerId: "openai-compatible", modelId: "qwen3-32b", fetch: () => new Promise(() => {}) };
		const { core, agent, applyProviderSelection } = providerSetup(() => ({
			providerId: "openai-compatible",
			modelId: "qwen3-32b",
			apiKey: "sk-test",
			baseUrl: "http://10.0.2.2:8000/v1",
			headers: { "X-Request-ID": "r-1" },
			thinking: true,
			reasoningEffort: "high",
			providerConfig,
		}));
		await agent.startTask({ text: "go" });

		expect(await applyProviderSelection()).toBe(true);

		// The update carries what the next start would have snapshotted — including the bridged
		// `fetch` inside `providerConfig`, which the runtime's merge only credits when the
		// providerConfig's own providerId matches.
		expect(core.connectionUpdates).toHaveLength(1);
		expect(core.connectionUpdates[0]?.sessionId).toBe("sess-1");
		expect(core.connectionUpdates[0]?.updates).toEqual({
			providerId: "openai-compatible",
			modelId: "qwen3-32b",
			providerConfig,
			apiKey: "sk-test",
			baseUrl: "http://10.0.2.2:8000/v1",
			headers: { "X-Request-ID": "r-1" },
			thinking: true,
			reasoningEffort: "high",
		});
	});

	it("sends only the fields the selection owns", async () => {
		// A selection without thinking/reasoning must not clear what the session holds: the update's
		// own normalization reads own-keys, so an explicit `undefined` would wipe them.
		const { core, agent, applyProviderSelection } = providerSetup(() => ({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
		}));
		await agent.startTask({ text: "go" });

		expect(await applyProviderSelection()).toBe(true);

		expect(core.connectionUpdates[0]?.updates).toEqual({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
		});
	});

	it("is a no-op with no live session", async () => {
		const { core, applyProviderSelection } = providerSetup(() => ({
			providerId: "anthropic",
			modelId: "claude",
		}));

		expect(await applyProviderSelection()).toBe(false);

		expect(core.connectionUpdates).toHaveLength(0);
	});

	it("reports false when the core cannot update a live session", async () => {
		const { core, agent, applyProviderSelection, warnings } = providerSetup(() => ({
			providerId: "anthropic",
			modelId: "claude",
		}));
		await agent.startTask({ text: "go" });
		(core as unknown as { updateSessionConnection?: unknown }).updateSessionConnection = undefined;

		expect(await applyProviderSelection()).toBe(false);

		expect(warnings.join("\n")).toContain("updateSessionConnection");
	});

	it("lets a failed update surface to the caller", async () => {
		const { core, agent, applyProviderSelection } = providerSetup(() => ({
			providerId: "anthropic",
			modelId: "claude",
		}));
		await agent.startTask({ text: "go" });
		core.failConnectionUpdate = "session sess-1 is gone";

		await expect(applyProviderSelection()).rejects.toThrow("session sess-1 is gone");
	});
});

/**
 * A cleared chat must stay cleared. The webview merges same-epoch rows and never truncates, so any row
 * the adapter republishes after a clear is permanent — which is what made "start a new chat" show the
 * previous conversation once the first reply arrived.
 */
describe("a cleared conversation stays cleared", () => {
	it("keeps one ts per message across refreshes of a session", async () => {
		const { core, store, agent } = streamSetup({ transcript: [entry("user", "prompt")] });
		await agent.startTask({ text: "prompt" });
		const before = (store.get().clineMessages as HostClineMessage[]).map((row) => row.ts);

		core.transcript = [entry("user", "prompt"), entry("assistant", "answer")];
		await agent.refreshTranscript();

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.slice(0, before.length).map((row) => row.ts)).toEqual(before);
		expect(rows).toHaveLength(2);
	});

	it("does not put the previous conversation back on screen when the next read fails", async () => {
		const { core, store, agent } = streamSetup({
			transcript: [entry("user", "the old prompt"), entry("assistant", "the old answer")],
		});
		await agent.startTask({ text: "the old prompt" });

		// The task-header X: stop the session, then raise the fence with an empty transcript.
		await agent.stopTask("sess-1");
		store.beginTranscript({ clineMessages: [] });

		// The next chat's first read fails (a session that has not flushed yet). A streaming delta must
		// not fall back to the cached transcript, because that cache is the conversation just cleared.
		core.readDisplayMessages = async () => {
			throw new Error("session not flushed yet");
		};
		core.transcript = [entry("user", "a brand new prompt")];
		await expect(agent.startTask({ text: "a brand new prompt" })).rejects.toThrow();

		core.emit(contentStart({ type: "content_start", contentType: "text", text: "Fresh" }));
		await tick();

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.some((row) => String(row.text ?? "").includes("old"))).toBe(false);
	});
});

/**
 * The turn must show up while it runs. `core.start` resolves only when the turn ends, so an adapter that
 * subscribes afterwards published nothing until the reply was already finished: the chat sat on
 * "Thinking…", and a tool approval came up as the transcript's only row — no prompt above it, which read
 * as if the agent had answered something else entirely.
 */
describe("streaming while the turn is still running", () => {
	it("adopts the session id from events so mid-turn refreshes have something to read", async () => {
		const { core, store, agent } = streamSetup({ transcript: [entry("user", "the prompt")] });
		core.startDelayMs = 40;
		core.duringStart = (emitSelf) => emitSelf({ type: "chunk", payload: { sessionId: "sess-1" } });

		const running = agent.startTask({ text: "the prompt" });
		await nap(15); // still mid-turn: `start` has not resolved, so only adopted ids refresh

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.map((row) => row.say)).toEqual(["task"]);

		await running;
	});
});

/**
 * Streaming rows are stamped from the wall clock, and the webview merges by `ts` without ever truncating —
 * so a row minted before the transcript exists sits above the prompt forever (that is how a half-finished
 * reasoning line became the task header), and a paragraph that mints a second id when the transcript
 * catches up shows twice.
 */
describe("streamed rows and the transcript", () => {
	it("streams below the prompt even before the transcript persists anything", async () => {
		const { core, store, agent } = streamSetup({ transcript: [] });
		core.startDelayMs = 40;
		core.duringStart = (emitSelf) => {
			emitSelf({ type: "chunk", payload: { sessionId: "sess-1" } });
			emitSelf(contentStart({ type: "content_start", contentType: "text", text: "Half a thought" }));
		};

		const running = agent.startTask({ text: "the prompt" });
		await nap(15);

		// The prompt owns the first slot and the streamed paragraph follows it. Holding the stream back
		// until something was persisted meant the whole reply landed in one shot at turn end — the reason a
		// thought looked like it "appeared out of thin air" on device.
		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.map((row) => [row.say, row.text])).toEqual([
			["task", "the prompt"],
			["text", "Half a thought"],
		]);
		await running;
	});

	it("lets the projected row take over the streamed row's id instead of duplicating it", async () => {
		const { core, store, agent } = streamSetup({ transcript: [entry("user", "the prompt")] });
		await agent.startTask({ text: "the prompt" });

		core.emit(contentStart({ type: "content_start", contentType: "text", text: "Done — plum." }));
		await tick();
		const streamed = (store.get().clineMessages as HostClineMessage[]).find((row) =>
			String(row.text ?? "").includes("plum"),
		);
		expect(streamed?.ts).toBeNumber();

		// The transcript catches up to the same paragraph.
		core.transcript = [entry("user", "the prompt"), entry("assistant", "Done — plum.")];
		await agent.refreshTranscript();

		const rows = (store.get().clineMessages as HostClineMessage[]).filter((row) =>
			String(row.text ?? "").includes("plum"),
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.ts).toBe(streamed?.ts);
	});
});

/**
 * The prompt is the first row of a conversation, so it has to be published before anything else can. The
 * transcript's first read may lag the turn (and `core.start` resolves only when it ends), and whichever row
 * publishes first takes the top slot in the webview — the task header — permanently, because same-epoch
 * merges never reorder. So the adapter shows the prompt itself and lets the projection take over its id.
 */
describe("the prompt goes up before the session does", () => {
	it("shows the task row immediately rather than leaving the slot open", async () => {
		const { core, store, agent } = streamSetup({ transcript: [] });
		core.startDelayMs = 40;

		const running = agent.startTask({ text: "the prompt" });
		await nap(10);

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.map((row) => row.say)).toEqual(["task"]);
		expect(rows[0]?.text).toBe("the prompt");
		await running;
	});

	it("does not duplicate the prompt once the transcript carries it", async () => {
		const { core, store, agent } = streamSetup({ transcript: [] });
		core.startDelayMs = 30;

		const running = agent.startTask({ text: "the prompt" });
		await nap(10);
		const optimisticTs = (store.get().clineMessages as HostClineMessage[])[0]?.ts;
		expect(optimisticTs).toBeNumber();

		core.transcript = [entry("user", "the prompt")];
		await running;

		const tasks = (store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "task");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]?.ts).toBe(optimisticTs);
	});
});

describe("attachments ride on the rows the page confirms against", () => {
	it("puts them on the task row before the transcript catches up, and keeps them once it does", async () => {
		const { core, store, agent } = streamSetup({ transcript: [] });
		core.startDelayMs = 40;

		const running = agent.startTask({
			text: "the prompt",
			images: ["data:image/png;base64,QUJD"],
			files: [".cline/uploads/notes.txt"],
		});
		await nap(10);

		// The page clears its optimistic copy of the submission against a row whose text, images and
		// files all match: the row has to carry them from the first patch, not only once the
		// transcript read catches up — otherwise the copy stays on screen as a second prompt.
		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows[0]?.say).toBe("task");
		expect(rows[0]?.images).toEqual(["data:image/png;base64,QUJD"]);
		expect(rows[0]?.files).toEqual([".cline/uploads/notes.txt"]);

		core.transcript = [
			entry("user", [
				{ type: "text", text: "the prompt" },
				{ type: "image", mediaType: "image/png", data: "QUJD" },
				{ type: "file", path: ".cline/uploads/notes.txt", content: "hello" },
			]),
		];
		await running;

		// The adopted transcript row keeps them: the row the optimistic copy was confirmed against is
		// replaced by this one, and a replacement without them would un-confirm it.
		const tasks = (store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "task");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]?.ts).toBe(rows[0]?.ts);
		expect(tasks[0]?.images).toEqual(["data:image/png;base64,QUJD"]);
		expect(tasks[0]?.files).toEqual([".cline/uploads/notes.txt"]);
	});

	it("puts them on a follow-up row too, and keeps them once the transcript carries it", async () => {
		const { core, store, agent } = streamSetup({ transcript: [] });
		await agent.startTask({ text: "the prompt" });

		await agent.sendInput("sess-1", "and a picture", {
			images: ["data:image/png;base64,QUJD"],
			files: [".cline/uploads/notes.txt"],
		});
		// What the runtime persists for the follow-up: the same blocks the projection reads back.
		core.transcript = [
			entry("user", "the prompt"),
			entry("user", [
				{ type: "text", text: "and a picture" },
				{ type: "image", mediaType: "image/png", data: "QUJD" },
				{ type: "file", path: ".cline/uploads/notes.txt", content: "hello" },
			]),
		];
		await agent.flush();

		const feedback = (store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "user_feedback");
		expect(feedback).toHaveLength(1);
		expect(feedback[0]?.text).toBe("and a picture");
		expect(feedback[0]?.images).toEqual(["data:image/png;base64,QUJD"]);
		expect(feedback[0]?.files).toEqual([".cline/uploads/notes.txt"]);
	});
});

describe("the partial-message channel", () => {
	it("sends streamed rows down the channel instead of re-patching the snapshot", async () => {
		const published: HostClineMessage[][] = [];
		const { core, store, agent } = streamSetup({
			publishPartial: (rows) => {
				published.push([...rows]);
				return 1;
			},
		});
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", accumulated: "Hel" }));
		await tick();
		core.emit(contentStart({ type: "content_start", contentType: "text", accumulated: "Hello there" }));
		await tick();

		expect(published).toHaveLength(2);
		const first = published[0]?.[0];
		const latest = published[1]?.[0];
		// Epoch rides along: an unstamped row reads as epoch 0 to the webview's reducer and is dropped as
		// stale once a task has raised the fence. `seq` rises with each publish so the newer copy wins.
		expect(latest).toMatchObject({ say: "text", text: "Hello there", partial: true, epoch: store.getTranscriptEpoch() });
		expect(latest?.seq ?? 0).toBeGreaterThan(first?.seq ?? 0);

		// The point of the channel: a delta no longer re-serializes the conversation. The snapshot still
		// carries only the prompt; the paragraph arrives as one row on its own stream.
		const rows = store.get().clineMessages as Array<{ text?: string }>;
		expect(rows.some((row) => String(row.text).includes("Hello"))).toBe(false);
	});

	it("patches snapshots while nothing is subscribed", async () => {
		// A task started before the webview mounts (or after it was recreated) has nowhere to stream to;
		// publishing reports zero listeners and the old path keeps the screen fed.
		const { core, store, agent } = streamSetup({ publishPartial: () => 0 });
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", accumulated: "Streaming" }));
		await tick();

		const rows = store.get().clineMessages as Array<{ text?: string; partial?: boolean }>;
		expect(rows.some((row) => row.text === "Streaming" && row.partial === true)).toBe(true);
	});

	it("ships the finished paragraph through the snapshot at close, even when the channel has subscribers", async () => {
		const published: HostClineMessage[][] = [];
		const { core, store, agent } = streamSetup({
			publishPartial: (rows) => {
				published.push([...rows]);
				return 1;
			},
		});
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", accumulated: "Hel" }));
		// No tick in between: the coalescing window never fires, so the snapshot's copy is the only
		// one that can carry this paragraph. It goes through the store rather than the channel on
		// purpose: the channel buffers frames behind the webview's own flush window, and a question
		// card patched inside that window would pin above the paragraph forever — a state patch
		// shares the store's total order with everything patched after it, so the paragraph is
		// pinned first.
		core.emit(contentStart({ type: "content_end", contentType: "text", text: "Hello there" }));

		const rows = store.get().clineMessages as Array<{ text?: string; partial?: boolean; seq?: number }>;
		const final = rows.filter((row) => row.text === "Hello there" && row.partial === false);
		expect(final).toHaveLength(1);
		// The seq rides along so the row wins the reducer's merge over the prefix frames already pinned.
		expect(final[0]?.seq ?? 0).toBeGreaterThan(0);
		// The finished row did not ride the channel: nothing else can overtake it there.
		expect(published.flat().some((row) => row.partial === false)).toBe(false);
	});

	it("carries the finished paragraph in the snapshot when nothing is subscribed", async () => {
		const { core, store, agent } = streamSetup({ publishPartial: () => 0 });
		await agent.startTask({ text: "go" });

		core.emit(contentStart({ type: "content_start", contentType: "text", accumulated: "Hel" }));
		core.emit(contentStart({ type: "content_end", contentType: "text", text: "Hello there" }));

		const rows = store.get().clineMessages as Array<{ text?: string; partial?: boolean }>;
		expect(rows.some((row) => row.text === "Hello there" && row.partial === false)).toBe(true);
	});

	it("does not carry a second copy when the transcript already holds the paragraph", async () => {
		// The projection's own copy merges with the streamed row by `ts` at the next refresh; a second
		// copy on screen could never be removed, because the webview never truncates one.
		const { core, store, agent } = streamSetup({
			publishPartial: () => 0,
			transcript: [entry("user", "go"), entry("assistant", "Hello there")],
		});
		await agent.startTask({ text: "go" });
		await agent.flush();

		core.emit(contentStart({ type: "content_start", contentType: "text", accumulated: "Hel" }));
		core.emit(contentStart({ type: "content_end", contentType: "text", text: "Hello there" }));

		const rows = (store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "text");
		expect(rows).toHaveLength(1);
	});
});

describe("continuing a conversation opened from history", () => {
	/** The display projection of a saved chat, and its canonical twin. */
	const savedTranscript: DisplayMessageLike[] = [
		{ message: { role: "user", content: "saved question", id: "m1" } },
		{ message: { role: "assistant", content: "saved answer", id: "m2" } },
	];
	const savedCanonical = [
		{ role: "user", content: "saved question", id: "m1" },
		{ role: "assistant", content: "saved answer", id: "m2" },
	];

	it("reopens it under its own id and sends the follow-up into it", async () => {
		const { core, agent } = setup();
		core.canonical.set("old", savedCanonical);
		if (!agent.continueStoredSession) {
			throw new Error("the adapter must offer continueStoredSession, or a chat opened from history cannot be used");
		}

		await agent.continueStoredSession("old", "and again?");

		const start = core.startInputs[0];
		if (!start) {
			throw new Error("nothing was started");
		}
		// Naming the stored id is what makes the runtime reuse that session's manifest and message file, so history
		// keeps one entry for the conversation rather than growing a copy each time it is reopened.
		expect(start.config).toMatchObject({ sessionId: "old", providerId: "anthropic", modelId: "claude-sonnet-4-5" });
		// Canonical messages, not display rows: the next turn needs the tool calls and results the projection drops.
		expect(start.initialMessages).toEqual(savedCanonical);
		expect(start.interactive).toBe(true);
		// No prompt on a resume start — carrying one is what tells the runtime to write fresh artifacts instead. The
		// message goes in as an ordinary follow-up, which also puts its row on screen before any reply can stream.
		expect(start.prompt).toBeUndefined();
		expect(core.sent).toEqual([{ sessionId: "sess-1", prompt: "and again?" }]);
	});

	it("keeps the row ids of the transcript already on screen", async () => {
		const { core, store, agent } = setup();
		core.transcript = savedTranscript;
		core.canonical.set("old", savedCanonical);
		if (!agent.readSessionTranscript || !agent.continueStoredSession) {
			throw new Error("opening and continuing a stored conversation both need the session-store surface");
		}

		const opened = await agent.readSessionTranscript("old");
		store.beginTranscript({ clineMessages: [...opened] });
		await agent.continueStoredSession("old", "and again?");

		// The follow-up goes up before its turn can stream a row, so it keeps the lower id and stays below the reply.
		const midRows = store.get().clineMessages as Array<{ say?: string; text?: string }>;
		expect(midRows.some((row) => row.say === "user_feedback" && row.text === "and again?")).toBe(true);

		await agent.flush();

		// Rows are keyed by `ts`, and a same-epoch merge never truncates: re-minting ids for rows already shown would
		// leave the whole conversation on screen twice, permanently.
		const rows = store.get().clineMessages as Array<{ ts: number; say?: string; text?: string }>;
		for (const row of opened) {
			expect(rows.filter((candidate) => candidate.ts === row.ts)).toHaveLength(1);
		}
	});

	it("refuses to continue a session with nothing stored", async () => {
		const { core, agent } = setup();
		if (!agent.continueStoredSession) {
			throw new Error("the adapter must offer continueStoredSession");
		}

		await expect(agent.continueStoredSession("gone", "hello?")).rejects.toThrow(/no stored messages/);
		expect(core.startInputs).toHaveLength(0);
	});
});

/**
 * Editing a past message and regenerating — the agent side of `TaskService/editMessageAndRegenerate`,
 * the message editor's "Reset Chat" button. The desktop (`SdkController.performEditMessageAndRegenerate`)
 * maps the edited display row to the canonical history by ordinal, seeds a fresh task with everything
 * before it, and sends the edited prompt. Same shape here through the runtime's seeding start: a start
 * that names no session id but carries `initialMessages` creates a new conversation persisted from
 * those messages right away, so the rebuilt chat is its own history entry and the replaced one survives.
 */
describe("editing a message and regenerating", () => {
	/** A two-exchange chat: the display projection, and its canonical twin. */
	const chatTranscript: DisplayMessageLike[] = [
		{ message: { role: "user", content: "first question", id: "m1" } },
		{ message: { role: "assistant", content: "first answer", id: "m2" } },
		{ message: { role: "user", content: "second question", id: "m3" } },
		{ message: { role: "assistant", content: "second answer", id: "m4" } },
	];
	const chatCanonical = [
		{ role: "user", content: "first question", id: "m1" },
		{ role: "assistant", content: "first answer", id: "m2" },
		{ role: "user", content: "second question", id: "m3" },
		{ role: "assistant", content: "second answer", id: "m4" },
	];

	it("truncates before the edited message and reseeds the survivors", async () => {
		const { core, agent } = setup();
		core.canonical.set("sess-1", chatCanonical);
		// What the runtime shows for the rebuilt session: only the messages that survived the edit.
		core.transcript = chatTranscript.slice(0, 2);
		core.nextSessionId = "sess-2";
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate, or the editor's Reset Chat cannot work");
		}

		const newId = await agent.editAndRegenerate({
			sessionId: "sess-1",
			userOrdinal: 2,
			text: "second question (edited)",
			images: ["data:image/png;base64,x"],
		});

		expect(newId).toBe("sess-2");
		const start = core.startInputs[0];
		if (!start) {
			throw new Error("nothing was started");
		}
		// No session id named: a seeding start creates a brand-new conversation rather than resuming
		// the replaced one — history keeps an entry for the rebuilt chat, and the old one survives.
		expect(start.config).toMatchObject({ providerId: "anthropic", modelId: "claude-sonnet-4-5" });
		expect((start.config as { sessionId?: string }).sessionId).toBeUndefined();
		// Everything before the second user message — canonical messages, not display rows, so tool
		// calls and results the projection drops come along — and nothing after it.
		expect(start.initialMessages).toEqual(chatCanonical.slice(0, 2));
		// No prompt on the start: the edited text goes in as a follow-up, which also puts its row on
		// screen before any reply can stream.
		expect(start.prompt).toBeUndefined();
		expect(start.interactive).toBe(true);
		expect(core.sent).toEqual([
			{ sessionId: "sess-2", prompt: "second question (edited)", userImages: ["data:image/png;base64,x"] },
		]);
	});

	it("stops the session it is replacing before starting the rebuilt one", async () => {
		const { core, agent } = setup();
		await agent.startTask({ text: "first question" });
		core.canonical.set("sess-1", chatCanonical);
		core.transcript = chatTranscript.slice(0, 2);
		core.nextSessionId = "sess-2";
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 2, text: "second question (edited)" });

		// The edited conversation supersedes the live one, and `core.start` would otherwise race it.
		expect(core.stopped).toEqual(["sess-1"]);
	});

	it("keeps the ids of the rows that survive and republishes none of the ones the edit dropped", async () => {
		const { core, store, agent } = setup();
		core.canonical.set("sess-1", chatCanonical);
		if (!agent.readSessionTranscript || !agent.editAndRegenerate) {
			throw new Error("opening and editing a conversation both need the session-store surface");
		}
		// The conversation as it stands on screen: the full four-row chat, read and published the way
		// the history service would.
		core.transcript = chatTranscript;
		const opened = await agent.readSessionTranscript("sess-1");
		store.beginTranscript({ clineMessages: [...opened] });

		// The runtime has reseeded: display reads now return only the surviving prefix.
		core.transcript = chatTranscript.slice(0, 2);
		core.nextSessionId = "sess-2";
		// The real core persists the edited follow-up to the transcript as part of sending it, with a
		// message id of its own — the id is what lets the projection tell the follow-up apart from the
		// rows above it and adopt the row the edit put on screen. The fake records sends only, so stand
		// in for the persistence here.
		const originalSend = core.send.bind(core);
		core.send = (input: { sessionId: string; prompt: string }) => {
			core.transcript = [
				...core.transcript,
				{ message: { role: "user", content: input.prompt, id: "m-edited-followup" } },
			];
			return originalSend(input);
		};

		await agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 2, text: "second question (edited)" });
		await agent.flush();

		const rows = store.get().clineMessages as Array<{ ts: number; text?: string }>;
		// The kept prefix rows land on the ids they already had — a same-epoch merge upserts them in
		// place instead of showing the conversation twice.
		for (const row of opened.slice(0, 2)) {
			expect(rows.filter((candidate) => candidate.ts === row.ts)).toHaveLength(1);
		}
		// The dropped half is gone from what the host publishes, and the edited row took its place once.
		expect(rows.some((row) => row.text === "second answer")).toBe(false);
		expect(rows.some((row) => row.text === "second question")).toBe(false);
		expect(rows.filter((row) => row.text === "second question (edited)")).toHaveLength(1);
		// Order: the kept prefix above the edited prompt — a same-epoch merge never re-sorts, so a
		// prefix row first seen after the edited one would render beneath it, permanently.
		const editedRow = rows.find((row) => row.text === "second question (edited)");
		const lastPrefixRow = rows.find((row) => row.ts === opened[1]?.ts);
		if (!editedRow || !lastPrefixRow) {
			throw new Error("the rebuilt transcript lost a row");
		}
		expect(editedRow.ts).toBeGreaterThan(lastPrefixRow.ts);
	});

	it("maps the ordinal past the prompts that have no bubble", async () => {
		const { core, agent } = setup();
		core.canonical.set("sess-1", [
			{ role: "user", content: "first question", id: "m1" },
			{ role: "user", content: "<hook_context source=\"ToolSuccess\">workspace notes</hook_context>", id: "m2" },
			{ role: "assistant", content: "first answer", id: "m3" },
			{ role: "user", content: "<user_input mode=\"act\">second question</user_input>", id: "m4" },
		]);
		// What the user sees: two bubbles. The hook injection has none, and the envelope is stripped.
		core.transcript = [
			{ message: { role: "user", content: "first question", id: "m1" } },
			{ message: { role: "assistant", content: "first answer", id: "m3" } },
			{ message: { role: "user", content: "second question", id: "m4" } },
		];
		core.nextSessionId = "sess-2";
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 2, text: "second question (edited)" });

		const start = core.startInputs[0];
		if (!start) {
			throw new Error("nothing was started");
		}
		// The second *visible* user message is the fourth canonical one — everything before it, hook
		// context included (the model still needs it), survives the edit. Counting the injection
		// would have truncated one message early and deleted the first answer.
		expect(start.initialMessages).toEqual((core.canonical.get("sess-1") ?? []).slice(0, 3));
		expect(core.sent).toEqual([{ sessionId: "sess-2", prompt: "second question (edited)" }]);
	});

	it("starts an edit of the first message from an empty conversation, and its row speaks as the task", async () => {
		const { core, store, agent } = setup();
		core.canonical.set("sess-1", chatCanonical);
		// Nothing survives the edit of the opening message: a start with no seed at all.
		core.transcript = [];
		core.nextSessionId = "sess-2";
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 1, text: "first question (edited)" });

		const start = core.startInputs[0];
		if (!start) {
			throw new Error("nothing was started");
		}
		expect(start.initialMessages).toBeUndefined();
		// The row takes the `say` the projection gives the opening user message, so `adoptTs`
		// recognizes it when the transcript catches up instead of duplicating it.
		const rows = store.get().clineMessages as Array<{ say?: string; text?: string }>;
		expect(rows.find((row) => row.text === "first question (edited)")?.say).toBe("task");
	});

	it("titles the rebuilt conversation with the first user message, the way the desktop does", async () => {
		const { core, agent } = setup();
		core.canonical.set("sess-1", chatCanonical);
		core.transcript = chatTranscript.slice(0, 2);
		core.nextSessionId = "sess-2";
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 2, text: "second question (edited)" });

		const start = core.startInputs[0];
		if (!start) {
			throw new Error("nothing was started");
		}
		// The replaced task carries the opening message as its history title; the rebuilt one must
		// carry the same, or the pair lands in history under two different titles and reads as two
		// unrelated chats. The desktop stamps `historyTitle` at start the same way.
		expect(start.sessionMetadata).toMatchObject({ title: "first question" });
	});

	it("titles an edit of the first message with the edited text", async () => {
		const { core, agent } = setup();
		core.canonical.set("sess-1", chatCanonical);
		core.transcript = [];
		core.nextSessionId = "sess-2";
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 1, text: "first question (edited)" });

		const start = core.startInputs[0];
		if (!start) {
			throw new Error("nothing was started");
		}
		// The opening message *is* the conversation's title now — the desktop's `historyTitle` for
		// ordinal 1 is the edited text, which is also what the runtime's backfill would derive from
		// the follow-up, so stamping it changes nothing but makes the title explicit.
		expect(start.sessionMetadata).toMatchObject({ title: "first question (edited)" });
	});

	it("normalizes the stamped title the way a prompt-derived one is normalized", async () => {
		const { core, agent } = setup();
		core.canonical.set("sess-1", [
			{
				role: "user",
				content: [{ type: "text", text: "<user_input mode=\"act\">first question\nsecond line</user_input>" }],
				id: "m1",
			},
			{ role: "assistant", content: "first answer", id: "m2" },
			{ role: "user", content: "second question", id: "m3" },
		]);
		core.nextSessionId = "sess-2";
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 2, text: "second question (edited)" });

		const start = core.startInputs[0];
		if (!start) {
			throw new Error("nothing was started");
		}
		// Envelope stripped, first line only — the shape `deriveTitleFromPrompt` gives the replaced
		// task's title, so the rebuilt chat's title matches the one it replaces.
		expect(start.sessionMetadata).toMatchObject({ title: "first question" });
	});

	it("refuses when there is nothing to edit from", async () => {
		const { core, agent } = setup();
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await expect(agent.editAndRegenerate({ sessionId: "gone", userOrdinal: 1, text: "x" })).rejects.toThrow(
			/no stored messages/,
		);
		expect(core.startInputs).toHaveLength(0);
	});

	it("refuses when the ordinal maps to no message, leaving the conversation as it was", async () => {
		const { core, agent } = setup();
		core.canonical.set("sess-1", chatCanonical);
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}

		await expect(agent.editAndRegenerate({ sessionId: "sess-1", userOrdinal: 9, text: "x" })).rejects.toThrow(
			/could not map/i,
		);
		expect(core.startInputs).toHaveLength(0);
		expect(core.stopped).toHaveLength(0);
	});
});


/**
 * The SDK agent answers with a text block and stops; nothing in the transcript says "this was the answer".
 * Desktop infers it at turn end (`message-translator.ts`, its `done` handler): the last text row is retagged
 * in place — same `ts`, so the webview upserts it — into a completion row, which is the green box. Android has
 * to make the same inference or an ordinary reply ends with no final-message visual at all.
 */
describe("the final message of a turn that just stops", () => {
	const quietTranscript = (): DisplayMessageLike[] => [entry("user", "the prompt"), entry("assistant", "All done.")];
	const idleEvent = { type: "status", payload: { sessionId: "sess-1", status: "idle" } } as const;
	const runningEvent = { type: "status", payload: { sessionId: "sess-1", status: "running" } } as const;

	const rowsOf = (store: ReturnType<typeof streamSetup>["store"]): HostClineMessage[] =>
		store.get().clineMessages as HostClineMessage[];
	const tail = (store: ReturnType<typeof streamSetup>["store"]): HostClineMessage | undefined => {
		const rows = rowsOf(store);
		return rows[rows.length - 1];
	};

	it("marks a plain-text answer as the final message once the turn ends", async () => {
		const { core, store, agent } = streamSetup({ transcript: quietTranscript() });

		await agent.startTask({ text: "the prompt" });
		core.emit(idleEvent);
		await agent.flush();

		expect(rowsOf(store).map((row) => row.say)).toEqual(["task", "completion_result"]);
		expect(tail(store)?.text).toBe("All done.");
	});

	it("does not crown a paragraph the model is still writing", async () => {
		const { core, store, agent } = streamSetup({ transcript: [] });
		core.startDelayMs = 60;
		core.duringStart = (emit) => {
			core.transcript = quietTranscript();
			emit(contentStart({ type: "content_start", contentType: "text", text: "All done." }));
		};

		const running = agent.startTask({ text: "the prompt" });
		await nap(15);

		// Mid-turn the row is what it always was. Promoting here would put a completion box over work that has
		// not finished, on a runtime that is still streaming into it.
		expect(tail(store)?.say).toBe("text");

		await running;
		core.emit(idleEvent);
		await agent.flush();
		expect(tail(store)?.say).toBe("completion_result");
	});

	it("leaves a cancelled turn's unfinished sentence alone", async () => {
		const { core, store, tracker, agent } = streamSetup({ transcript: quietTranscript() });

		await agent.startTask({ text: "the prompt" });
		core.emit(runningEvent);
		await agent.abortTask("sess-1");
		await agent.flush();

		// The user stopped this one; nothing ended, and a green box would claim otherwise.
		expect(tracker.current()).toBe("resumable");
		expect(tail(store)?.say).toBe("text");
	});

	it("gives every turn its own box and keeps the earlier ones", async () => {
		const { core, store, agent } = streamSetup({ transcript: quietTranscript() });

		await agent.startTask({ text: "the prompt" });
		core.emit(idleEvent);
		await agent.flush();

		core.transcript = [...quietTranscript(), entry("user", "and now?"), entry("assistant", "Second answer.")];
		await agent.sendInput("sess-1", "and now?");
		core.emit(idleEvent);
		await agent.flush();

		// Each turn's ending promotes its own row, and the first must survive the second: the transcript still
		// calls it `text`, so a snapshot that forgot the retag would strip boxes off history as it grows.
		expect(rowsOf(store).filter((row) => row.say === "completion_result").map((row) => row.text)).toEqual([
			"All done.",
			"Second answer.",
		]);
	});

	it("spells the plan-mode answer the way the webview's plan box reads", async () => {
		const { core, store, agent } = streamSetup({ transcript: quietTranscript() });
		store.patch({ mode: "plan" });

		await agent.startTask({ text: "the prompt" });
		core.emit(idleEvent);
		await agent.flush();

		expect(tail(store)?.say).toBe("plan_completion_result");
	});

	it("does not add a second box to a turn that ended with the completion tool", async () => {
		const { core, store, agent } = streamSetup({
			transcript: [
				entry("user", "the prompt"),
				entry("assistant", [{ type: "tool_use", id: "t1", name: "submit_and_exit", input: { summary: "Bye." } }]),
			],
		});

		await agent.startTask({ text: "the prompt" });
		core.emit(idleEvent);
		await agent.flush();

		const boxes = rowsOf(store).filter((row) => row.say === "completion_result");
		expect(boxes).toHaveLength(1);
		expect(boxes[0]?.text).toBe("Bye.");
	});

	it("shows the box again when the conversation is reopened from history", async () => {
		const { core, agent } = setup();
		core.transcript = quietTranscript();
		if (!agent.readSessionTranscript) {
			throw new Error("opening a stored conversation needs the session-store surface");
		}

		// The retag is not in what the runtime stored, so reopening has to infer it again — otherwise the answer
		// loses its box the moment the user leaves and comes back.
		const opened = await agent.readSessionTranscript("old");
		expect(opened[opened.length - 1]?.say).toBe("completion_result");
		expect(opened[opened.length - 1]?.text).toBe("All done.");
	});
});

/* ---------------------------------------------------------------------------
 * Compaction visibility — the desktop's `case "notice"` in message-translator.ts
 *
 * The SDK reports compaction progress as status notices inside `agent_event` envelopes. The
 * desktop turns them into `say: "compaction"` divider rows updated in place; the adapter must do
 * the same, or a long conversation on the phone compacts silently — the user never learns the
 * context shrank, and the auto-compaction feature looks like it does nothing.
 * ------------------------------------------------------------------------- */

/** A notice inside an `agent_event` envelope, the shape the runtime actually emits. */
const noticeEnvelope = (event: Record<string, unknown>, sessionId = "sess-1"): CoreSessionEventLike => ({
	type: "agent_event",
	payload: { sessionId, ts: 1, event: { type: "notice", ...event } },
});

const compactionNotice = (metadata: Record<string, unknown>, sessionId = "sess-1"): CoreSessionEventLike =>
	noticeEnvelope(
		{ noticeType: "status", message: typeof metadata.kind === "string" ? `${metadata.kind}-notice` : "", metadata },
		sessionId,
	);

const startedNotice = (kind = "auto_compaction"): CoreSessionEventLike =>
	compactionNotice({ kind, reason: kind, phase: "started" });

const completedNotice = (kind = "auto_compaction"): CoreSessionEventLike =>
	compactionNotice({
		kind,
		reason: kind,
		phase: "completed",
		tokensBefore: 120_000,
		tokensAfter: 40_000,
		messagesBefore: 84,
		messagesAfter: 12,
	});

const compactionRowsOf = (store: ReturnType<typeof setup>["store"]): HostClineMessage[] =>
	(store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "compaction");

const infoRowsOf = (store: ReturnType<typeof setup>["store"]): HostClineMessage[] =>
	(store.get().clineMessages as HostClineMessage[]).filter((row) => row.say === "info");

const compactionInfoOf = (row: HostClineMessage | undefined): Record<string, unknown> | undefined => {
	if (!row?.text) {
		return undefined;
	}
	try {
		return JSON.parse(row.text) as Record<string, unknown>;
	} catch {
		return undefined;
	}
};

describe("auto compaction visibility", () => {
	it("puts a started divider on screen the moment the notice arrives", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(startedNotice());

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])).toEqual({ status: "started", mode: "auto" });
	});

	it("updates the divider in place when the compaction completes", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(startedNotice());
		const startedTs = compactionRowsOf(store)[0]?.ts;
		core.emit(completedNotice());

		const rows = compactionRowsOf(store);
		// Same ts — the webview upserts by ts, so this replaces the started row instead of stacking one.
		expect(rows).toHaveLength(1);
		expect(rows[0]?.ts).toBe(startedTs);
		expect(compactionInfoOf(rows[0])).toMatchObject({
			status: "completed",
			mode: "auto",
			tokensBefore: 120_000,
			tokensAfter: 40_000,
			messagesBefore: 84,
			messagesAfter: 12,
		});
	});

	it("marks a skipped compaction as skipped on the open divider", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(startedNotice());
		core.emit(compactionNotice({ kind: "auto_compaction", phase: "skipped" }));

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])?.status).toBe("skipped");
	});

	it("drops the budget-adjusted diagnostic the desktop drops", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		// The exact notice the SDK emits after an agentic compaction trims its budget: the message is
		// the internal slug, and the metadata carries no `phase` (so it never becomes a divider).
		core.emit(
			noticeEnvelope({
				noticeType: "status",
				message: "compaction-budget-adjusted",
				metadata: {
					kind: "compaction_budget_emergency",
					reason: "compaction_budget_emergency",
					iteration: 3,
					policyIntent: "protect_recent",
				},
			}),
		);

		expect(compactionRowsOf(store)).toHaveLength(0);
		expect(infoRowsOf(store)).toHaveLength(0);
	});
});

describe("auto compaction visibility, continued", () => {
	it("lets an unrecognized status notice fall through to an info row", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(noticeEnvelope({ noticeType: "status", message: "some-future-status" }));

		const infos = infoRowsOf(store);
		expect(infos).toHaveLength(1);
		expect(infos[0]?.text).toBe("some-future-status");
	});

	it("lets a non-status notice fall through to an info row", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(noticeEnvelope({ noticeType: "recovery", message: "recovered from a hiccup" }));

		const infos = infoRowsOf(store);
		expect(infos).toHaveLength(1);
		expect(infos[0]?.text).toBe("recovered from a hiccup");
	});

	it("cancels a divider left open when the turn ends with done", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(startedNotice());
		core.emit({ type: "agent_event", payload: { sessionId: "sess-1", event: { type: "done", reason: "aborted" } } });

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])?.status).toBe("cancelled");
	});

	it("fails a divider left open when a non-recoverable error ends the turn", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(startedNotice());
		core.emit({
			type: "agent_event",
			payload: { sessionId: "sess-1", event: { type: "error", error: "boom", recoverable: false } },
		});

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])?.status).toBe("failed");
	});

	it("keeps a divider open across a recoverable error", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(startedNotice());
		core.emit({
			type: "agent_event",
			payload: { sessionId: "sess-1", event: { type: "error", error: "one tool failed", recoverable: true } },
		});

		expect(compactionInfoOf(compactionRowsOf(store)[0])?.status).toBe("started");
	});

	it("cancels a divider left open when an interactive turn goes idle", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });

		core.emit(startedNotice());
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])?.status).toBe("cancelled");
	});

	it("does not leak the last conversation's dividers into the next one", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });
		core.emit(startedNotice());
		core.emit(completedNotice());
		expect(compactionRowsOf(store)).toHaveLength(1);

		core.nextSessionId = "sess-2";
		await agent.startTask({ text: "a new task" });

		expect(compactionRowsOf(store)).toHaveLength(0);
	});
});

/* ---------------------------------------------------------------------------
 * Manual compaction — `SdkCompactionCoordinator.runCompaction` on the desktop
 *
 * The webview's `/compact` (alias `/smol`) and the header's compact button call
 * `SlashService/condense`; the adapter's `compactConversation` is what answers it. The runner
 * arrives through the `manualCompaction` port because the SDK is not a dependency of this bundle.
 * ------------------------------------------------------------------------- */

function compactionSetup(manualCompaction?: ManualCompactionPort) {
	const core = new FakeCore();
	const store = new HostStateStore({ platform: "android" });
	const tracker = new TurnTracker(store);
	const warnings: string[] = [];
	const agent = createClineCoreAgent({
		core,
		store,
		tracker,
		buildConfig: () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }),
		...(manualCompaction ? { manualCompaction } : {}),
		logger: { warn: (message) => warnings.push(message) },
	});
	return { core, store, tracker, agent, warnings };
}

describe("manual compaction", () => {
	it("compacts the live session, persists the sidecar, and finishes the divider", async () => {
		const calls: Array<{ sessionId: string; messages: readonly unknown[] }> = [];
		const { core, store, agent } = compactionSetup(async (input) => {
			calls.push({ sessionId: input.sessionId, messages: input.messages });
			// The runner reports its counters the way the SDK does; the adapter must prefer them.
			input.emitStatusNotice?.("compacted", {
				kind: "manual_compaction",
				reason: "manual_compaction",
				phase: "completed",
				tokensBefore: 90_000,
				tokensAfter: 20_000,
				messagesBefore: 30,
				messagesAfter: 5,
			});
			return { compacted: true, messages: [{ role: "user", content: "summary" }], compactionState: { version: 1 } };
		});
		core.canonical.set("sess-1", [
			{ role: "user", content: "one" },
			{ role: "assistant", content: "two" },
		]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		await agent.compactConversation?.();

		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ sessionId: "sess-1" });
		expect(core.compactionPersisted).toEqual([{ sessionId: "sess-1", state: { version: 1 } }]);
		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])).toEqual({
			status: "completed",
			mode: "manual",
			tokensBefore: 90_000,
			tokensAfter: 20_000,
			messagesBefore: 30,
			messagesAfter: 5,
		});
	});

	it("falls back to its own counters when the runner reports none", async () => {
		const { core, store, agent } = compactionSetup(async () => ({
			compacted: true,
			messages: [{ role: "user", content: "summary" }],
			compactionState: { version: 1 },
		}));
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		await agent.compactConversation?.();

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])).toEqual({
			status: "completed",
			mode: "manual",
			messagesBefore: 1,
			messagesAfter: 1,
		});
	});

	it("shows a started divider while the compaction runs", async () => {
		let release: (() => void) | undefined;
		const { core, store, agent } = compactionSetup(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ compacted: true, messages: [], compactionState: { version: 1 } });
				}),
		);
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		const pending = agent.compactConversation?.();
		await tick();
		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])).toEqual({ status: "started", mode: "manual" });

		release?.();
		await pending;
		// The same row, now terminal — the started divider was updated in place, not left spinning.
		const rowsAfter = compactionRowsOf(store);
		expect(rowsAfter).toHaveLength(1);
		expect(compactionInfoOf(rowsAfter[0])?.status).toBe("completed");
	});

	it("marks a declined compaction as skipped", async () => {
		const { core, store, agent } = compactionSetup(async () => ({ compacted: false, messages: [] }));
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		await agent.compactConversation?.();

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])).toEqual({ status: "skipped", mode: "manual" });
		expect(core.compactionPersisted).toHaveLength(0);
	});

	it("fails the divider and says so when the runner throws", async () => {
		const { core, store, agent } = compactionSetup(async () => {
			throw new Error("provider refused");
		});
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		// The failure is a row, not a rejected RPC — the desktop resolves too.
		await expect(agent.compactConversation?.()).resolves.toBeUndefined();

		const rows = compactionRowsOf(store);
		expect(rows).toHaveLength(1);
		expect(compactionInfoOf(rows[0])?.status).toBe("failed");
		expect(infoRowsOf(store).map((row) => row.text)).toContain(COMPACTION_FAILURE_MESSAGE);
	});

	it("fails the divider when the sidecar cannot be persisted", async () => {
		const { core, store, agent } = compactionSetup(async () => ({
			compacted: true,
			messages: [],
			compactionState: { version: 1 },
		}));
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		core.compactionPersistFails = true;
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		await agent.compactConversation?.();

		expect(compactionInfoOf(compactionRowsOf(store)[0])?.status).toBe("failed");
		expect(infoRowsOf(store).map((row) => row.text)).toContain(COMPACTION_FAILURE_MESSAGE);
	});

	it("refuses while a turn is running, with the desktop's sentence", async () => {
		let ran = false;
		const { core, store, agent } = compactionSetup(async () => {
			ran = true;
			return { compacted: true, messages: [], compactionState: { version: 1 } };
		});
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		// startTask leaves the turn in flight until an `ended`/`idle` boundary arrives.
		const starting = agent.startTask({ text: "do the thing" });
		await tick();

		await agent.compactConversation?.();

		expect(ran).toBe(false);
		expect(infoRowsOf(store).map((row) => row.text)).toContain(COMPACTION_TURN_RUNNING_MESSAGE);
		expect(compactionRowsOf(store)).toHaveLength(0);
		core.emit(endedEvent());
		await starting;
	});

	it("says there is nothing to compact when the transcript is empty", async () => {
		let ran = false;
		const { core, store, agent } = compactionSetup(async () => {
			ran = true;
			return { compacted: true, messages: [], compactionState: { version: 1 } };
		});
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		await agent.compactConversation?.();

		expect(ran).toBe(false);
		expect(infoRowsOf(store).map((row) => row.text)).toContain(COMPACTION_NO_MESSAGES_MESSAGE);
	});

	it("says there is no task to compact when no session exists", async () => {
		const { store, agent } = compactionSetup(async () => ({ compacted: true, messages: [] }));

		await agent.compactConversation?.();

		expect(infoRowsOf(store).map((row) => row.text)).toContain(COMPACTION_NO_TASK_MESSAGE);
	});

	it("answers the desktop's unsupported sentence without a runner", async () => {
		const { core, store, agent } = compactionSetup();
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		await agent.compactConversation?.();

		expect(infoRowsOf(store).map((row) => row.text)).toContain(COMPACTION_UNSUPPORTED_MESSAGE);
	});

	it("compacts a stored conversation on screen without touching the live one", async () => {
		const calls: string[] = [];
		const { core, store, agent } = compactionSetup(async (input) => {
			calls.push(input.sessionId);
			return { compacted: true, messages: [], compactionState: { version: 1 } };
		});
		core.canonical.set("stored-9", [{ role: "user", content: "old conversation" }]);
		core.canonical.set("sess-1", [{ role: "user", content: "live conversation" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		// A stored session on screen is compacted directly — the runtime persists its sidecar without a
		// resume, and a running live session must not block it (the desktop resumes in a temp host instead).
		await agent.compactConversation?.("stored-9");

		expect(calls).toEqual(["stored-9"]);
		expect(core.compactionPersisted).toEqual([{ sessionId: "stored-9", state: { version: 1 } }]);
		expect(compactionInfoOf(compactionRowsOf(store)[0])?.status).toBe("completed");
	});

	it("ignores a second tap while one compaction is running", async () => {
		let runs = 0;
		let release: (() => void) | undefined;
		const { core, agent } = compactionSetup(
			() =>
				new Promise((resolve) => {
					runs += 1;
					release = () => resolve({ compacted: true, messages: [], compactionState: { version: 1 } });
				}),
		);
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		const first = agent.compactConversation?.();
		await tick();
		const second = agent.compactConversation?.();
		release?.();
		await Promise.all([first, second]);

		expect(runs).toBe(1);
	});

	it("keeps a compaction's rows out of the conversation that replaced it", async () => {
		// The desktop's fence (`emitCompactionRow` drops rows for a session that is no longer active):
		// the compaction itself still completes — the sidecar is what the compacted conversation
		// resumes from — but its divider must not paint onto the new conversation's transcript.
		let release: (() => void) | undefined;
		const { core, store, agent } = compactionSetup(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ compacted: true, messages: [], compactionState: { version: 1 } });
				}),
		);
		core.canonical.set("sess-1", [{ role: "user", content: "one" }]);
		await agent.startTask({ text: "do the thing" });
		core.emit(endedEvent());
		await agent.flush();

		const compaction = agent.compactConversation?.();
		await tick();
		expect(compactionRowsOf(store)).toHaveLength(1); // the started divider is on screen

		// The user gives up waiting and starts a new task while the compaction runs.
		core.nextSessionId = "sess-2";
		core.canonical.set("sess-2", [{ role: "user", content: "new task" }]);
		await agent.startTask({ text: "a new task" });
		release?.();
		await compaction;

		expect(compactionRowsOf(store)).toHaveLength(0);
		// The sidecar still landed — on the conversation that was compacted, not the new one.
		expect(core.compactionPersisted).toEqual([{ sessionId: "sess-1", state: { version: 1 } }]);
	});
});

describe("reseedForModeSwitch", () => {
	/** An agent whose config carries a mode the test can move under it, the way the live host's does. */
	const setupWithMode = (initial: "plan" | "act" = "act") => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const mode = { value: initial };
		const agent = createClineCoreAgent({
			core,
			store,
			tracker: new TurnTracker(store),
			buildConfig: () => ({ providerId: "anthropic", modelId: "m", mode: mode.value }),
		});
		return { core, store, agent, mode };
	};

	const idleEvent = (sessionId: string): CoreSessionEventLike => ({
		type: "status",
		payload: { sessionId, status: "idle" },
	});

	it("rebuilds the live session for the new mode, seeded with its history", async () => {
		const { core, agent, mode } = setupWithMode("act");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));
		mode.value = "plan";

		await agent.reseedForModeSwitch?.();

		expect(core.stopped).toEqual(["sess-1"]);
		expect(core.startInputs).toHaveLength(2);
		const reseed = core.startInputs[1];
		// The resume start names the same session and re-seeds the canonical history — the
		// conversation continues instead of becoming a second entry in history.
		expect(reseed?.config).toMatchObject({ sessionId: "sess-1", mode: "plan" });
		expect(reseed?.initialMessages).toEqual([{ role: "user", content: "do the thing" }]);
		expect(reseed?.interactive).toBe(true);
		// A reseed carries no prompt: the rebuilt session sits idle, and the next user message is
		// an ordinary follow-up on it.
		expect(core.sent).toHaveLength(0);
		await agent.sendInput("sess-1", "next");
		expect(core.sent[0]).toMatchObject({ sessionId: "sess-1", prompt: "next" });
	});

	it("aborts a running turn before rebuilding it", async () => {
		const { core, agent } = setupWithMode("act");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		// No `idle` was emitted: the turn is still running when the switch lands.
		const settling = setTimeout(() => core.emit(idleEvent("sess-1")), 60);

		await agent.reseedForModeSwitch?.();
		clearTimeout(settling);

		// Cancel first, the way the desktop's `cancelRunningTurnForModeChange` does: the runtime
		// finalizes the aborted turn before the history is read back.
		expect(core.aborted).toEqual(["sess-1"]);
		expect(core.stopped).toEqual(["sess-1"]);
		expect(core.startInputs).toHaveLength(2);
	});

	it("does nothing when no session is live", async () => {
		const { core, agent } = setupWithMode();

		await agent.reseedForModeSwitch?.({ from: "act", to: "plan" });

		expect(core.startInputs).toHaveLength(0);
		expect(core.stopped).toHaveLength(0);
		expect(core.aborted).toHaveLength(0);
	});

	it("carries the recorded switch on the next message to that session as a <mode_notice>", async () => {
		const { core, agent } = setupWithMode("act");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));

		await agent.reseedForModeSwitch?.({ from: "act", to: "plan" });
		await agent.sendInput("sess-1", "what is the plan?");

		// The notice rides on the model-bound prompt, in the desktop's exact wording; the on-screen
		// row stays the plain text the user typed.
		expect(core.sent[0]?.prompt).toBe(
			'<mode_notice>The user switched from act mode to plan mode before sending this message.</mode_notice>\nwhat is the plan?',
		);
		// The notice rides once: a later message is plain.
		await agent.sendInput("sess-1", "again");
		expect(core.sent[1]?.prompt).toBe("again");
	});

	it("cancels a round trip back to the mode the session started in", async () => {
		const { core, agent, mode } = setupWithMode("act");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));

		mode.value = "plan";
		await agent.reseedForModeSwitch?.({ from: "act", to: "plan" });
		mode.value = "act";
		await agent.reseedForModeSwitch?.({ from: "plan", to: "act" });
		await agent.sendInput("sess-1", "go");

		// plan -> act -> plan before anything was sent: the mode the model last saw never effectively
		// changed, so no notice rides — the round trip cancels out, the way the desktop's tracker
		// cancels it.
		expect(core.sent[0]?.prompt).toBe("go");
	});

	it("does not leak the notice onto another session's messages", async () => {
		const { core, agent } = setupWithMode("act");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));
		await agent.reseedForModeSwitch?.({ from: "act", to: "plan" });

		// A notice belongs to the conversation it was recorded on: sending into another session must
		// not carry it, and must not consume it.
		await agent.sendInput("sess-2", "hi");
		expect(core.sent[0]?.prompt).toBe("hi");
		await agent.sendInput("sess-1", "hello");
		expect(core.sent[1]?.prompt).toContain("<mode_notice>");
	});

	it("refuses when the runtime cannot read the transcript, leaving the session live", async () => {
		const core = new FakeCore();
		// The port keeps these optional so a core built without the session-store surface still
		// satisfies it; without either, the history cannot be read back and there is nothing to
		// re-seed the replacement with.
		(core as Partial<FakeCore>).readMessages = undefined;
		const store = new HostStateStore({ platform: "android" });
		const agent = createClineCoreAgent({
			core,
			store,
			tracker: new TurnTracker(store),
			buildConfig: () => ({}),
		});
		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));

		await expect(agent.reseedForModeSwitch?.({ from: "act", to: "plan" })).rejects.toThrow(
			/cannot read a stored transcript/,
		);
		// The refusal leaves the session exactly as it was — still live, not stopped, not rebuilt.
		expect(core.stopped).toHaveLength(0);
		expect(core.startInputs).toHaveLength(1);
		expect(agent.currentSessionId?.()).toBe("sess-1");
	});

	it("reports no hand-off when the switch carries no continuation", async () => {
		const { core, agent } = setupWithMode("act");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));

		expect(await agent.reseedForModeSwitch?.({ from: "act", to: "plan" })).toBe(false);
		expect(core.sent).toHaveLength(0);
	});

	it("hands the rebuilt session the canned continuation when the switch carries no draft", async () => {
		const { core, store, agent } = setupWithMode("plan");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));
		await agent.flush();

		const handedOff = await agent.reseedForModeSwitch?.({ from: "plan", to: "act" }, {});

		expect(handedOff).toBe(true);
		// Desktop's auto-continue: the rebuilt session gets its first turn right away, and the
		// recorded switch rides on it as a <mode_notice> — the model resumes with the approval in
		// hand instead of waiting for a message the user already sent.
		expect(core.sent).toHaveLength(1);
		expect(core.sent[0]?.prompt).toBe(
			'<mode_notice>The user switched from plan mode to act mode before sending this message.</mode_notice>\nThe user approved switching to act mode. Continue with the approved plan now.',
		);
		// The canned prompt is synthetic on screen — no row — exactly as the desktop sends it, so
		// the message editor's ordinals keep matching the history.
		expect((store.get().clineMessages as HostClineMessage[]).filter((row) => row.type === "say" && row.say === "user_feedback")).toHaveLength(0);
	});

	it("sends the toggle's draft as the continuation and puts its row on screen", async () => {
		const { core, store, agent } = setupWithMode("plan");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));
		await agent.flush();

		const handedOff = await agent.reseedForModeSwitch?.({ from: "plan", to: "act" }, { text: "go ahead with it" });

		expect(handedOff).toBe(true);
		expect(core.sent[0]?.prompt).toBe(
			'<mode_notice>The user switched from plan mode to act mode before sending this message.</mode_notice>\ngo ahead with it',
		);
		// A typed continuation is a user message: its bubble goes up, the way any follow-up's does.
		expect(
			(store.get().clineMessages as HostClineMessage[]).some((row) => row.type === "say" && row.say === "user_feedback" && row.text === "go ahead with it"),
		).toBe(true);
	});

	it("echoes an attachment-only continuation, canned text and all", async () => {
		const { core, store, agent } = setupWithMode("plan");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));
		await agent.flush();

		const handedOff = await agent.reseedForModeSwitch?.({ from: "plan", to: "act" }, { images: ["img.png"] });

		expect(handedOff).toBe(true);
		expect(core.sent[0]?.prompt).toContain("The user approved switching to act mode.");
		expect(core.sent[0]?.userImages).toEqual(["img.png"]);
		// The attachments are a bubble: the row goes up even though the text is the canned one.
		expect((store.get().clineMessages as HostClineMessage[]).some((row) => row.type === "say" && row.say === "user_feedback" && row.images?.length === 1)).toBe(
			true,
		);
	});

	it("lands the footer on Retry when the continuation send fails", async () => {
		const { core, store, agent } = setupWithMode("plan");
		core.canonical.set("sess-1", [{ role: "user", content: "do the thing" }]);

		await agent.startTask({ text: "do the thing" });
		core.emit(idleEvent("sess-1"));
		await agent.flush();
		core.send = () => {
			throw new Error("the session is gone");
		};

		await agent.reseedForModeSwitch?.({ from: "plan", to: "act" }, {});
		await agent.flush();

		// The rebuild itself succeeded, so the session is live on the new mode — the hand-off that
		// never happened lands on Retry instead of leaving a phantom turn in flight.
		expect(store.get().turnState).toMatchObject({ phase: "error" });
	});
});
describe("a lost connection to the execution target", () => {
	// The transport reports a give-up when an ssh command could not be delivered even after its retries:
	// the connection is gone, and letting the model keep stepping over a dead target produces a transcript
	// of failures instead of one clear error. The host stops the turn on it, exactly like a Cancel — but
	// the footer lands on Retry, because the conversation continues where it stopped.

	it("stops the turn, leaves a red error row, and lands the footer on Retry", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });

		agent.reportTargetConnectionLost("kex_exchange_identification: read: Connection reset by peer");

		// The live session is aborted, not stopped: Retry continues the same conversation.
		expect(core.aborted).toEqual(["sess-1"]);
		// The red row goes up immediately — the turn is ending, and the user should see why without
		// waiting for the abort's teardown. What the target said rides along: it is what tells the user
		// which side to look at.
		const messages = store.get().clineMessages as Array<{ say: string; text?: string }>;
		expect(messages.some((m) => m.say === "error" && (m.text ?? "").includes("Lost the connection to the workspace"))).toBe(
			true,
		);
		expect(messages.some((m) => m.say === "error" && (m.text ?? "").includes("Connection reset by peer"))).toBe(true);
		// The footer offers Retry — not Start New Task (completed), not the composer (idle), not Resume
		// (resumable).
		expect(store.get().turnState).toMatchObject({ phase: "error" });
	});

	it("keeps the error phase through the aborted turn's teardown events", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });

		agent.reportTargetConnectionLost("Connection reset by peer");
		// The runtime does not go quiet on an abort: it drains the turn and republishes `running`, then
		// closes with `idle` and an `ended` whose reason is "aborted". Following any of those would put
		// Thinking…, Start New Task or Resume back over a turn the host stopped on a dead connection.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		core.emit(endedEvent("aborted"));
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "error" });
		// And the error row is never crowned as the turn's completion.
		const messages = store.get().clineMessages as Array<{ say: string }>;
		expect(messages.some((m) => m.say === "completion_result")).toBe(false);
	});

	it("does not crown the transcript's tail as a completion for a stopped turn", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		// The transcript's last word looks like a final answer — a connection can drop after the far
		// side wrote it — but the turn it belongs to was stopped, so nothing may be promoted.
		core.transcript = [
			{ message: { role: "user", content: "do the thing", id: "u1" } },
			{ message: { role: "assistant", content: "all done", id: "a1" } },
		];
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		agent.reportTargetConnectionLost("Connection reset by peer");
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();

		expect(store.get().turnState).toMatchObject({ phase: "error" });
		const messages = store.get().clineMessages as Array<{ say: string }>;
		expect(messages.some((m) => m.say === "completion_result")).toBe(false);
	});

	it("is inert outside a turn", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "x" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();
		expect(store.get().turnState).toMatchObject({ phase: "idle" });

		// The environment probe, mention search and the like all run commands that can hit a dead
		// target with no turn to stop: nothing happens but the log line.
		agent.reportTargetConnectionLost("Connection reset by peer");
		await agent.flush();

		expect(core.aborted).toEqual([]);
		expect(store.get().turnState).toMatchObject({ phase: "idle" });
		const messages = store.get().clineMessages as Array<{ say: string }>;
		expect(messages.some((m) => m.say === "error")).toBe(false);
	});
	it("continues the same conversation when Retry arrives after the loss", async () => {
		const { core, store, agent } = setup();
		await agent.startTask({ text: "do the thing" });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		agent.reportTargetConnectionLost("Connection reset by peer");
		core.sent.length = 0;

		// The error row's Retry button sends a bare confirmation into the live (aborted, not stopped)
		// session: the resumption prompt continues the conversation where it stopped.
		await agent.sendInput("sess-1", "");

		expect(core.sent).toEqual([{ sessionId: "sess-1", prompt: TASK_RESUMPTION_PROMPT }]);
		// The new turn is not settled onto error by the old loss: once the connection is back and the
		// retried turn stops cleanly, the footer is the composer's again.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "idle" } });
		await agent.flush();
		expect(store.get().turnState).toMatchObject({ phase: "idle" });
	});

	it("stops a start whose warm-up was still running, and leaves the footer on Retry", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		let releaseWarmup!: () => void;
		const warmup = new Promise<void>((resolve) => {
			releaseWarmup = resolve;
		});
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({}),
			beforeStart: () => warmup,
		});

		// A loss reported while the MCP/config snapshot is still running: there is no session to abort,
		// so the start declines to run — and the phase it leaves is the error one, because the red row
		// on screen says why. (A Cancel in the same window lands on `idle`: nothing failed, the user
		// stopped it.)
		const started = agent.startTask({ text: "write an essay" });
		await nap(5);
		agent.reportTargetConnectionLost("Connection reset by peer");
		releaseWarmup();
		const sessionId = await started;

		expect(sessionId).toBe("");
		expect(core.startInputs).toHaveLength(0);
		expect(store.get().turnState).toMatchObject({ phase: "error" });
		const messages = store.get().clineMessages as Array<{ say: string }>;
		expect(messages.some((m) => m.say === "error")).toBe(true);
	});

	it("holds the abort for a start no envelope has revealed yet", async () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const agent = createClineCoreAgent({ core, store, tracker, buildConfig: () => ({}) });
		// `core.start` resolves only when the turn ends, so for the first seconds there is no id to
		// abort — exactly when a command can hit the dead target.
		core.startDelayMs = 40;

		const started = agent.startTask({ text: "write an essay" });
		await nap(5);
		agent.reportTargetConnectionLost("Connection reset by peer");
		// Nothing to abort yet: the intent is held, not dropped.
		expect(core.aborted).toEqual([]);
		expect(store.get().turnState).toMatchObject({ phase: "error" });

		// The first envelope reveals the id, and the held abort fires on it. Following that event's
		// `running` status would have put Thinking… back over a turn the host had already stopped.
		core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
		await nap(5);

		expect(core.aborted).toEqual(["sess-1"]);
		expect(store.get().turnState).toMatchObject({ phase: "error" });
		await started;
	});
});

describe("cline provider wind-down gate", () => {
	const REMOVED_MESSAGE =
		"Cline credits and ClinePass ended on January 15, 2027. Choose another provider to continue. Your tasks and settings are not affected.";

	function gatedSetup(gate?: ClineProviderGatePort) {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({ providerId: "cline", modelId: "cline-large" }),
			logger: { warn: () => {} },
			...(gate ? { clineProviderGate: gate } : {}),
		});
		return { core, store, tracker, agent };
	}

	const rowsOf = (store: HostStateStore, say: string): Array<Record<string, unknown>> =>
		(store.get().clineMessages as Array<Record<string, unknown>>).filter((row) => row.say === say);

	it("refuses a blocked start with the guidance row on screen and never reaches the runtime", async () => {
		const { core, store, agent } = gatedSetup(() => ({ blocked: true, message: REMOVED_MESSAGE }));
		await expect(agent.startTask({ text: "do the thing" })).rejects.toThrow(ClineProviderBlockedError);
		expect(core.startInputs).toEqual([]);
		// The extension's blocked start keeps the prompt as the task row with the refusal underneath.
		expect(rowsOf(store, "task")).toHaveLength(1);
		const errors = rowsOf(store, "error");
		expect(errors).toHaveLength(1);
		expect(errors[0]?.text).toBe(REMOVED_MESSAGE);
	});

	it("starts normally when the gate allows, and runs ungated when no gate is attached", async () => {
		const allowed = gatedSetup(() => ({ blocked: false }));
		expect(await allowed.agent.startTask({ text: "do the thing" })).toBeTruthy();
		expect(allowed.core.startInputs).toHaveLength(1);

		const ungated = gatedSetup(undefined);
		expect(await ungated.agent.startTask({ text: "do the thing" })).toBeTruthy();
		expect(ungated.core.startInputs).toHaveLength(1);
	});

	it("refuses a blocked resume before anything is retired or started", async () => {
		const { core, store, agent } = gatedSetup(() => ({ blocked: true, message: REMOVED_MESSAGE }));
		if (!agent.continueStoredSession) {
			throw new Error("the adapter must offer continueStoredSession");
		}
		await expect(agent.continueStoredSession("old", "and again?")).rejects.toThrow(ClineProviderBlockedError);
		expect(core.startInputs).toEqual([]);
		expect(core.stopped).toEqual([]);
		expect(rowsOf(store, "error")).toHaveLength(1);
	});

	it("refuses a blocked edit and leaves the conversation's rows alone", async () => {
		const { core, store, agent } = gatedSetup(() => ({ blocked: true, message: REMOVED_MESSAGE }));
		if (!agent.editAndRegenerate) {
			throw new Error("the adapter must offer editAndRegenerate");
		}
		core.canonical.set("old", [{ message: { role: "user", content: "do the thing", id: "u1" } }]);
		await expect(agent.editAndRegenerate({ sessionId: "old", userOrdinal: 1, text: "edited" })).rejects.toThrow(
			ClineProviderBlockedError,
		);
		expect(core.startInputs).toEqual([]);
		expect(rowsOf(store, "error")).toHaveLength(1);
	});

	it("answers checkProviderGate with the config's provider id, and undefined without a gate", () => {
		const seen: Array<string | undefined> = [];
		const { agent } = gatedSetup((providerId) => {
			seen.push(providerId);
			return { blocked: false };
		});
		expect(agent.checkProviderGate?.()).toEqual({ blocked: false });
		expect(seen).toEqual(["cline"]);

		const ungated = setup();
		expect(ungated.agent.checkProviderGate?.()).toBeUndefined();
	});
});
