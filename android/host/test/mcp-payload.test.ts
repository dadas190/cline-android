/**
 * The `McpServers` payload the webview decodes, and the validation its requests get back.
 *
 * These tests exist because the failure modes are invisible from the host: a missing repeated field throws inside the
 * page's conversion function (nothing in Logcat says why the panel is blank), and a header value that reaches `config`
 * shows a bearer token in a settings row.
 */

import { describe, expect, test } from "bun:test";
import {
	MCP_STATUS,
	mcpServersPayload,
	normalizeRemoteUrl,
	normalizeServerName,
	normalizeStdioLaunch,
	normalizeTimeoutSeconds,
	normalizeTransportType,
	serverConfigJson,
} from "../src/mcp/payload";
import type { McpServerView } from "../src/mcp/types";

function server(overrides: Partial<McpServerView> = {}): McpServerView {
	return {
		name: "weather",
		transport: "streamableHttp",
		url: "https://mcp.example.com/mcp",
		disabled: false,
		state: "connected",
		tools: [],
		...overrides,
	};
}

describe("mcpServersPayload", () => {
	test("carries every repeated field as an array even when empty", () => {
		const payload = mcpServersPayload([server()]) as { mcpServers: Record<string, unknown>[] };

		expect(payload.mcpServers).toHaveLength(1);
		const row = payload.mcpServers[0] as Record<string, unknown>;
		// `convertProtoMcpServersToMcpServers` maps these without a guard, so an absent one is a TypeError in the page.
		for (const field of ["tools", "resources", "resourceTemplates", "prompts"]) {
			expect(Array.isArray(row[field])).toBe(true);
		}
	});

	test("answers status with the numeric proto enum", () => {
		const payload = mcpServersPayload([
			server({ name: "a", state: "connected" }),
			server({ name: "b", state: "connecting" }),
			server({ name: "c", state: "disconnected" }),
		]) as { mcpServers: { status: number }[] };

		expect(payload.mcpServers.map((row) => row.status)).toEqual([
			MCP_STATUS.connected,
			MCP_STATUS.connecting,
			MCP_STATUS.disconnected,
		]);
		expect(MCP_STATUS).toMatchObject({ disconnected: 0, connected: 1, connecting: 2 });
	});

	test("keeps an error only when there is one", () => {
		const withError = mcpServersPayload([server({ state: "disconnected", error: "connect timed out" })]) as {
			mcpServers: Record<string, unknown>[];
		};
		const without = mcpServersPayload([server()]) as { mcpServers: Record<string, unknown>[] };

		expect(withError.mcpServers[0]?.error).toBe("connect timed out");
		expect(without.mcpServers[0]?.error).toBeUndefined();
	});

	test("passes timeout and oauth flags through when set", () => {
		const payload = mcpServersPayload([server({ timeoutSeconds: 90, oauthRequired: true })]) as {
			mcpServers: Record<string, unknown>[];
		};

		expect(payload.mcpServers[0]?.timeout).toBe(90);
		expect(payload.mcpServers[0]?.oauthRequired).toBe(true);
	});

	test("serializes a tool's input schema the way the page parses it", () => {
		const payload = mcpServersPayload([
			server({
				tools: [
					{ name: "forecast", inputSchema: { type: "object", properties: {} } },
					{ name: "already", inputSchema: '{"type":"object"}' },
					{ name: "bare" },
				],
			}),
		]) as { mcpServers: { tools: Record<string, unknown>[] }[] };

		const [first, second, third] = payload.mcpServers[0]?.tools ?? [];
		expect(typeof first?.inputSchema).toBe("string");
		expect(JSON.parse(String(first?.inputSchema))).toEqual({ type: "object", properties: {} });
		// Double-encoding an already-encoded schema would leave the page's `startsWith("{")` test failing.
		expect(second?.inputSchema).toBe('{"type":"object"}');
		expect(third?.inputSchema).toBeUndefined();
	});

	test("an empty configuration is an empty list, not a missing field", () => {
		expect(mcpServersPayload([])).toEqual({ mcpServers: [] });
	});
});

describe("normalizeServerName", () => {
	test("trims a name the form padded", () => {
		expect(normalizeServerName("  weather  ")).toBe("weather");
	});

	test("rejects names that would corrupt the server__tool namespace", () => {
		expect(() => normalizeServerName("")).toThrow(/needs a name/);
		expect(() => normalizeServerName("my server")).toThrow(/whitespace/i);
		expect(() => normalizeServerName("a__b")).toThrow(/double underscore/);
		expect(() => normalizeServerName(`bad${String.fromCharCode(1)}name`)).toThrow(/control characters/);
	});
});

describe("normalizeRemoteUrl", () => {
	test("accepts the two schemes this host can reach", () => {
		expect(normalizeRemoteUrl("https://mcp.example.com/mcp")).toBe("https://mcp.example.com/mcp");
		expect(normalizeRemoteUrl(" http://127.0.0.1:3000/sse ")).toBe("http://127.0.0.1:3000/sse");
	});

	test("refuses everything the HTTP bridge cannot open, in a sentence", () => {
		expect(() => normalizeRemoteUrl(undefined)).toThrow(/URL is required/);
		expect(() => normalizeRemoteUrl("not a url")).toThrow(/is not a URL/);
		expect(() => normalizeRemoteUrl("ws://example.com/mcp")).toThrow(/HTTP only/);
		expect(() => normalizeRemoteUrl("file:///tmp/server")).toThrow(/HTTP only/);
	});
});

describe("normalizeTransportType", () => {
	test("defaults to streamable HTTP, since the SDK's parser would pick SSE", () => {
		expect(normalizeTransportType(undefined)).toBe("streamableHttp");
		expect(normalizeTransportType("   ")).toBe("streamableHttp");
	});

	test("accepts the spellings desktop files and forms use", () => {
		expect(normalizeTransportType("SSE")).toBe("sse");
		expect(normalizeTransportType("streamableHttp")).toBe("streamableHttp");
		expect(normalizeTransportType("http")).toBe("streamableHttp");
	});

	test("reads stdio as a transport and rejects anything else", () => {
		expect(normalizeTransportType("stdio")).toBe("stdio");
		expect(() => normalizeTransportType("websocket")).toThrow(/use sse, streamableHttp or stdio/);
	});
});

describe("normalizeStdioLaunch", () => {
	test("takes the command with its args and environment", () => {
		const launch = normalizeStdioLaunch({
			command: "  node  ",
			args: ["/data/server.js", "--verbose"],
			env: { API_KEY: "sk-test" },
		});

		expect(launch).toEqual({
			command: "node",
			args: ["/data/server.js", "--verbose"],
			env: { API_KEY: "sk-test" },
			persistent: false,
		});
	});

	test("keeps a server up across idle only when asked", () => {
		expect(normalizeStdioLaunch({ command: "node", persistent: true }).persistent).toBe(true);
	});

	test("refuses what could not be put on a command line", () => {
		expect(() => normalizeStdioLaunch({ command: "  " })).toThrow(/needs a command/);
		expect(() => normalizeStdioLaunch({ command: "node\nrm -rf /" })).toThrow(/newline/);
		expect(() => normalizeStdioLaunch({ command: "node", args: ["a\nb"] })).toThrow(/Argument 1 cannot contain a newline/);
		expect(() => normalizeStdioLaunch({ command: "node", env: { "9BAD": "x" } })).toThrow(/environment variable/);
	});
});

describe("normalizeTimeoutSeconds", () => {
	test("takes whole seconds inside a usable range", () => {
		expect(normalizeTimeoutSeconds(60)).toBe(60);
		expect(normalizeTimeoutSeconds(60.9)).toBe(60);
		expect(normalizeTimeoutSeconds(3600)).toBe(3600);
	});

	test("refuses the values that would hang or instantly fail a tool call", () => {
		expect(() => normalizeTimeoutSeconds(0)).toThrow(/between 1 and 3600/);
		expect(() => normalizeTimeoutSeconds(-5)).toThrow(/between 1 and 3600/);
		expect(() => normalizeTimeoutSeconds(3601)).toThrow(/between 1 and 3600/);
		expect(() => normalizeTimeoutSeconds(undefined)).toThrow(/whole number/);
		expect(() => normalizeTimeoutSeconds(Number.NaN)).toThrow(/whole number/);
	});
});

describe("serverConfigJson", () => {
	test("names the headers but never their values", () => {
		const config = JSON.parse(
			serverConfigJson(server({ headers: { Authorization: "Bearer super-secret", "X-Trace": "abc" } })),
		) as Record<string, unknown>;

		expect(config.url).toBe("https://mcp.example.com/mcp");
		expect(config.headers).toEqual({ Authorization: "[set]", "X-Trace": "[set]" });
		expect(JSON.stringify(config)).not.toContain("super-secret");
	});

	test("shows a stdio server's command without its environment", () => {
		const config = JSON.parse(
			serverConfigJson(server({ transport: "stdio", url: undefined, command: "npx", args: ["-y", "some-server"] })),
		) as Record<string, unknown>;

		expect(config).toEqual({ type: "stdio", command: "npx", args: ["-y", "some-server"] });
	});
});
