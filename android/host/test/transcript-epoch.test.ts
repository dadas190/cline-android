/**
 * The transcript fence (`epoch`) and what happens when it is missing.
 *
 * The webview's replica (`messageReducer.applyStateSnapshot`) merges same-epoch transcripts and never
 * truncates them — deliberately, so a snapshot that is missing a message cannot erase one the stream
 * already delivered. Two consequences this pins:
 *
 *  - Clearing or replacing a conversation needs a **new epoch**. With the fence pinned at 1 (as it was
 *    while the adapter stamped rows itself), `clineMessages: []` was invisible on screen: Back from a
 *    task and the navbar "+" both cleared host state and left the transcript exactly as it was.
 *  - A row published without an epoch reads as epoch 0 and is dropped as stale, so partial rows and
 *    approval prompts must be stamped too. Doing that in the store keeps a producer from forgetting.
 */

import { describe, expect, it } from "bun:test";
import type { AgentClient, AgentEvent, StartTaskInput } from "../src/agent/agent-client";
import { registerBootServices } from "../src/rpc/boot-services";
import { HostStateStore } from "../src/rpc/host-state";
import { RpcRouter } from "../src/rpc/router";
import type { HostOutbound } from "../src/protocol";

class FakeAgent implements AgentClient {
	started: StartTaskInput[] = [];
	failNextStart: Error | null = null;
	/** Stands in for the adapter publishing rows while `startTask` is still in flight. */
	duringStart: (() => void) | null = null;

	async startTask(input: StartTaskInput): Promise<string> {
		if (this.failNextStart) {
			const error = this.failNextStart;
			this.failNextStart = null;
			throw error;
		}
		this.started.push(input);
		this.duringStart?.();
		return `sess-${this.started.length}`;
	}
	async sendInput(): Promise<void> {}
	async abortTask(): Promise<void> {}
	async stopTask(): Promise<void> {}
	subscribe(_listener: (event: AgentEvent) => void): () => void {
		return () => {};
	}
}

function setup() {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} });
	const agent = new FakeAgent();
	bridge.attachAgent(agent);
	const call = (method: string, message: unknown = {}) =>
		router.handle({
			type: "grpc_request",
			grpc_request: { service: "TaskService", method, message, request_id: `r-${method}`, is_streaming: false },
		});
	return { bridge, agent, call };
}

const rows = (store: HostStateStore) => store.get().clineMessages as Array<{ ts?: number; epoch?: number }>;

describe("HostStateStore transcript fence", () => {
	it("stamps rows that arrive without a fence, so the webview does not drop them as stale", () => {
		const store = new HostStateStore({ platform: "android" });

		store.patch({ clineMessages: [{ ts: 1 }, { ts: 2, epoch: 4 }] });

		// An explicitly stamped row keeps its own fence; only the unstamped ones get today's.
		expect(rows(store)).toEqual([{ ts: 1, epoch: 1 }, { ts: 2, epoch: 4 }]);
	});

	it("beginTranscript raises the fence and publishes the replacement", () => {
		const store = new HostStateStore({ platform: "android" });
		store.patch({ clineMessages: [{ ts: 1 }] });
		expect(store.getTranscriptEpoch()).toBe(1);

		store.beginTranscript({ clineMessages: [] });

		expect(store.getTranscriptEpoch()).toBe(2);
		expect(store.get().epoch).toBe(2);
		expect(store.get().clineMessages).toEqual([]);
		// Rows published afterwards belong to the new conversation without being told.
		store.patch({ clineMessages: [{ ts: 9 }] });
		expect(rows(store)).toEqual([{ ts: 9, epoch: 2 }]);
	});
});

describe("TaskService and the fence", () => {
	it("clearTask raises the fence, which is the only thing that clears the screen", async () => {
		const { bridge, call } = setup();
		await call("newTask", { text: "hi" });
		bridge.store.patch({ clineMessages: [{ ts: 1 }] });
		const beforeClear = bridge.store.get().epoch as number;

		await call("clearTask");

		const afterClear = bridge.store.get();
		expect(afterClear.clineMessages).toEqual([]);
		expect(afterClear.epoch as number).toBeGreaterThan(beforeClear);
	});

	it("newTask raises the fence before the session starts, so its own rows survive", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		bridge.store.patch({ clineMessages: [{ ts: 1 }] });
		const firstEpoch = bridge.store.get().epoch as number;

		// The adapter publishes throughout `startTask`, and `core.start` resolves only when the turn
		// ends. Bumping the fence afterwards would have wiped exactly these rows — a finished reply
		// going blank — while bumping it before keeps the previous conversation from merging in.
		agent.duringStart = () => bridge.store.patch({ clineMessages: [{ ts: 40 }, { ts: 41 }] });
		await call("newTask", { text: "second" });

		const after = bridge.store.get();
		expect(after.epoch as number).toBeGreaterThan(firstEpoch);
		expect(rows(bridge.store).map((row) => row.ts)).toEqual([40, 41]);
		expect(rows(bridge.store).every((row) => row.epoch === (after.epoch as number))).toBe(true);
	});

	it("starts a failed turn from an empty slate rather than the previous conversation", async () => {
		const { agent, bridge, call } = setup();
		await call("newTask", { text: "hi" });
		bridge.store.patch({ clineMessages: [{ ts: 1 }] });

		agent.failNextStart = new Error("provider unavailable");
		await call("newTask", { text: "again" });

		// Deliberate: the fence is already raised, so a straggler row from the old conversation cannot
		// reappear on top of the error the user is being shown.
		expect(bridge.store.get().clineMessages).toEqual([]);
	});
});
