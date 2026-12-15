/**
 * `McpService` handlers: the MCP settings screen, over a port that may or may not be there.
 *
 * Every RPC in `proto/cline/mcp.proto` is registered, including the two this host cannot honour. That is deliberate: an
 * unregistered method answers "No handler for McpService/…", which in the page reads as a broken app, while a thrown
 * sentence reads as a limitation with a reason. Reads always answer — an empty server list renders the panel normally and
 * lets a device with no core bundle still show that nothing is configured.
 *
 * Nothing here talks to a server. It validates what the page sent, hands it to `port`, and re-emits the resulting state,
 * because each mutating RPC in the proto returns the whole `McpServers` list rather than an ack.
 */

import {
	mcpServersPayload,
	normalizeRemoteUrl,
	normalizeServerName,
	normalizeStdioLaunch,
	normalizeTimeoutSeconds,
	normalizeTransportType,
} from "./payload";
import { type RpcRouter, untilAborted } from "../rpc/router";
import type { McpPort } from "./types";

export interface McpServiceDeps {
	/** The MCP implementation; absent when the app carries no core bundle, or MCP is switched off. */
	port?: McpPort;
	log(message: string): void;
	/** Where the server list lives, for the message that stands in for "open the settings file". */
	settingsPath?(): string;
}

const NO_PORT =
	"MCP needs the SDK core bundle (cline-core.cjs), which this app build does not carry. Everything else on the phone works without it.";

export function registerMcpService(router: RpcRouter, deps: McpServiceDeps): void {
	const { port } = deps;
	if (!port) {
		deps.log("[mcp] no MCP runtime attached: the panel lists nothing and every edit explains why");
	} else {
		deps.log(`[mcp] runtime attached with ${port.servers().length} configured server(s)`);
	}

	const requirePort = (): McpPort => {
		if (!port) {
			throw new Error(NO_PORT);
		}
		return port;
	};
	const currentPayload = () => mcpServersPayload(port?.servers() ?? []);
	const knownName = (raw: string | undefined): string => {
		// Requiring the runtime first matters for the message: with no bundle attached, "no server named X" would send the
		// user looking for a typo when the actual answer is that this build has no MCP at all.
		const active = requirePort();
		const name = normalizeServerName(raw);
		if (!active.servers().some((server) => server.name === name)) {
			throw new Error(`No MCP server named "${name}" is configured.`);
		}
		return name;
	};

	router.registerUnary("McpService", "getLatestMcpServers", () => {
		// Both MCP surfaces ask for the list on mount, so this doubles as "the user is looking at MCP". Answer with the
		// current state immediately — the page is waiting on this reply — and start whatever is down in the background:
		// stdio bridges are not launched at boot, and a panel that says "not connected" until the next message is a panel
		// that looks broken. The updates arrive over `subscribeToMcpServers` as each server comes up.
		void Promise.resolve(port?.wakeForUi?.()).catch(() => undefined);
		return currentPayload();
	});

	router.registerStream("McpService", "subscribeToMcpServers", async (_message, emit, context) => {
		// The page seeds its `mcpServers` state from the first frame, so a subscriber must be told the current list at once —
		// otherwise the panel opens empty and stays that way until something changes.
		emit(currentPayload());
		if (!port) {
			await untilAborted(context.signal);
			return;
		}
		const unsubscribe = port.onChanged(() => emit(currentPayload()));
		try {
			await untilAborted(context.signal);
		} finally {
			unsubscribe();
		}
	});

	router.registerUnary(
		"McpService",
		"addRemoteMcpServer",
		async (message: { serverName?: string; serverUrl?: string; transportType?: string }) => {
			const name = normalizeServerName(message?.serverName);
			const url = normalizeRemoteUrl(message?.serverUrl);
			const transport = normalizeTransportType(message?.transportType);
			if (transport === "stdio") {
				// Not a contradiction: the page has one transport list, but a process is added by its command, so it goes to
				// `addLocalMcpServer`. Answering here with a URL-shaped entry would write a server that can never connect.
				throw new Error("A stdio server runs as a process — give its command instead of a URL.");
			}
			if ((port?.servers() ?? []).some((server) => server.name === name)) {
				throw new Error(`An MCP server named "${name}" already exists. Pick another name or delete that one first.`);
			}
			await requirePort().addServer({ name, url, transport });
			deps.log(`[mcp] added ${name} (${transport}) ${url}`);
			return currentPayload();
		},
	);

	router.registerUnary(
		"McpService",
		"addLocalMcpServer",
		async (message: {
			serverName?: string;
			command?: string;
			args?: string[];
			env?: Record<string, string>;
			cwd?: string;
			persistent?: boolean;
		}) => {
			const name = normalizeServerName(message?.serverName);
			const launch = normalizeStdioLaunch({
				command: message?.command,
				args: message?.args,
				env: message?.env,
				persistent: message?.persistent,
			});
			if ((port?.servers() ?? []).some((server) => server.name === name)) {
				throw new Error(`An MCP server named "${name}" already exists. Pick another name or delete that one first.`);
			}
			const runtime = requirePort();
			if (runtime.canRunStdio && !runtime.canRunStdio()) {
				throw new Error(
					"A local MCP server needs a workspace this app can start a process on, and this app build has no pipe bridge. Update the app — or expose the server over http(s) and add that URL instead.",
				);
			}
			await runtime.addServer({
				name,
				transport: "stdio",
				command: launch.command,
				args: launch.args,
				env: launch.env,
				...(message?.cwd ? { cwd: message.cwd } : {}),
				persistent: launch.persistent,
			});
			deps.log(`[mcp] added local ${name}: ${launch.command} ${launch.args.join(" ")}`.trim());
			return currentPayload();
		},
	);

	router.registerUnary("McpService", "toggleMcpServer", async (message: { serverName?: string; disabled?: boolean }) => {
		const name = knownName(message?.serverName);
		const disabled = message?.disabled === true;
		await requirePort().setDisabled(name, disabled);
		deps.log(`[mcp] ${disabled ? "disabled" : "enabled"} ${name}`);
		return currentPayload();
	});

	router.registerUnary("McpService", "updateMcpTimeout", async (message: { serverName?: string; timeout?: number }) => {
		const name = knownName(message?.serverName);
		const seconds = normalizeTimeoutSeconds(message?.timeout);
		await requirePort().setTimeoutSeconds(name, seconds);
		deps.log(`[mcp] ${name} timeout ${seconds}s`);
		return currentPayload();
	});

	router.registerUnary("McpService", "restartMcpServer", async (message: { value?: string }) => {
		const name = knownName(message?.value);
		await requirePort().restartServer(name);
		deps.log(`[mcp] restarted ${name}`);
		return currentPayload();
	});

	router.registerUnary("McpService", "deleteMcpServer", async (message: { value?: string }) => {
		const name = knownName(message?.value);
		await requirePort().deleteServer(name);
		deps.log(`[mcp] deleted ${name}`);
		return currentPayload();
	});

	router.registerUnary(
		"McpService",
		"toggleToolAutoApprove",
		async (message: { serverName?: string; toolNames?: string[]; autoApprove?: boolean }) => {
			const name = knownName(message?.serverName);
			const toolNames = (message?.toolNames ?? []).filter((tool) => typeof tool === "string" && tool.length > 0);
			if (toolNames.length === 0) {
				throw new Error("No tool was named: pick at least one tool to change.");
			}
			await requirePort().setToolAutoApprove(name, toolNames, message?.autoApprove === true);
			deps.log(`[mcp] ${name}: ${toolNames.length} tool(s) auto-approve=${message?.autoApprove === true}`);
			return currentPayload();
		},
	);

	// Desktop opens the settings file in an editor. There is no editor to open on Android, and a silently-succeeding button
	// would look like a broken app — so this says where the file is and how to reach it instead.
	router.registerUnary("McpService", "openMcpSettings", () => {
		const path = deps.settingsPath?.() ?? "<CLINE_DIR>/data/settings/cline_mcp_settings.json";
		throw new Error(
			`There is no file editor on Android to open. The server list lives at ${path} — add servers with the form here, ` +
				`or read the file with: adb shell run-as ai.cline.host cat ${path}`,
		);
	});

	// A remote server that answers 401 wants a browser sign-in, and the webview's "Authenticate" button calls this. The flow
	// is core's (discovery, dynamic registration, PKCE, the token exchange, writing tokens to the shared settings file); what
	// the app adds is opening the page and holding a loopback socket for the redirect.
	//
	// Deliberately not awaited: someone typing credentials into Chrome takes minutes, and no request should be held open that
	// long on a runtime whose queue also carries webview frames. The row goes to "pending" as the flow starts and reports how
	// it ended over `subscribeToMcpServers` — which is what makes a failure visible, since a rejected RPC is invisible here.
	router.registerUnary("McpService", "authenticateMcpServer", (message: { value?: string }) => {
		const name = knownName(message?.value);
		const active = requirePort();
		if (!active.authorize) {
			throw new Error(
				`Signing in to "${name}" needs a loopback listener for the provider's redirect, which this app build does not provide. Put an access token in that server's headers instead.`,
			);
		}
		deps.log(`[mcp] opening the sign-in page for ${name}`);
		void active.authorize(name).catch((error: unknown) => {
			deps.log(`[mcp] sign-in for ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
		});
		return {};
	});
}
