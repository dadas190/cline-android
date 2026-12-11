/**
 * Tests for the Kotlin-facing entry point — the only place where the boundary is JSON strings
 * instead of typed frames, and where the agent either gets attached or deliberately does not.
 */

import { describe, expect, test } from "bun:test";
import { startHost, type NativeBridge } from "../src/javet-entry";
import type { HostOutbound } from "../src/protocol";
import type { ClineCoreLike } from "../src/agent/cline-core-adapter";
import type { CoreCreateOptions } from "../src/agent/core-factory";
import type { TargetDescriptor } from "../src/exec/target-transport";

function makeBridge() {
	const sent: string[] = [];
	const logs: string[] = [];
	const native: NativeBridge = {
		postToWebView: (json) => {
			sent.push(json);
		},
		log: (_level, message) => {
			logs.push(message);
		},
	};
	return {
		native,
		logs,
		/** Frames actually delivered to the WebView, parsed back out of the serialized form. */
		frames: (): HostOutbound[] => sent.map((json) => JSON.parse(json) as HostOutbound),
	};
}

function grpcRequest(service: string, method: string, message: Record<string, unknown> = {}, requestId = "req-1"): string {
	return JSON.stringify({
		type: "grpc_request",
		grpc_request: { service, method, message, request_id: requestId, is_streaming: false },
	});
}

const shell = { runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
const target: TargetDescriptor = { kind: "proot", prootDistro: "alpine", workspaceRoot: "/root/work" };

/** The six port methods the adapter actually calls, recording what each turn was handed. */
function fakeCore(starts: Array<Record<string, unknown>>): ClineCoreLike {
	return {
		async start(input) {
			starts.push(input as unknown as Record<string, unknown>);
			return { sessionId: "session-1" };
		},
		async send() {},
		async abort() {},
		async stop() {},
		async readDisplayMessages() {
			return [];
		},
		subscribe() {
			return () => {};
		},
	};
}

/** The webview sends `{ service: "StateService", method: "getLatestState" }`-shaped frames. */
async function waitFor(check: () => boolean, attempts = 50): Promise<void> {
	for (let i = 0; i < attempts && !check(); i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	expect(check()).toBe(true);
}

describe("startHost", () => {
	test("answers a state request over the serialized boundary", async () => {
		const { native, frames } = makeBridge();
		const host = await startHost({ bridge: native, seed: { version: "1.2.3", platform: "android" } });

		host.receive(grpcRequest("StateService", "getLatestState"));
		await waitFor(() => frames().some((frame) => frame.grpc_response?.request_id === "req-1"));

		const reply = frames().find((frame) => frame.grpc_response?.request_id === "req-1");
		expect(reply?.grpc_response?.error).toBeUndefined();
		const state = JSON.parse((reply?.grpc_response?.message as { stateJson: string }).stateJson);
		expect(state.version).toBe("1.2.3");
		expect(state.mode).toBe("act");

		await host.dispose();
	});

	test("attaches the agent only when a shell, a target and a core factory are all present", async () => {
		const starts: Array<Record<string, unknown>> = [];
		const full = await startHost({
			bridge: makeBridge().native,
			shell,
			target,
			newCore: async () => fakeCore(starts),
		});
		expect(full.agentAttached()).toBe(true);

		const noTarget = makeBridge();
		const partial = await startHost({ bridge: noTarget.native, shell, newCore: async () => fakeCore(starts) });
		expect(partial.agentAttached()).toBe(false);
		expect(noTarget.logs.some((line) => line.includes("without an execution target"))).toBe(true);

		await full.dispose();
		await partial.dispose();
	});

	test("executors built from the injected shell reach the core, and a tool call reaches the shell", async () => {
		const { native } = makeBridge();
		const starts: Array<Record<string, unknown>> = [];
		const created: CoreCreateOptions[] = [];
		let runCommandCalls = 0;
		const host = await startHost({
			bridge: native,
			shell: {
				runCommand: async () => {
					runCommandCalls++;
					return { stdout: "file.txt\n", stderr: "", exitCode: 0 };
				},
			},
			target,
			newCore: async (options) => {
				created.push(options);
				return fakeCore(starts);
			},
			buildConfig: () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }),
		});

		// Executors are a creation-time dependency (the SDK binds them once per core), not per turn.
		expect(created.length).toBe(1);
		const toolExecutors = created[0]!.capabilities.toolExecutors as Record<string, any>;
		expect(typeof toolExecutors.bash).toBe("function");
		const output = await toolExecutors.bash("ls");
		expect(String(output)).toContain("file.txt");
		expect(runCommandCalls).toBeGreaterThan(0);

		host.receive(grpcRequest("TaskService", "newTask", { text: "list the files" }, "req-task"));
		await waitFor(() => starts.length > 0);

		const input = starts[0] as Record<string, any>;
		expect(input.prompt).toBe("list the files");
		expect(input.config.modelId).toBe("claude-sonnet-4-5");

		await host.dispose();
	});

	test("carries the settings panel's auto-condense into the session config", async () => {
		const { native } = makeBridge();
		const starts: Array<Record<string, unknown>> = [];
		// No `buildConfig` here on purpose: what is under test is the config the boot layer composes from a
		// provider selection and the settings bag, which is what a real device runs.
		const host = await startHost({
			bridge: native,
			shell,
			target,
			provider: { selection: () => ({ providerId: "openai-compatible", modelId: "model-a" }) },
			newCore: async () => fakeCore(starts),
		});

		host.receive(grpcRequest("TaskService", "newTask", { text: "hi" }, "req-compaction"));
		await waitFor(() => starts.length > 0);

		// Auto-condense ships on, so a device that never opened the settings panel still gets its context
		// protected. Without this the SDK builds no compaction pipeline at all, and a conversation that grows
		// past the model's window is rejected by the provider with "there is no conversation history to
		// compact" — which is untrue, the history was there and nothing was ever asked to compact it.
		// The strategy is agentic by default because the SDK and the desktop both default to it: basic is
		// the lossy deterministic fold, and shipping it as the default is what made long conversations
		// forget their own work and repeat it.
		expect((starts[0] as Record<string, any>).config.compaction).toEqual({ enabled: true, strategy: "agentic" });

		await host.dispose();
	});

	test("keeps the explicitly chosen basic strategy", async () => {
		const { native } = makeBridge();
		const starts: Array<Record<string, unknown>> = [];
		const host = await startHost({
			bridge: native,
			shell,
			target,
			seed: { settings: { compactionStrategy: "basic" } },
			provider: { selection: () => ({ providerId: "openai-compatible", modelId: "model-a" }) },
			newCore: async () => fakeCore(starts),
		});

		host.receive(grpcRequest("TaskService", "newTask", { text: "hi" }, "req-condense-basic"));
		await waitFor(() => starts.length > 0);

		// Basic stays one deliberate choice away: only the exact value maps to it, so a missing or
		// unknown setting falls through to the agentic default instead of silently downgrading.
		expect((starts[0] as Record<string, any>).config.compaction).toEqual({ enabled: true, strategy: "basic" });

		await host.dispose();
	});

	test("honours auto-condense switched off in the settings panel", async () => {
		const { native } = makeBridge();
		const starts: Array<Record<string, unknown>> = [];
		const host = await startHost({
			bridge: native,
			shell,
			target,
			seed: { settings: { useAutoCondense: false, compactionStrategy: "agentic" } },
			provider: { selection: () => ({ providerId: "openai-compatible", modelId: "model-a" }) },
			newCore: async () => fakeCore(starts),
		});

		host.receive(grpcRequest("TaskService", "newTask", { text: "hi" }, "req-condense-off"));
		await waitFor(() => starts.length > 0);

		// The user turned it off, so the session gets no compaction opinion rather than a refused one.
		expect((starts[0] as Record<string, any>).config).not.toHaveProperty("compaction");

		await host.dispose();
	});

	test("frames after dispose are ignored rather than throwing into the JVM", async () => {
		const { native, frames } = makeBridge();
		const host = await startHost({ bridge: native });

		await host.dispose();
		host.receive(grpcRequest("state", "getExtensionState", {}, "req-after"));

		expect(frames().some((frame) => frame.grpc_response?.request_id === "req-after")).toBe(false);
	});
});
