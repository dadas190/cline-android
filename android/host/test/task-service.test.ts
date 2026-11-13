import { describe, expect, it } from "bun:test";
import type { AgentClient, AgentEvent, StartTaskInput } from "../src/agent/agent-client";
import { registerBootServices } from "../src/rpc/boot-services";
import { RpcRouter } from "../src/rpc/router";
import type { HostOutbound } from "../src/protocol";

class FakeAgent implements AgentClient {
	started: StartTaskInput[] = [];
	sent: Array<[string, string]> = [];
	aborted: string[] = [];
	stopped: string[] = [];
	failNextStart: Error | null = null;

	async startTask(input: StartTaskInput): Promise<string> {
		if (this.failNextStart) {
			const error = this.failNextStart;
			this.failNextStart = null;
			throw error;
		}
		this.started.push(input);
		return `sess-${this.started.length}`;
	}
	async sendInput(sessionId: string, text: string): Promise<void> {
		this.sent.push([sessionId, text]);
	}
	async abortTask(sessionId: string): Promise<void> {
		this.aborted.push(sessionId);
	}
	async stopTask(sessionId: string): Promise<void> {
		this.stopped.push(sessionId);
	}
	subscribe(_listener: (event: AgentEvent) => void): () => void {
		return () => {};
	}
}

function setup(withAgent = true) {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} });
	const agent = new FakeAgent();
	if (withAgent) {
		bridge.attachAgent(agent);
	}
	const call = (method: string, message: unknown = {}, requestId = `r-${method}`) =>
		router.handle({
			type: "grpc_request",
			grpc_request: { service: "TaskService", method, message, request_id: requestId, is_streaming: false },
		});
	return { router, frames, bridge, agent, call };
}

const frameFor = (frames: HostOutbound[], requestId: string) =>
	frames.find((frame) => frame.grpc_response.request_id === requestId)?.grpc_response;

describe("TaskService.newTask", () => {
	it("fails loudly instead of pretending when no agent is attached", async () => {
		const { frames, call } = setup(false);

		await call("newTask", { text: "hi" });

		expect(frameFor(frames, "r-newTask")?.error).toInclude("No agent client attached");
	});

	it("starts a session and puts the turn into streaming", async () => {
		const { frames, bridge, agent, call } = setup();

		await call("newTask", { text: "add a login form", images: ["data:image/png;base64,x"] });

		expect(frameFor(frames, "r-newTask")?.message).toEqual({ value: "sess-1" });
		expect(agent.started[0]?.text).toBe("add a login form");
		expect(bridge.store.get().turnState).toEqual({ phase: "streaming", seq: 1 });
	});

	it("marks the turn failed when the agent cannot start", async () => {
		const { bridge, agent, call } = setup();
		agent.failNextStart = new Error("provider unavailable");

		await call("newTask", { text: "hi" });

		expect(bridge.store.get().turnState).toMatchObject({ phase: "error" });
	});

	it("refuses cloud execution rather than silently running locally", async () => {
		const { frames, agent, call } = setup();

		await call("newTask", { text: "hi", executionTarget: "cloud" });

		expect(frameFor(frames, "r-newTask")?.error).toInclude("Cloud execution is not available");
		expect(agent.started).toHaveLength(0);
	});

	it("rejects an empty prompt without touching the agent", async () => {
		const { frames, agent, call } = setup();

		await call("newTask", { text: "   " });

		expect(frameFor(frames, "r-newTask")?.error).toInclude("non-empty text");
		expect(agent.started).toHaveLength(0);
	});
});

describe("TaskService lifecycle", () => {
	it("cancel aborts the session and offers Resume", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });

		await call("cancelTask");

		expect(agent.aborted).toEqual(["sess-1"]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "resumable" });
	});

	it("clears the transcript and goes idle", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });
		bridge.store.patch({ clineMessages: [{ ts: 1 }] });

		await call("clearTask");

		expect(agent.stopped).toEqual(["sess-1"]);
		expect(bridge.store.get().clineMessages).toEqual([]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "idle" });
	});

	it("routes an approval response back into the running session", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });

		await call("askResponse", { responseType: "yesButtonClicked", text: "" });

		expect(agent.sent).toEqual([["sess-1", ""]]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "streaming" });
	});

	it("rejects an ask response when there is no session", async () => {
		const { frames, call } = setup();

		await call("askResponse", { responseType: "yesButtonClicked" });

		expect(frameFor(frames, "r-askResponse")?.error).toInclude("no active session");
	});

	it("keeps turn seq strictly increasing so the webview never drops a phase", async () => {
		const { bridge, call } = setup();

		await call("newTask", { text: "hi" });
		const afterStart = bridge.store.get().turnState as { seq: number };
		await call("cancelTask");
		const afterCancel = bridge.store.get().turnState as { seq: number };
		await call("clearTask");
		const afterClear = bridge.store.get().turnState as { seq: number };

		expect(afterStart.seq).toBeLessThan(afterCancel.seq);
		expect(afterCancel.seq).toBeLessThan(afterClear.seq);
	});
});
