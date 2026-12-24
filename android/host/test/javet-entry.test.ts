/**
 * Tests for the Kotlin-facing entry point — the only place where the boundary is JSON strings
 * instead of typed frames, and where the agent either gets attached or deliberately does not.
 */

import { describe, expect, test } from "bun:test";
import { startHost, type NativeBridge } from "../src/javet-entry";
import { FRAME_ERROR_PREFIX, FRAME_META_PREFIX } from "../src/exec/shell";
import type { HostOutbound } from "../src/protocol";
import type { CoreSessionEventLike, ClineCoreLike } from "../src/agent/cline-core-adapter";
import type { CoreCreateOptions } from "../src/agent/core-factory";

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
const target = { workspaceRoot: "/data/data/com.termux/files/home/work" };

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

	test("a hard resync raises the fence and re-ships the whole transcript to the page", async () => {
		const { native, frames } = makeBridge();
		const host = await startHost({ bridge: native, seed: { version: "1.2.3", platform: "android" } });
		host.receive(
			JSON.stringify({
				type: "grpc_request",
				grpc_request: {
					service: "StateService",
					method: "subscribeToState",
					message: {},
					request_id: "sub-1",
					is_streaming: true,
				},
			}),
		);
		await waitFor(() => frames().length > 0);
		// The registration emit carries no epoch yet — the store stamps its fence into the state on
		// the first patch — so the baseline is 0; any stamped epoch after the resync is above it.
		const epochBefore = Number(
			JSON.parse((frames()[0]?.grpc_response?.message as { stateJson: string }).stateJson).epoch ?? 0,
		);

		// No agent is attached, so the reseed this settles finds no open session and returns false;
		// the repair still raises the fence, and the page receives a wholesale replacement — the
		// convergence of reopening a task, without the reload. The row count is unchanged here, so
		// the epoch on the new frame is the whole assertion.
		await host.hardResyncState();

		await waitFor(() => frames().length > 1);
		const last = JSON.parse((frames()[frames().length - 1]?.grpc_response?.message as { stateJson: string }).stateJson);
		expect(Number(last.epoch)).toBeGreaterThan(epochBefore);

		await host.dispose();
	});

	test("exposes the store's row count and the last reseed verdict for the resume check", async () => {
		const { native } = makeBridge();
		const host = await startHost({ bridge: native, seed: { version: "1.2.3", platform: "android" } });

		// The caught-up check (MainActivity.verifyPageCaughtUp) compares the page's replica against
		// the store's live row count rather than the count of the last snapshot the page applied — a
		// repair frame that never reached the page leaves those two equal and the check blind. With no
		// conversation yet the store holds zero rows, and the verdict starts at "skipped": no agent,
		// nothing to reseed from.
		expect(host.storeRowCount()).toBe(0);
		expect(host.lastReseedVerdict()).toBe("skipped");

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

	test("carries the composer's Plan/Act choice into the session config", async () => {
		const { native, frames } = makeBridge();
		const starts: Array<Record<string, unknown>> = [];
		const host = await startHost({
			bridge: native,
			shell,
			target,
			provider: { selection: () => ({ providerId: "openai-compatible", modelId: "model-a" }) },
			newCore: async () => fakeCore(starts),
		});

		// The mode toggle as the page sends it: `0` — proto3's default, and what an omitted key reads
		// as too — is Plan. Wait for its reply (dispatch is concurrent) so the store holds Plan
		// before the task starts.
		host.receive(grpcRequest("StateService", "togglePlanActModeProto", { mode: 0 }, "req-toggle"));
		await waitFor(() => frames().some((frame) => frame.grpc_response?.request_id === "req-toggle"));

		host.receive(grpcRequest("TaskService", "newTask", { text: "hi" }, "req-mode"));
		await waitFor(() => starts.length > 0);

		// The session config — and with it the system prompt, the runtime's tool preset and the
		// `<user_input mode="plan">` stamps — carries the mode the user actually selected. The turn
		// config used to read a boot-time value nobody passed, so every session ran act and Plan
		// mode never reached the agent at all.
		expect((starts[0] as Record<string, any>).config.mode).toBe("plan");

		await host.dispose();
	});

	test("a mode switch rebuilds the live session so the next message runs the new mode", async () => {
		const { native, frames } = makeBridge();
		const starts: Array<Record<string, unknown>> = [];
		const sent: Array<{ sessionId: string; prompt: string }> = [];
		const listeners: Array<(event: CoreSessionEventLike) => void> = [];
		const host = await startHost({
			bridge: native,
			shell,
			target,
			provider: { selection: () => ({ providerId: "openai-compatible", modelId: "model-a" }) },
			newCore: async () => ({
				async start(input: unknown) {
					starts.push(input as Record<string, unknown>);
					// The runtime closes the turn it was never asked to extend: the session idles.
					// A macrotask, so it lands after the adapter has adopted the id the start returned.
					setTimeout(() => {
						for (const listener of listeners) {
							listener({ type: "status", payload: { sessionId: "session-1", status: "idle" } });
						}
					}, 0);
					return { sessionId: "session-1" };
				},
				async send(input: unknown) {
					sent.push(input as { sessionId: string; prompt: string });
				},
				async abort() {},
				async stop() {},
				async readDisplayMessages() {
					return [];
				},
				async readMessages() {
					return [{ role: "user", content: "hi" }];
				},
				subscribe(listener: (event: CoreSessionEventLike) => void) {
					listeners.push(listener);
					return () => {
						const index = listeners.indexOf(listener);
						if (index >= 0) {
							listeners.splice(index, 1);
						}
					};
				},
			}),
		});

		host.receive(grpcRequest("TaskService", "newTask", { text: "hi" }, "req-start"));
		await waitFor(() => starts.length > 0);
		await waitFor(() => frames().some((frame) => frame.grpc_response?.request_id === "req-start"));

		// Switch to Plan while the session is live.
		host.receive(grpcRequest("StateService", "togglePlanActModeProto", { mode: 0 }, "req-toggle"));
		await waitFor(() => frames().some((frame) => frame.grpc_response?.request_id === "req-toggle"));

		expect(starts).toHaveLength(2);
		expect((starts[0] as Record<string, any>).config.mode).toBe("act");
		// The rebuild is a resume start: same session id, the conversation's canonical history handed
		// back as `initialMessages`, and the config built with the mode the switch just set — so the
		// next user message lands on a session that actually runs Plan.
		const reseed = starts[1] as Record<string, any>;
		expect(reseed.config).toMatchObject({ sessionId: "session-1", mode: "plan" });
		expect(reseed.initialMessages).toEqual([{ role: "user", content: "hi" }]);
		// The rebuild sends nothing: the conversation continues, and the next user message is an
		// ordinary follow-up on the rebuilt session.
		expect(sent).toHaveLength(0);
	});

	test("frames after dispose are ignored rather than throwing into the JVM", async () => {
		const { native, frames } = makeBridge();
		const host = await startHost({ bridge: native });

		await host.dispose();
		host.receive(grpcRequest("state", "getExtensionState", {}, "req-after"));

		expect(frames().some((frame) => frame.grpc_response?.request_id === "req-after")).toBe(false);
	});
});

/**
 * The streamed attachment doors: a tap on a filename or a thumbnail reaches the Kotlin bridge through one session
 * API, and which transport carries the bytes depends on where the workspace lives. These pin that choice — a sink
 * slot and one curl for Termux and its distros, the streaming sftp fetch for a remote machine, chunked pushes for an
 * image — against the same fake shell and target the rest of this file uses.
 */
describe("tapped attachments stream by workspace kind", () => {
	/** The sessions the Kotlin side would answer, recording every call the wiring makes. */
	const makeStreams = (dest = "/data/data/ai.cline.host/files/cline-attachments/tapped.bin") => {
		const calls: string[] = [];
		const streams: NonNullable<NativeBridge["attachmentStreams"]> = {
			begin: (_sessionId, fileName, mime, _totalBytes) => {
				calls.push(`begin:${fileName}:${mime}`);
				return JSON.stringify({ dest });
			},
			sink: (destPath) => {
				calls.push(`sink:${destPath}`);
				return JSON.stringify({ slot: "tok", url: "http://127.0.0.1:9/tok", sizeBytes: 0 });
			},
			push: (_sessionId, base64) => {
				calls.push(`push:${base64}`);
				return "";
			},
			end: () => {
				calls.push("end");
				return "";
			},
			abort: () => {
				calls.push("abort");
				return "";
			},
		};
		return { calls, streams };
	};

	/** A Termux channel that answers every command with the frame the fetch script's curl would have printed. */
	const fetchShell = (commands: string[], stdout = `${FRAME_META_PREFIX}sent=4\n`) => ({
		runCommand: async (request: { command: string }) => {
			commands.push(request.command);
			return { stdout, stderr: "", exitCode: 0 };
		},
	});

	/**
	 * The commands the tap itself issued. Every workspace boots with one read-only environment probe
	 * (`exec/environment-probe.ts` asks the target for `uname -a` and its os-release name), which is not
	 * part of what any of these tests is about, so it is filtered out rather than counted.
	 */
	const tapCommands = (commands: string[]): string[] =>
		commands.filter((command) => !command.includes("PRETTY_NAME"));

	test("a tapped file on Termux streams through a sink slot and closes into the viewer", async () => {
		const { calls, streams } = makeStreams();
		const commands: string[] = [];
		const { native } = makeBridge();
		const host = await startHost({
			bridge: { ...native, attachmentStreams: streams },
			shell: fetchShell(commands),
			target,
		});

		host.receive(grpcRequest("FileService", "openFile", { value: `${target.workspaceRoot}/big.bin` }, "req-open"));
		await waitFor(() => calls.includes("end") || calls.includes("abort"));

		expect(calls[0]).toBe("begin:big.bin:application/octet-stream");
		expect(calls[1]).toBe("sink:/data/data/ai.cline.host/files/cline-attachments/tapped.bin");
		expect(tapCommands(commands)).toHaveLength(1);
		expect(tapCommands(commands)[0]).toContain("curl");
		expect(tapCommands(commands)[0]).toContain("big.bin");
		expect(tapCommands(commands)[0]).toContain("http://127.0.0.1:9/tok");
		expect(calls.at(-1)).toBe("end");

		await host.dispose();
	});

	test("a distro's guest path is translated to its Termux-side location before the curl runs", async () => {
		const { calls, streams } = makeStreams();
		const commands: string[] = [];
		const { native } = makeBridge();
		const host = await startHost({
			bridge: { ...native, attachmentStreams: streams },
			shell: fetchShell(commands),
			target: { kind: "termux-proot", workspaceRoot: "/root/work", prootDistro: "alpine" },
		});

		host.receive(grpcRequest("FileService", "openFile", { value: "/root/work/big.bin" }, "req-proot"));
		await waitFor(() => calls.includes("end") || calls.includes("abort"));

		expect(calls.at(-1)).toBe("end");
		expect(tapCommands(commands)[0]).toContain("containers/alpine/rootfs");
		expect(tapCommands(commands)[0]).toContain("big.bin");

		await host.dispose();
	});

	test("a tapped file on a remote workspace streams over sftp instead of loopback", async () => {
		const { calls, streams } = makeStreams();
		const commands: string[] = [];
		const fetched: [string, string][] = [];
		const { native } = makeBridge();
		const host = await startHost({
			bridge: { ...native, attachmentStreams: streams },
			shell: fetchShell(commands),
			target: { kind: "ssh", workspaceRoot: "/home/u/work", ssh: { host: "example", user: "u" } },
			sftp: {
				read: async () => ({ dataBase64: "", sizeBytes: 0 }),
				write: async () => ({ bytesWritten: 0 }),
				fetch: async (path: string, dest: string) => {
					fetched.push([path, dest]);
					return { bytesWritten: 4 };
				},
			},
		});

		host.receive(grpcRequest("FileService", "openFile", { value: "/home/u/work/big.bin" }, "req-ssh"));
		await waitFor(() => calls.includes("end") || calls.includes("abort"));

		expect(fetched).toEqual([["/home/u/work/big.bin", "/data/data/ai.cline.host/files/cline-attachments/tapped.bin"]]);
		// Loopback is never consulted for a remote machine: it cannot dial the phone. The one command a
		// remote workspace does boot with is the environment probe, and that is not the tap's either.
		expect(tapCommands(commands)).toEqual([]);
		expect(calls.at(-1)).toBe("end");

		await host.dispose();
	});

	test("a fetch that answers with a framed error aborts the session instead of opening a half file", async () => {
		const { calls, streams } = makeStreams();
		const { native } = makeBridge();
		const host = await startHost({
			bridge: { ...native, attachmentStreams: streams },
			shell: { runCommand: async () => ({ stdout: `${FRAME_ERROR_PREFIX}not_found`, stderr: "", exitCode: 0 }) },
			target,
		});

		host.receive(grpcRequest("FileService", "openFile", { value: `${target.workspaceRoot}/gone.bin` }, "req-gone"));
		await waitFor(() => calls.includes("abort"));

		expect(calls.at(-1)).toBe("abort");

		await host.dispose();
	});

	test("an image tap pushes its own base64 in and closes the same session", async () => {
		const { calls, streams } = makeStreams();
		const { native } = makeBridge();
		const host = await startHost({ bridge: { ...native, attachmentStreams: streams }, shell, target });

		host.receive(grpcRequest("FileService", "openImage", { value: "data:image/png;base64,aGVsbG8=" }, "req-img"));
		await waitFor(() => calls.includes("end") || calls.includes("abort"));

		expect(calls[0]).toMatch(/^begin:temp_image_\d+\.png:image\/png$/);
		expect(calls).toContain("push:aGVsbG8=");
		expect(calls.at(-1)).toBe("end");

		await host.dispose();
	});
});
