/**
 * The MCP runtime that runs on a phone: the SDK's manager, the app's HTTP bridge, and the same settings file desktop uses.
 *
 * This file is the only place in `android/host` allowed to import `@cline/core` besides `core-entry.ts`, because the MCP
 * client (`@modelcontextprotocol/sdk`, streamed JSON over HTTP) lives in the SDK bundle and this package installs none of
 * that tree. It is therefore excluded from `tsconfig.json` and checked by `check:sdk-conformance` instead — the same
 * arrangement as `core-entry.ts`.
 *
 * What it does:
 *
 * - Reads `<CLINE_DIR>/data/settings/cline_mcp_settings.json`, the file VS Code and the CLI also read, so a server added
 *   on a desktop appears on the phone with no conversion step.
 * - Connects only what a phone can reach. A `command`-based (stdio) server stays listed with an explanation: spawning one
 *   needs a child process in another UID and a libuv loop, neither of which this runtime has.
 * - Caches each connected server's tool list as agent tools, because the turn config is built synchronously and cannot
 *   wait on a `tools/list` round trip mid-message.
 *
 * Writes go through the SDK's locked read-modify-write so a concurrent desktop/CLI edit cannot be clobbered. The mutators
 * must stay pure (the SDK may run one twice to check determinism), so every value is computed before it is closed over.
 */

import { existsSync } from "node:fs";
import {
	createDefaultMcpServerClientFactory,
	createMcpTools,
	InMemoryMcpManager,
	listMcpServerOAuthStatuses,
	resolveDefaultMcpSettingsPath,
	resolveMcpServerRegistrations,
	updateMcpSettingsFile,
	type McpServerRegistration,
} from "@cline/core";
import { readFileSyncStrippingUtf8Bom } from "@cline/shared/node";
import type { McpPort, McpServerView, McpToolView, McpTransportKind } from "./types";

/** The row text for a server this host can never start. Kept exported so a test can assert the wording stays honest. */
export const STDIO_UNSUPPORTED =
	"A stdio MCP server needs a process this app cannot start. Expose it over http(s) and add that URL instead.";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface McpRuntimeOptions {
	/** The app's bridged fetch — the only transport that can open a socket here. */
	fetch: FetchLike;
	/** Defaults to `<CLINE_DIR>/data/settings/cline_mcp_settings.json`, like every other Cline client. */
	settingsPath?: string;
	log?(message: string): void;
	/** Connect what is configured at boot. False leaves every server disconnected until a toggle or restart. */
	autoConnect?: boolean;
}

export interface McpRuntime extends McpPort {
	/** Where the server list lives — shown by the RPC that replaces "open the settings file". */
	settingsPath: string;
	/** @see McpPort.waitForInitialConnect — required here; a fake port may omit it. */
	waitForInitialConnect(timeoutMs: number): Promise<void>;
	/** Re-read the file, sync registrations, and refresh tool caches. */
	refresh(): Promise<void>;
}

type RawEntry = Record<string, unknown>;

function reason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string") {
			out[key] = entry;
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The file, exactly as written — because the SDK's parser cannot give it back.
 *
 * `loadMcpSettingsFile` validates with zod and each schema branch *transforms* its input into
 * `{ transport, disabled, timeoutSeconds, … }`, which silently drops anything it does not model. `autoApprove` is one of
 * those (the SDK expresses auto-approval as tool policies instead), so the per-tool toggles the webview shows have to be
 * read from the raw JSON, the same place VS Code's `McpHub` writes them.
 */
function readRawEntries(filePath: string, log: (message: string) => void): Record<string, RawEntry> {
	if (!existsSync(filePath)) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSyncStrippingUtf8Bom(filePath));
	} catch (error) {
		log(`settings at ${filePath} will not parse: ${reason(error)}`);
		return {};
	}
	const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
		return {};
	}
	const entries: Record<string, RawEntry> = {};
	for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
		if (value && typeof value === "object" && !Array.isArray(value)) {
			entries[name] = value as RawEntry;
		}
	}
	return entries;
}

/**
 * Which transport an entry asks for, matching the SDK's parser so the panel cannot disagree with the connection.
 *
 * A `command` with no URL is stdio whatever `type` says — that is how desktop files look, and it is the case that must not be
 * mistaken for a remote server (the connection attempt would then fail with "invalid URL" instead of the real reason).
 *
 * An entry with a URL and **no** type is SSE: `config-loader.ts` resolves `value.type ?? transportType ?? "sse"`, and VS Code
 * and the CLI read this same file, so defaulting to streamableHttp here would show one transport in the panel while the SDK
 * connected with another. `transportType: "http"` is the legacy spelling of streamable HTTP.
 */
function transportOf(entry: RawEntry): McpTransportKind {
	const declared = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
	const legacy = typeof entry.transportType === "string" ? entry.transportType.toLowerCase() : "";
	if (declared === "stdio" || legacy === "stdio") {
		return "stdio";
	}
	if (typeof entry.url === "string" && entry.url.length > 0) {
		return declared === "streamablehttp" || declared === "http" || legacy === "http" || legacy === "streamablehttp"
			? "streamableHttp"
			: "sse";
	}
	return "stdio";
}

/** Build the phone's MCP runtime. Synchronous to construct; connecting happens in the background. */
export function createMcpRuntime(options: McpRuntimeOptions): McpRuntime {
	const log = (message: string): void => options.log?.(message);
	const filePath = options.settingsPath ?? resolveDefaultMcpSettingsPath();
	const manager = new InMemoryMcpManager({
		clientFactory: createDefaultMcpServerClientFactory({
			// Every MCP request goes out through the app: `globalThis.fetch` in this runtime never settles.
			fetch: options.fetch as never,
			clientName: "cline-android",
			settingsPath: filePath,
		}),
	});

	const listeners = new Set<() => void>();
	/** Tool descriptors per server, for the settings screen. */
	const toolViews = new Map<string, readonly McpToolView[]>();
	/** Agent tools for `config.extraTools`; rebuilt on connect/restart/edit because a turn reads it synchronously. */
	let agentTools: readonly unknown[] = [];

	/**
	 * Boot's connects are asynchronous while the first turn's tool list is not, so `waitForInitialConnect` parks that turn until
	 * they settle. Memoized on purpose: only the first turn pays, and a server that never comes up cannot slow down every
	 * message after it. Resolvers collect here while a wait is outstanding.
	 */
	let initialSettle: Promise<void> | null = null;
	let settleResolvers: Array<() => void> = [];

	/** True while any enabled, registered server is still mid-connect. */
	const settling = (): boolean =>
		manager.listServers().some((snapshot) => !snapshot.disabled && snapshot.status === "connecting");

	const settleIfDone = (): void => {
		if (settling()) {
			return;
		}
		const pending = settleResolvers;
		settleResolvers = [];
		for (const resolve of pending) {
			resolve();
		}
	};

	const notify = (): void => {
		for (const listener of [...listeners]) {
			try {
				listener();
			} catch (error) {
				log(`a MCP state listener threw: ${reason(error)}`);
			}
		}
		settleIfDone();
	};

	const autoApproved = (entry: RawEntry): Set<string> => {
		const list = Array.isArray(entry.autoApprove) ? entry.autoApprove : [];
		return new Set(list.filter((name): name is string => typeof name === "string"));
	};

	/**
	 * The panel's rows: the file for what is configured, the manager for what is live.
	 *
	 * The file is re-read on every call rather than cached, so a server added on a desktop (or with `adb push`) shows up in
	 * the panel without an app restart — the connect still needs a toggle or `restartMcpServer`, but at least what is listed
	 * matches what is on disk.
	 */
	const servers = (): readonly McpServerView[] => {
		const entries = readRawEntries(filePath, log);
		const snapshots = new Map(manager.listServers().map((snapshot) => [snapshot.name, snapshot]));
		let authorizationRequired = new Map<string, boolean>();
		try {
			authorizationRequired = new Map(
				listMcpServerOAuthStatuses({ filePath }).map((status) => [status.serverName, status.authorizationRequired]),
			);
		} catch (error) {
			// A file the SDK's stricter parser rejects still has the raw read above; show that rather than nothing.
			log(`MCP OAuth status unavailable: ${reason(error)}`);
		}

		return Object.keys(entries)
			.sort()
			.map((name) => {
				const entry = entries[name] as RawEntry;
				const transport = transportOf(entry);
				const snapshot = snapshots.get(name);
				const approved = autoApproved(entry);
				const error = transport === "stdio" ? STDIO_UNSUPPORTED : snapshot?.lastError;
				return {
					name,
					transport,
					...(typeof entry.url === "string" ? { url: entry.url } : {}),
					...(typeof entry.command === "string" ? { command: entry.command } : {}),
					...(Array.isArray(entry.args)
						? { args: entry.args.filter((arg): arg is string => typeof arg === "string") }
						: {}),
					...(stringRecord(entry.headers) ? { headers: stringRecord(entry.headers) } : {}),
					disabled: entry.disabled === true,
					...(typeof entry.timeout === "number" ? { timeoutSeconds: entry.timeout } : {}),
					state: transport === "stdio" ? "disconnected" : (snapshot?.status ?? "disconnected"),
					...(error ? { error } : {}),
					oauthRequired: authorizationRequired.get(name) ?? false,
					tools: (toolViews.get(name) ?? []).map((tool) =>
						approved.has(tool.name) ? { ...tool, autoApprove: true } : tool,
					),
				} satisfies McpServerView;
			});
	};

	/** Re-derive the agent tools from whatever is connected now. Never throws: a bad server must not break turns. */
	const rebuildAgentTools = async (): Promise<void> => {
		const built: unknown[] = [];
		for (const snapshot of manager.listServers()) {
			if (snapshot.status !== "connected" || snapshot.disabled) {
				continue;
			}
			try {
				built.push(...(await createMcpTools({ provider: manager, serverName: snapshot.name })));
			} catch (error) {
				log(`tools/list for ${snapshot.name} failed: ${reason(error)}`);
			}
		}
		agentTools = built;
	};

	const refreshToolViews = async (name: string): Promise<void> => {
		try {
			const descriptors = await manager.refreshTools(name);
			toolViews.set(
				name,
				descriptors.map((descriptor) => ({
					name: descriptor.name,
					...(descriptor.description ? { description: descriptor.description } : {}),
					inputSchema: descriptor.inputSchema,
				})),
			);
		} catch (error) {
			toolViews.set(name, []);
			log(`listing tools for ${name} failed: ${reason(error)}`);
		}
		await rebuildAgentTools();
	};

	const connect = async (name: string): Promise<void> => {
		try {
			await manager.connectServer(name);
			await refreshToolViews(name);
			log(`connected MCP server ${name}`);
		} catch (error) {
			// The manager records this on the snapshot, which is what the server row shows.
			log(`connecting ${name} failed: ${reason(error)}`);
		} finally {
			notify();
		}
	};

	/**
	 * Make the manager's registrations match the file.
	 *
	 * Remote entries only: registering a stdio one would hand the SDK a spawn it cannot satisfy, and the failure would
	 * arrive as an opaque client error rather than the sentence in that server's row.
	 */
	const syncRegistrations = async (): Promise<void> => {
		let wanted: McpServerRegistration[] = [];
		try {
			wanted = resolveMcpServerRegistrations({ filePath }).filter(
				(registration) => registration.transport.type !== "stdio",
			);
		} catch (error) {
			log(`MCP settings could not be parsed for connections: ${reason(error)}`);
			return;
		}
		const wantedNames = new Set(wanted.map((registration) => registration.name));
		for (const snapshot of manager.listServers()) {
			if (!wantedNames.has(snapshot.name)) {
				await manager.unregisterServer(snapshot.name).catch((error) => {
					log(`unregistering ${snapshot.name} failed: ${reason(error)}`);
				});
			}
		}
		for (const registration of wanted) {
			await manager.registerServer(registration).catch((error) => {
				log(`registering ${registration.name} failed: ${reason(error)}`);
			});
		}
	};

	const mutateSettings = async (describe: string, mutator: (servers: Record<string, unknown>) => void): Promise<void> => {
		try {
			await updateMcpSettingsFile(filePath, (settings) => {
				const current = settings.mcpServers;
				const servers: Record<string, unknown> =
					current && typeof current === "object" && !Array.isArray(current) ? { ...(current as Record<string, unknown>) } : {};
				mutator(servers);
				settings.mcpServers = servers;
				return undefined;
			});
		} catch (error) {
			throw new Error(`Could not ${describe}: ${reason(error)}`);
		}
	};

	const runtime: McpRuntime = {
		settingsPath: filePath,
		servers,
		onChanged(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		extraTools: () => agentTools,

		waitForInitialConnect(timeoutMs) {
			if (!initialSettle) {
				initialSettle = settling()
					? new Promise<void>((resolve) => {
							settleResolvers.push(resolve);
							// A server that never answers must not hold the user's first message hostage: the cap is the exit,
							// and the turn then proceeds with whatever tools connected by then.
							const timer = setTimeout(resolve, Math.max(0, timeoutMs));
							(timer as { unref?: () => void }).unref?.();
						})
					: Promise.resolve();
			}
			return initialSettle;
		},

		async addServer(input) {
			const entry: Record<string, unknown> = { type: input.transport ?? "streamableHttp", url: input.url };
			if (input.headers && Object.keys(input.headers).length > 0) {
				entry.headers = { ...input.headers };
			}
			await mutateSettings(`add "${input.name}"`, (servers) => {
				if (servers[input.name] !== undefined) {
					throw new Error(`An MCP server named "${input.name}" already exists.`);
				}
				servers[input.name] = entry;
			});
			await syncRegistrations();
			await connect(input.name);
		},

		async deleteServer(name) {
			await mutateSettings(`delete "${name}"`, (servers) => {
				delete servers[name];
			});
			await manager.unregisterServer(name).catch((error) => log(`disconnecting ${name} failed: ${reason(error)}`));
			toolViews.delete(name);
			await rebuildAgentTools();
			notify();
		},

		async setDisabled(name, disabled) {
			await mutateSettings(`${disabled ? "disable" : "enable"} "${name}"`, (servers) => {
				const entry = { ...((servers[name] as RawEntry | undefined) ?? {}) };
				if (disabled) {
					entry.disabled = true;
				} else {
					delete entry.disabled;
				}
				servers[name] = entry;
			});
			await manager.setServerDisabled(name, disabled);
			if (disabled) {
				toolViews.delete(name);
				await rebuildAgentTools();
			} else {
				await connect(name);
				return;
			}
			notify();
		},

		async setTimeoutSeconds(name, seconds) {
			await mutateSettings(`set the timeout of "${name}"`, (servers) => {
				const entry = { ...((servers[name] as RawEntry | undefined) ?? {}) };
				entry.timeout = seconds;
				servers[name] = entry;
			});
			// A registration carries its own budget, so the live client has to be replaced for it to take effect.
			await syncRegistrations();
			await runtime.restartServer(name);
		},

		async setToolAutoApprove(name, toolNames, autoApprove) {
			const changed = [...toolNames];
			await mutateSettings(`change auto-approval for "${name}"`, (servers) => {
				const entry = { ...((servers[name] as RawEntry | undefined) ?? {}) };
				const existing = Array.isArray(entry.autoApprove)
					? entry.autoApprove.filter((tool): tool is string => typeof tool === "string")
					: [];
				const next = new Set(existing);
				for (const tool of changed) {
					if (autoApprove) {
						next.add(tool);
					} else {
						next.delete(tool);
					}
				}
				if (next.size > 0) {
					entry.autoApprove = [...next].sort();
				} else {
					delete entry.autoApprove;
				}
				servers[name] = entry;
			});
			notify();
		},

		async restartServer(name) {
			await manager.disconnectServer(name).catch(() => undefined);
			toolViews.delete(name);
			await connect(name);
		},

		async refresh() {
			await syncRegistrations();
			for (const server of servers()) {
				if (server.transport !== "stdio" && !server.disabled && server.state !== "connected") {
					await connect(server.name);
				}
			}
			await rebuildAgentTools();
			notify();
		},

		async dispose() {
			listeners.clear();
			agentTools = [];
			await manager.dispose();
		},
	};

	// Boot work runs in the background: a phone with an offline server in its file must still open the chat screen, and a
	// connect attempt can take the full timeout. Sequentially, so one slow server does not queue up behind itself.
	void (async () => {
		await syncRegistrations();
		if (options.autoConnect !== false) {
			for (const server of servers()) {
				if (server.transport !== "stdio" && !server.disabled) {
					await connect(server.name);
				}
			}
		}
		await rebuildAgentTools();
		log(`MCP runtime ready at ${filePath}: ${manager.listServers().length} remote server(s) registered`);
		notify();
	})();

	return runtime;
}
