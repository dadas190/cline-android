/**
 * The MCP surface the host needs, with no SDK in sight.
 *
 * Two bundles meet here. `src/mcp/core-runtime.ts` implements `McpPort` over `@cline/core`'s manager and is only built
 * when the SDK is linked; everything else in this package — the RPC service the webview talks to, the turn config that
 * carries MCP tools — codes against these types and is testable without an SDK, a network or a device. That split is the
 * whole reason the port returns plain views instead of SDK objects: the payload the page renders must be buildable from
 * data alone.
 *
 * Only remote transports are meaningful here. A stdio server is a child process whose stdin/stdout this runtime can neither
 * create nor pump (no spawn into Termux's UID, and libuv never runs), so `stdio` exists in the union to be **reported** —
 * a settings file written on the desktop still lists its local servers, and the row says why they cannot connect.
 */

export type McpTransportKind = "sse" | "streamableHttp" | "stdio";

/** Matches `McpConnectionStatus` in `@cline/core` one-for-one; the wire form is numeric (see `payload.ts`). */
export type McpConnectionState = "connected" | "connecting" | "disconnected";

export interface McpToolView {
	/** The server's own tool name, not the namespaced `server__tool` the model sees. */
	name: string;
	description?: string;
	/** Kept as parsed JSON here; the proto field is a string and `payload.ts` does that encoding. */
	inputSchema?: unknown;
	/** From the settings file's `autoApprove` list, which the SDK's parser drops (it transforms entries) — read raw. */
	autoApprove?: boolean;
}

export interface McpServerView {
	name: string;
	transport: McpTransportKind;
	url?: string;
	command?: string;
	args?: readonly string[];
	/** Sent to the server, never shown to the page as-is: these carry bearer tokens. */
	headers?: Record<string, string>;
	disabled: boolean;
	timeoutSeconds?: number;
	state: McpConnectionState;
	error?: string;
	oauthRequired?: boolean;
	tools: readonly McpToolView[];
}

/**
 * Everything the RPC layer and the turn config need from an MCP implementation.
 *
 * Methods that mutate throw with a sentence meant for a human — the webview renders the error frame verbatim in its
 * MCP panel, so "invalid" is worthless and "the URL needs http(s)://" is actionable. `servers()` must be synchronous
 * because both the state snapshot and a subscription emit from it without awaiting.
 */
export interface McpPort {
	servers(): readonly McpServerView[];
	/** Fires after anything that changes `servers()` — a connect, a failure, an edit. Returns the unsubscribe. */
	onChanged(listener: () => void): () => void;

	addServer(input: {
		name: string;
		url: string;
		transport?: string;
		headers?: Record<string, string>;
	}): Promise<void>;
	deleteServer(name: string): Promise<void>;
	setDisabled(name: string, disabled: boolean): Promise<void>;
	setTimeoutSeconds(name: string, seconds: number): Promise<void>;
	setToolAutoApprove(name: string, toolNames: readonly string[], autoApprove: boolean): Promise<void>;
	restartServer(name: string): Promise<void>;

	/**
	 * `AgentTool[]` for the session's `config.extraTools`.
	 *
	 * Synchronous and cached on purpose: `buildConfig()` is called synchronously inside `startTask`, so a turn cannot
	 * afford to wait on a tools/list round trip. The implementation refreshes this after each connect or tool change.
	 */
	extraTools(): readonly unknown[];

	/**
	 * Resolve once the connects started at boot have settled: every configured server connected, failed, or timed out.
	 *
	 * One-shot by design — only the first turn of a process waits, so an unreachable server cannot add latency to every message
	 * after it. Needed because `extraTools()` is read synchronously when a session starts: a task launched in the second after
	 * launch would otherwise build its tool list from a cache that boot has not filled yet, and the model would truthfully
	 * report that no MCP tools exist.
	 */
	waitForInitialConnect?(timeoutMs: number): Promise<void>;

	dispose(): Promise<void>;
}
