import { describe, expect, it } from "bun:test";
import { createClineCoreAgent, type ClineCoreLike } from "../src/agent/cline-core-adapter";
import type { AgentEvent } from "../src/agent/agent-client";
import type { DisplayMessageLike } from "../src/agent/display-mapping";
import { HostStateStore } from "../src/rpc/host-state";
import { TurnTracker } from "../src/agent/turn-tracker";

class FakeCore implements ClineCoreLike {
	startInputs: Record<string, unknown>[] = [];
	sent: Array<{ sessionId: string; prompt: string }> = [];
	aborted: string[] = [];
	stopped: string[] = [];
	displayReads = 0;
	transcript: DisplayMessageLike[] = [{ message: { role: "user", content: "do the thing", id: "u1" } }];
	private listener: ((event: AgentEvent) => void) | null = null;
	unsubscribed = 0;

	async start(input: Record<string, unknown>): Promise<{ sessionId: string }> {
		this.startInputs.push(input);
		return { sessionId: "sess-1" };
	}
	send(input: { sessionId: string; prompt: string }): unknown {
		this.sent.push(input);
		return undefined;
	}
	abort(sessionId: string): unknown {
		this.aborted.push(sessionId);
		return undefined;
	}
	stop(sessionId: string): unknown {
		this.stopped.push(sessionId);
		return undefined;
	}
	subscribe(listener: (event: AgentEvent) => void): () => void {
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

	emit(event: AgentEvent): void {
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
		});
		const messages = store.get().clineMessages as Array<{ say: string; text: string }>;
		expect(messages[0]).toMatchObject({ say: "task", text: "do the thing" });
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

	it("warns once that tool blocks are not rendered", async () => {
		const { core, agent, warnings } = setup();
		core.transcript = [{ message: { role: "assistant", content: [{ type: "tool_use", name: "bash" }] } }];

		await agent.startTask({ text: "x" });
		await agent.flush();

		expect(warnings.filter((w) => w.includes("tool block"))).toHaveLength(1);
	});
});
