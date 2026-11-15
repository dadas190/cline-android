/**
 * Turning MCP server state into what the webview's `McpService` expects, and checking what the webview sends back.
 *
 * The page decodes frames with the generated protobufjs code (`proto.cline.McpServers.fromJSON`) and then maps fields
 * without guards — `apps/vscode/src/shared/proto-conversions/mcp/mcp-server-conversion.ts` calls `.map()` on `tools`,
 * `resources`, `resourceTemplates` and `prompts` directly. So every one of those arrays is always present here, even when
 * a server has none: an omitted repeated field would be a TypeError in the page rather than an empty list.
 *
 * Two other shapes worth knowing before editing:
 *
 * - `status` is the **numeric** proto enum (`0` disconnected, `1` connected, `2` connecting). protobufjs also accepts the
 *   name string, but a number cannot drift out of step with a renamed literal.
 * - `config` is a JSON *string*, and it is shown in the server row. Header values carry bearer tokens and env values carry
 *   whatever a stdio launcher needs, so both are reduced to their names here — the same rule this host already follows for
 *   the provider key ("a length, never the key").
 */

import type { McpConnectionState, McpServerView } from "./types";

/** `McpServerStatus` from `proto/cline/mcp.proto`, kept as numbers so nothing depends on enum naming. */
export const MCP_STATUS = {
	disconnected: 0,
	connected: 1,
	connecting: 2,
} as const satisfies Record<McpConnectionState, number>;

/** What the page renders as a server's config line: transport and endpoint, never a credential. */
export function serverConfigJson(server: McpServerView): string {
	const config: Record<string, unknown> = { type: server.transport };
	if (server.transport === "stdio") {
		config.command = server.command ?? "";
		if (server.args && server.args.length > 0) {
			config.args = [...server.args];
		}
		// No `env`: it is the most likely place a token hides, and the row has no use for it.
		return JSON.stringify(config);
	}
	config.url = server.url ?? "";
	if (server.headers && Object.keys(server.headers).length > 0) {
		const names: Record<string, string> = {};
		for (const key of Object.keys(server.headers).sort()) {
			names[key] = "[set]";
		}
		config.headers = names;
	}
	return JSON.stringify(config);
}

function toolPayload(tool: McpServerView["tools"][number]): Record<string, unknown> {
	const payload: Record<string, unknown> = { name: tool.name };
	if (tool.description) {
		payload.description = tool.description;
	}
	if (tool.inputSchema !== undefined) {
		// The proto field is a string, and the page only parses it when it starts with "{" — so serialize objects, and pass
		// through anything already encoded rather than double-encoding it into something unparseable.
		payload.inputSchema = typeof tool.inputSchema === "string" ? tool.inputSchema : JSON.stringify(tool.inputSchema);
	}
	if (tool.autoApprove !== undefined) {
		payload.autoApprove = tool.autoApprove;
	}
	return payload;
}

function serverPayload(server: McpServerView): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		name: server.name,
		config: serverConfigJson(server),
		status: MCP_STATUS[server.state] ?? MCP_STATUS.disconnected,
		tools: server.tools.map(toolPayload),
		resources: [],
		resourceTemplates: [],
		prompts: [],
		disabled: server.disabled,
	};
	if (server.error) {
		payload.error = server.error;
	}
	if (server.timeoutSeconds !== undefined) {
		payload.timeout = server.timeoutSeconds;
	}
	if (server.oauthRequired !== undefined) {
		payload.oauthRequired = server.oauthRequired;
	}
	return payload;
}

/** A whole `McpServers` message. Empty list, not an absent field — the page treats those differently. */
export function mcpServersPayload(servers: readonly McpServerView[]): Record<string, unknown> {
	return { mcpServers: servers.map(serverPayload) };
}

/**
 * A usable server name.
 *
 * The SDK namespaces tools as `<server>__<tool>` (`defaultMcpToolNameTransform`), so a name containing `__` produces an
 * agent tool whose parts cannot be recovered — `agent/tool-row.ts` splits on the first `__` to label a transcript row, and
 * would mislabel it for the life of that session. Whitespace is rejected for the same reason: it survives into the tool
 * name and reads as a typo the user cannot fix from the form.
 */
export function normalizeServerName(raw: string | undefined): string {
	const name = (raw ?? "").trim();
	if (!name) {
		throw new Error("An MCP server needs a name to be listed under.");
	}
	if (/\s/.test(name)) {
		throw new Error(`"${name}" has whitespace in it. Use dashes, e.g. my-mcp-server.`);
	}
	if (name.includes("__")) {
		throw new Error(`"${name}" contains a double underscore, which the tool name "<server>__<tool>" already uses.`);
	}
	for (let index = 0; index < name.length; index += 1) {
		const code = name.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) {
			throw new Error("An MCP server name cannot contain control characters.");
		}
	}
	return name;
}

/**
 * A remote URL, or a readable refusal.
 *
 * Only http/https can work here: the app's HTTP bridge is what opens sockets, and it speaks HTTP. That also catches the
 * common desktop-file case — a `command`-based server has no URL at all, and its row would otherwise show a blank endpoint
 * with a connection error nobody could explain.
 */
export function normalizeRemoteUrl(raw: string | undefined): string {
	const value = (raw ?? "").trim();
	if (!value) {
		throw new Error("An MCP server URL is required — this host cannot start a local `command` server.");
	}
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error(`"${value}" is not a URL. Try the full endpoint, e.g. https://mcp.example.com/mcp.`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(
			`"${parsed.protocol}" cannot be reached: this host opens sockets over HTTP only, so the URL must start with http:// or https://.`,
		);
	}
	if (!parsed.hostname) {
		throw new Error(`"${value}" has no host name.`);
	}
	return parsed.toString();
}

/**
 * The transport a URL should use.
 *
 * Defaults to `streamableHttp`, which is what current MCP servers expose; the SDK's own parser defaults an untyped URL
 * entry to `sse`, so this writes the type explicitly rather than leaving it to that default. `http` is accepted as the
 * legacy spelling the desktop settings file uses for streamable HTTP.
 */
export function normalizeTransportType(raw: string | undefined): "sse" | "streamableHttp" {
	const value = (raw ?? "").trim();
	if (!value) {
		return "streamableHttp";
	}
	const lowered = value.toLowerCase();
	if (lowered === "sse") {
		return "sse";
	}
	if (lowered === "streamablehttp" || lowered === "streamable_http" || lowered === "http") {
		return "streamableHttp";
	}
	if (lowered === "stdio") {
		throw new Error(
			"A stdio MCP server needs a process this app cannot start. Run the server behind an http(s) URL and add that instead.",
		);
	}
	throw new Error(`"${value}" is not a transport this host supports — use sse or streamableHttp.`);
}

/**
 * A per-server request timeout in seconds, as the settings file stores it.
 *
 * Bounded rather than free-form because the value multiplies into every tool call: `0` would time each one out instantly,
 * and a very large one lets a dead server hold a turn open with no way out but cancelling the message.
 */
export function normalizeTimeoutSeconds(raw: number | undefined): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) {
		throw new Error("The MCP timeout must be a whole number of seconds.");
	}
	const seconds = Math.trunc(raw);
	if (seconds < 1 || seconds > 3600) {
		throw new Error("The MCP timeout must be between 1 and 3600 seconds.");
	}
	return seconds;
}
