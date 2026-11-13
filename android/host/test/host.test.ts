import { describe, expect, it } from "bun:test";
import type { AgentClient, AgentEvent, StartTaskInput } from "../src/agent/agent-client";
import { createAndroidHost, type HostTransport } from "../src/host";
import type { HostOutbound } from "../src/protocol";

class FakeTransport implements HostTransport {
	frames: HostOutbound[] = [];
	private handler: ((raw: unknown) => void) | null = null;
	listenersReleased = 0;

	postFrame(frame: HostOutbound): void {
		this.frames.push(frame);
	}
	onMessage(handler: (raw: unknown) => void): () => void {
		this.handler = handler;
		return () => {
			this.listenersReleased += 1;
			this.handler = null;
		};
	}
	receive(raw: unknown): void {
		this.handler?.(raw);
	}
}

const request = (service: string, method: string, message: unknown = {}, requestId = "r1", streaming = false) =>
	JSON.stringify({ type: "grpc_request", grpc_request: { service, method, message, request_id: requestId, is_streaming: streaming } });

class FakeAgent implements AgentClient {
	inputs: StartTaskInput[] = [];
	async startTask(input: StartTaskInput): Promise<string> {
		this.inputs.push(input);
		return "sess-9";
	}
	async sendInput(): Promise<void> {}
	async abortTask(): Promise<void> {}
	async stopTask(): Promise<void> {}
	subscribe(_listener: (event: AgentEvent) => void): () => void {
		return () => {};
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createAndroidHost", () => {
	it("answers a webview request over the transport", async () => {
		const transport = new FakeTransport();
		createAndroidHost({ transport, seed: { platform: "android" }, logger: { warn: () => {} } });

		transport.receive(request("StateService", "getLatestState"));
		await tick();

		expect(transport.frames).toHaveLength(1);
		const message = transport.frames[0]?.grpc_response.message as { stateJson: string };
		expect(JSON.parse(message.stateJson).platform).toBe("android");
	});

	it("streams state and stops streaming on cancel", async () => {
		const transport = new FakeTransport();
		const host = createAndroidHost({ transport, logger: { warn: () => {} } });

		transport.receive(request("StateService", "subscribeToState", {}, "sub", true));
		await tick();
		host.bridge.store.patch({ mode: "plan" });
		await tick();

		const streamed = transport.frames.filter((frame) => frame.grpc_response.request_id === "sub");
		expect(streamed).toHaveLength(2);

		transport.receive(JSON.stringify({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: "sub" } }));
		host.bridge.store.patch({ mode: "act" });
		await tick();

		expect(transport.frames.filter((frame) => frame.grpc_response.request_id === "sub")).toHaveLength(2);
	});

	it("routes a new task to the attached agent", async () => {
		const transport = new FakeTransport();
		const agent = new FakeAgent();
		createAndroidHost({ transport, agent, logger: { warn: () => {} } });

		transport.receive(request("TaskService", "newTask", { text: "refactor this" }, "nt"));
		await tick();

		expect(agent.inputs[0]?.text).toBe("refactor this");
		expect(transport.frames.find((f) => f.grpc_response.request_id === "nt")?.grpc_response.message).toEqual({
			value: "sess-9",
		});
	});

	it("ignores messages that are not RPC requests instead of crashing", async () => {
		const transport = new FakeTransport();
		const warnings: string[] = [];
		createAndroidHost({ transport, logger: { warn: (m) => warnings.push(m) } });

		transport.receive("not json at all");
		transport.receive({ type: "something_else" });
		await tick();

		expect(transport.frames).toHaveLength(0);
		expect(warnings.filter((w) => w.includes("Ignoring"))).toHaveLength(2);
	});

	it("releases the transport and open streams on dispose", async () => {
		const transport = new FakeTransport();
		const host = createAndroidHost({ transport, logger: { warn: () => {} } });
		transport.receive(request("StateService", "subscribeToState", {}, "sub", true));
		await tick();

		await host.dispose();
		host.bridge.store.patch({ mode: "plan" });
		await tick();

		expect(transport.listenersReleased).toBe(1);
		expect(transport.frames.filter((f) => f.grpc_response.request_id === "sub")).toHaveLength(1);
	});
});
