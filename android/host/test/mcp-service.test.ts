/**
 * `McpService` over a fake port: what the MCP settings screen gets back, and what it must never get away with sending.
 *
 * The interesting assertions are the ones about refusal. Every mutation in this proto returns the whole server list, so a
 * half-applied edit (write to disk, no state change; or a name the file does not have) shows up as a panel that disagrees
 * with itself — and an unregistered method would read as "broken app" rather than "not supported here".
 */

import { describe, expect, test } from "bun:test";
import { registerMcpService } from "../src/mcp/service";
import { RpcRouter } from "../src/rpc/router";
import type { HostInbound, HostOutbound } from "../src/protocol";
import type { McpPort, McpServerView } from "../src/mcp/types";

function fakePort(initial: McpServerView[] = [], options: { canRunStdio?: boolean; hangWake?: boolean; authorize?: (name: string) => Promise<void> } = {}) {
	const servers: McpServerView[] = initial.map((server) => ({ ...server, tools: [...server.tools] }));
	const listeners = new Set<() => void>();
	const calls: string[] = [];
	const notify = () => {
		for (const listener of [...listeners]) {
			listener();
		}
	};
	const find = (name: string): McpServerView | undefined => servers.find((server) => server.name === name);

	const port: McpPort = {
		servers: () => servers,
		canRunStdio: () => options.canRunStdio !== false,
		onChanged(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async addServer(input) {
			calls.push(
				input.command
					? `add ${input.name} stdio ${[input.command, ...(input.args ?? [])].join(" ")}`
					: `add ${input.name} ${input.transport ?? "?"} ${input.url}`,
			);
			servers.push({
				name: input.name,
				transport: (input.transport ?? "streamableHttp") as McpServerView["transport"],
				url: input.url,
				command: input.command,
				args: input.args ? [...input.args] : undefined,
				disabled: false,
				state: "connecting",
				tools: [],
			});
			notify();
		},
		async deleteServer(name) {
			calls.push(`delete ${name}`);
			const index = servers.findIndex((server) => server.name === name);
			if (index >= 0) {
				servers.splice(index, 1);
			}
			notify();
		},
		async setDisabled(name, disabled) {
			calls.push(`disabled ${name}=${disabled}`);
			const target = find(name);
			if (target) {
				target.disabled = disabled;
			}
			notify();
		},
		async setTimeoutSeconds(name, seconds) {
			calls.push(`timeout ${name}=${seconds}`);
			const target = find(name);
			if (target) {
				target.timeoutSeconds = seconds;
			}
			notify();
		},
		async setToolAutoApprove(name, toolNames, autoApprove) {
			calls.push(`autoapprove ${name}=[${toolNames.join(",")}]=${autoApprove}`);
			const target = find(name);
			if (target) {
				target.tools = target.tools.map((tool) =>
					toolNames.includes(tool.name) ? { ...tool, autoApprove } : tool,
				);
			}
			notify();
		},
		async restartServer(name) {
			calls.push(`restart ${name}`);
			notify();
		},
		// Only present when the test says this app build can hold a loopback listener for a provider's redirect; without it
		// the service must explain why Authenticate cannot run rather than opening a dead browser tab.
		...(options.authorize
			? {
					async authorize(name: string) {
						calls.push(`authorize ${name}`);
						await options.authorize?.(name);
					},
				}
			: {}),
		extraTools: () => [],
		async wakeForUi() {
			calls.push("wake");
			if (options.hangWake) {
				// Stands in for a connect that is still waiting on a server: the panel's reply must not wait with it.
				await new Promise(() => undefined);
			}
		},
		async dispose() {},
	};

	return { port, calls, listeners, servers };
}

function harness(deps: Parameters<typeof registerMcpService>[1]) {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	registerMcpService(router, deps);

	const call = async (method: string, message: Record<string, unknown> = {}): Promise<HostOutbound> => {
		const inbound: HostInbound = {
			type: "grpc_request",
			grpc_request: { service: "cline.McpService", method, message, request_id: `req-${method}`, is_streaming: false },
		};
		await router.handle(inbound);
		return frames.at(-1) as HostOutbound;
	};
	const openStream = (method = "subscribeToMcpServers") => {
		const inbound: HostInbound = {
			type: "grpc_request",
			grpc_request: { service: "cline.McpService", method, message: {}, request_id: "sub-1", is_streaming: true },
		};
		return { pending: router.handle(inbound), cancel: () => router.handle({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: "sub-1" } }) };
	};

	return { frames, router, call, openStream };
}

const weather = (): McpServerView => ({
	name: "weather",
	transport: "streamableHttp",
	url: "https://mcp.example.com/mcp",
	disabled: false,
	state: "connected",
	tools: [{ name: "forecast" }],
});

describe("reading MCP state", () => {
	test("getLatestMcpServers answers with the configured servers", async () => {
		const { port } = fakePort([weather()]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("getLatestMcpServers");

		expect(frame.grpc_response.error).toBeUndefined();
		const message = frame.grpc_response.message as { mcpServers: Record<string, unknown>[] };
		expect(message.mcpServers[0]?.name).toBe("weather");
		expect(message.mcpServers[0]?.status).toBe(1);
	});

	test("asking for the list also wakes the servers, without delaying the reply", async () => {
		// Stdio bridges are not launched at boot, so a panel that only reported boot's work would say "not connected" until
		// the user sent a message. Asking for the list is the signal that someone is looking; `hangWake` is a connect that
		// has not answered yet, which must not hold up the frame the page is waiting on.
		const { port, calls } = fakePort([weather()], { hangWake: true });
		const { call } = harness({ port, log: () => {} });

		const frame = await call("getLatestMcpServers");
		expect(frame.grpc_response.error).toBeUndefined();
		expect(calls).toContain("wake");
	});

	test("a subscription pushes the current list at once, then every change", async () => {
		const { port } = fakePort([weather()]);
		const { frames, openStream } = harness({ port, log: () => {} });

		const { pending, cancel } = openStream();
		await Promise.resolve();
		expect(frames.filter((frame) => frame.grpc_response.is_streaming === true)).toHaveLength(1);

		// A real state change — the kind the manager reports after a connect or an edit — must reach the page on its own.
		await port.setDisabled("weather", true);
		await Promise.resolve();

		const streamed = frames.filter((frame) => frame.grpc_response.is_streaming === true);
		expect(streamed).toHaveLength(2);
		const latest = streamed[1]?.grpc_response.message as { mcpServers: { disabled: boolean }[] };
		expect(latest.mcpServers[0]?.disabled).toBe(true);

		cancel();
		await pending;
	});

	test("a subscription stops emitting and unsubscribes when the page cancels", async () => {
		const { port, listeners, servers } = fakePort([]);
		const { frames, openStream } = harness({ port, log: () => {} });

		const { pending, cancel } = openStream();
		await Promise.resolve();
		expect(listeners.size).toBe(1);

		cancel();
		await pending;
		expect(listeners.size).toBe(0);

		// A change after the page left must not produce a frame — and must not throw into the runtime either.
		servers.push(weather());
		for (const listener of [...listeners]) {
			listener();
		}
		await Promise.resolve();
		expect(frames.filter((frame) => frame.grpc_response.is_streaming === true)).toHaveLength(1);
	});

	test("an unconfigured device answers with an empty list rather than an error", async () => {
		const { call } = harness({ log: () => {} });

		const frame = await call("getLatestMcpServers");

		expect(frame.grpc_response.error).toBeUndefined();
		expect(frame.grpc_response.message).toEqual({ mcpServers: [] });
	});
});

describe("adding a server", () => {
	test("normalizes name, URL and transport before the port sees them", async () => {
		const { port, calls } = fakePort([]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("addRemoteMcpServer", {
			serverName: "  Weather  ",
			serverUrl: " https://mcp.example.com/mcp ",
			transportType: "HTTP",
		});

		expect(calls).toEqual(["add Weather streamableHttp https://mcp.example.com/mcp"]);
		const message = frame.grpc_response.message as { mcpServers: { name: string }[] };
		expect(message.mcpServers.map((server) => server.name)).toEqual(["Weather"]);
	});

	test("refuses a duplicate name without touching the port", async () => {
		const { port, calls } = fakePort([weather()]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("addRemoteMcpServer", { serverName: "weather", serverUrl: "https://other.test/mcp" });

		expect(frame.grpc_response.error).toContain("already exists");
		expect(calls).toEqual([]);
	});

	test("refuses a URL or transport this host cannot use", async () => {
		const { port, calls } = fakePort([]);
		const { call } = harness({ port, log: () => {} });

		expect((await call("addRemoteMcpServer", { serverName: "a", serverUrl: "nope" })).grpc_response.error).toContain(
			"is not a URL",
		);
		expect(
			(await call("addRemoteMcpServer", { serverName: "a", serverUrl: "https://x.test/mcp", transportType: "stdio" }))
				.grpc_response.error,
		).toContain("give its command instead of a URL");
		expect(calls).toEqual([]);
	});

	test("adds a local server by its command and args", async () => {
		const { port, calls } = fakePort([]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("addLocalMcpServer", {
			serverName: "Echo",
			command: " node ",
			args: ["/data/data/com.termux/files/home/server.js"],
			env: { LOG_LEVEL: "debug" },
		});

		expect(calls).toEqual(["add Echo stdio node /data/data/com.termux/files/home/server.js"]);
		const message = frame.grpc_response.message as { mcpServers: { name: string; transport: number }[] };
		expect(message.mcpServers.map((server) => server.name)).toEqual(["Echo"]);
	});

	test("refuses a local server this app build cannot start, or cannot launch", async () => {
		// `canRunStdio` is false only when the app has no pipe bridge at all. It used to also cover "this workspace is on
		// another machine", which stopped being true once SSH workspaces got channels instead of dial-ins (McpSshPipeServer).
		const noPipe = fakePort([], { canRunStdio: false });
		const first = harness({ port: noPipe.port, log: () => {} });
		expect((await first.call("addLocalMcpServer", { serverName: "Echo", command: "node" })).grpc_response.error).toContain(
			"no pipe bridge",
		);
		expect(noPipe.calls).toEqual([]);

		const { port, calls } = fakePort([]);
		const second = harness({ port, log: () => {} });
		expect((await second.call("addLocalMcpServer", { serverName: "Echo" })).grpc_response.error).toContain(
			"needs a command",
		);
		expect((await second.call("addLocalMcpServer", { serverName: "", command: "node" })).grpc_response.error).toBeTruthy();
		expect(calls).toEqual([]);
	});
});

describe("editing a server", () => {
	test("each mutation goes through the port and answers with fresh state", async () => {
		const { port, calls } = fakePort([weather()]);
		const { call } = harness({ port, log: () => {} });

		await call("toggleMcpServer", { serverName: "weather", disabled: true });
		await call("updateMcpTimeout", { serverName: "weather", timeout: 45 });
		await call("restartMcpServer", { value: "weather" });
		await call("toggleToolAutoApprove", { serverName: "weather", toolNames: ["forecast"], autoApprove: true });
		const deleted = await call("deleteMcpServer", { value: "weather" });

		expect(calls).toEqual([
			"disabled weather=true",
			"timeout weather=45",
			"restart weather",
			"autoapprove weather=[forecast]=true",
			"delete weather",
		]);
		expect((deleted.grpc_response.message as { mcpServers: unknown[] }).mcpServers).toEqual([]);
	});

	test("an unknown server name is refused before anything is written", async () => {
		const { port, calls } = fakePort([weather()]);
		const { call } = harness({ port, log: () => {} });

		for (const [method, message] of [
			["toggleMcpServer", { serverName: "ghost", disabled: true }],
			["updateMcpTimeout", { serverName: "ghost", timeout: 10 }],
			["restartMcpServer", { value: "ghost" }],
			["deleteMcpServer", { value: "ghost" }],
		] as const) {
			const frame = await call(method, message);
			expect(frame.grpc_response.error).toContain('No MCP server named "ghost"');
		}
		expect(calls).toEqual([]);
	});

	test("an auto-approve change with no tool named is refused", async () => {
		const { port, calls } = fakePort([weather()]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("toggleToolAutoApprove", { serverName: "weather", toolNames: [], autoApprove: true });

		expect(frame.grpc_response.error).toContain("No tool was named");
		expect(calls).toEqual([]);
	});
});

describe("what this host cannot honour", () => {
	test("opening the settings file says where it is instead of doing nothing", async () => {
		const { port } = fakePort([weather()]);
		const { call } = harness({
			port,
			log: () => {},
			settingsPath: () => "/data/data/ai.cline.host/files/.cline/data/settings/cline_mcp_settings.json",
		});

		const frame = await call("openMcpSettings");

		expect(frame.grpc_response.error).toContain("no file editor on Android");
		expect(frame.grpc_response.error).toContain("cline_mcp_settings.json");
	});

	test("Authenticate with no loopback listener says why, instead of opening a tab with nothing to connect back to", async () => {
		const { port } = fakePort([weather()]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("authenticateMcpServer", { value: "weather" });

		expect(frame.grpc_response.error).toContain("loopback listener");
		// The alternative that works today: a token in the entry's headers.
		expect(frame.grpc_response.error).toContain("headers");
	});

	test("Authenticate starts the flow and answers now — nobody is held open through someone else's browser", async () => {
		const { port, calls } = fakePort([weather()], {
			// Stands in for core's flow: it only settles once the redirect has come back minutes later.
			authorize: () => new Promise<void>(() => undefined),
		});
		const { call } = harness({ port, log: () => {} });

		const frame = await call("authenticateMcpServer", { value: "weather" });

		expect(frame.grpc_response.error).toBeUndefined();
		expect(calls).toContain("authorize weather");
	});

	test("a sign-in that dies later is logged, not thrown at a page that already moved on", async () => {
		const logs: string[] = [];
		const { port } = fakePort([weather()], { authorize: () => Promise.reject(new Error("user closed the tab")) });
		const { call } = harness({ port, log: (message) => logs.push(message) });

		const frame = await call("authenticateMcpServer", { value: "weather" });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(frame.grpc_response.error).toBeUndefined();
		expect(logs.join("\n")).toContain("user closed the tab");
	});

	test("with no runtime attached, reads stay empty and edits explain the missing bundle", async () => {
		const { call, openStream } = harness({ log: () => {} });

		const latest = await call("getLatestMcpServers");
		expect(latest.grpc_response.message).toEqual({ mcpServers: [] });

		for (const [method, message] of [
			["addRemoteMcpServer", { serverName: "a", serverUrl: "https://x.test/mcp" }],
			["toggleMcpServer", { serverName: "a", disabled: true }],
			["deleteMcpServer", { value: "a" }],
		] as const) {
			const frame = await call(method, message);
			expect(frame.grpc_response.error).toContain("cline-core.cjs");
		}

		const { pending, cancel } = openStream();
		await Promise.resolve();
		cancel();
		await pending;
	});
});
