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
	authorizeMcpServerOAuth,
	createDefaultMcpServerClientFactory,
	createMcpTools,
	InMemoryMcpManager,
	listMcpServerOAuthStatuses,
	resolveDefaultMcpSettingsPath,
	resolveMcpServerRegistrations,
	updateMcpSettingsFile,
	type McpServerRegistration,
	type McpStdioProcess,
} from "@cline/core";
import { readFileSyncStrippingUtf8Bom } from "@cline/shared/node";
import { PipeRegistry, STDIO_LOGGING_SETTING, StdioCommandProbe, type PipeNative, type StdioProbeRunner } from "../exec/pipe";
import { OAuthCallbackListeners, type OAuthListenerNative } from "./oauth-listener";
import { createPipeChildProcess } from "./stdio-process";
import type { McpPort, McpServerView, McpToolView, McpTransportKind } from "./types";

/** The row text for a server this host cannot start *when no pipe bridge was given*. */
export const STDIO_UNSUPPORTED =
	"A stdio MCP server needs a process this app cannot start. Expose it over http(s) and add that URL instead.";

/**
 * The row text for a remote server waiting on a sign-in.
 *
 * Core's own message for this state tells the reader to "Run authorizeMcpServerOAuth", which is an instruction for whoever
 * writes host code, not for the person looking at a phone screen. The row has an Authenticate button under this sentence, so
 * what it needs is the thing that button does.
 */
export const SIGN_IN_REQUIRED = "This MCP server needs you to sign in.";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** What the app supplies so a remote server can ask the user to sign in. */
export interface McpOAuthOptions {
	/** Binds the loopback receiver for the provider's redirect (`McpOAuthListener.kt`, through boot.js). */
	listener: OAuthListenerNative;
	/** Opens the provider's authorization page in the user's browser. */
	openUrl(url: string): void | Promise<void>;
}

export interface McpRuntimeOptions {
	/** The app's bridged fetch — the only transport that can open a socket here. */
	fetch: FetchLike;
	/** Defaults to `<CLINE_DIR>/data/settings/cline_mcp_settings.json`, like every other Cline client. */
	settingsPath?: string;
	log?(message: string): void;
	/** Connect what is configured at boot. False leaves every server disconnected until a toggle or restart. */
	autoConnect?: boolean;
	/**
	 * The app's loopback pipe bridge (`openMcpPipe` / `writeMcpPipe` / `closeMcpPipe`). With it, a stdio server is launched
	 * on the execution target and its stdin/stdout dial back to this app; without it (an older app build) stdio entries
	 * stay listed with {@link STDIO_UNSUPPORTED} rather than failing as an opaque client error.
	 */
	pipe?: PipeNative;
	/** Run a stdio server inside this proot-distro guest instead of native Termux — where `node`/`npx` usually live. */
	distroAlias?: string;
	/**
	 * Stdio servers run on another machine, reached over SSH, rather than on this phone.
	 *
	 * The pipe bridge is the same one — `openMcpPipe` / `writeMcpPipe` / `closeMcpPipe` — but the app opens an exec channel
	 * on the session it already holds instead of binding a loopback socket, because nothing on another machine can dial
	 * `127.0.0.1` here. {@link STDIO_UNSUPPORTED} and the "remote workspace cannot reach the app" refusal in `service.ts`
	 * therefore no longer apply to an SSH workspace; what applies is what the far side does not have installed.
	 */
	remote?: boolean;
	/**
	 * Runs one shell script on the workspace target and answers with its stdout and exit code, so a stdio server's command can
	 * be checked for before it is launched (see {@link StdioCommandProbe}). Without it a missing `npx` still fails — it just
	 * fails with core's generic "process exited" sentence instead of one that says what to install.
	 */
	stdioProbe?: StdioProbeRunner;
	/**
	 * Close a stdio bridge after this long with nothing moving over it, unless its entry sets `persistent`. Default five
	 * minutes; 0 turns the sweep off. A server is a real process (and inside a distro, a mount), so leaving one running
	 * because someone might search again in an hour is not free on a phone.
	 *
	 * This timer is the *only* teardown: nothing closes bridges when the app leaves the foreground, and that is deliberate —
	 * a turn keeps running with the app minimized (see `ClineForegroundService`), and cutting its MCP sockets mid-turn to
	 * save battery would just fail the user's request. So the budget has to come from here, and it has to be generous in the
	 * other direction too: reading the panel generates no activity, so a short timeout closes a bridge in front of the person
	 * looking at its row — which is exactly what 60 s did on device.
	 */
	idleTimeoutMs?: number;
	/**
	 * The browser sign-in path for a remote server that answers 401. Without it (an app build with no loopback listener) the
	 * row still reports that a sign-in is needed, and pressing Authenticate says why it cannot run here rather than failing
	 * in a browser tab that has nothing to connect back to.
	 */
	oauth?: McpOAuthOptions;
	/** Injectable clock for the idle sweep's tests. Defaults to `Date.now`. */
	now?: () => number;
}

/** How long a bridge may sit quiet before the sweep closes it. See `McpCoreRuntimeOptions.idleTimeoutMs`. */
export const MCP_IDLE_TIMEOUT_MS = 300_000;
/** How often the sweep looks, so a bridge that expires is closed within this much of its budget. */
const IDLE_SWEEP_INTERVAL_MS = 30_000;
/**
 * Nothing has *touched* MCP (a turn using tools, the MCP screen being opened, a refresh) for this long before a quiet
 * bridge is swept, so two messages of one conversation do not each pay for a Termux launch. Reading the panel is not
 * activity — nothing arrives from it while it just sits there — which is why `idleTimeoutMs` has to cover that on its own.
 */
const ACTIVITY_GRACE_MS = 45_000;
/** What a turn is willing to wait for servers that are down at its start. Beyond this the message goes out without them. */
export const MCP_TURN_VERIFY_MS = 5_000;
/** A server that failed to start is not retried on every message — only this often. */
const RETRY_BACKOFF_MS = 60_000;
/** Two MCP surfaces ask for the list on mount (the settings screen and the chat's servers popover); one wake is enough. */
const WAKE_DEBOUNCE_MS = 2_000;

export interface McpRuntime extends McpPort {
	/** Where the server list lives — shown by the RPC that replaces "open the settings file". */
	settingsPath: string;
	/** @see McpPort.waitForInitialConnect — required here; a fake port may omit it. */
	waitForInitialConnect(timeoutMs: number): Promise<void>;
	/** Re-read the file, sync registrations, and refresh tool caches. */
	refresh(): Promise<void>;
	/**
	 * Called at the start of a turn: notes the activity (so the idle sweep cannot land mid-conversation) and reconnects
	 * anything enabled that is not connected — including stdio servers, which are deliberately not started at boot because
	 * each one costs a Termux launch. Time-boxed: a server that cannot come up must not hold up the user's message, and one
	 * that just failed is not retried again for {@link RETRY_BACKOFF_MS}.
	 */
	verifyBeforeTurn(budgetMs?: number): Promise<void>;
	/**
	 * Called when an MCP screen is opened: bring up everything configured but down, stdio bridges included, so the rows show
	 * what a server *can* do rather than what it happened to be doing at launch. Debounced and never awaited by its caller —
	 * the panel needs its list now, and connects land over `subscribeToMcpServers` as they finish.
	 */
	wakeForUi(budgetMs?: number): Promise<void>;
	/**
	 * Close stdio bridges that have carried nothing since before `now - idleTimeoutMs`, except those whose entry says
	 * `persistent`. Returns how many were closed. The runtime arms its own timer; this is exposed for tests and teardown.
	 */
	sweepIdleBridges(now?: number): number;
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

/** Drop the `undefined`s the SDK's env merge leaves behind, so nothing reaches a shell as the string "undefined". */
function compactEnv(env: Record<string, string | undefined> | undefined): Record<string, string> | undefined {
	if (!env) {
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string") {
			out[key] = value;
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
 * Whether stdio servers should keep their stderr in a file (`logStdioOutput` in the settings file, off unless `true`).
 *
 * Read from the same raw JSON rather than the SDK's parsed settings because the SDK drops what it does not model, and this
 * key is ours. It lives at the top level of the shared file — not per server — because it is a diagnostic switch about how
 * this host launches things, not a property of a server: a laptop user debugging a phone's server flips one line in a file
 * that syncs, and every stdio launch after that carries its stderr.
 */
function readStdioLogging(filePath: string): boolean {
	if (!existsSync(filePath)) {
		return false;
	}
	try {
		const parsed = JSON.parse(readFileSyncStrippingUtf8Bom(filePath)) as Record<string, unknown> | null;
		return parsed?.[STDIO_LOGGING_SETTING] === true;
	} catch {
		// A file that will not parse has already been reported by `readRawEntries`; a launch should not fail twice over it.
		return false;
	}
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
	/**
	 * The stdio launcher: the SDK's own `StdioMcpClient` drives this handle exactly like a spawned child, while the bytes
	 * actually travel over a loopback socket to a process running on Termux (or inside its distro). It is synchronous
	 * because the client spawns and then attaches its listeners — the connection may arrive after that, which the pipe
	 * buffers. `open` only throws when the app could not bind a socket at all.
	 */
	const pipes = options.pipe ? new PipeRegistry(options.pipe, log) : undefined;
	pipes?.install();
	const canRunStdio = pipes !== undefined;
	/** Which side of the wall a stdio server runs on. Decided by boot.js from `__clinePaths.stdioTransport`, which the
	 * engine writes — so it can never disagree with the app about where commands go. */
	const remote = options.remote === true;
	const idleTimeoutMs = options.idleTimeoutMs ?? MCP_IDLE_TIMEOUT_MS;
	const now = options.now ?? Date.now;

	/** Whether an entry asked to outlive the idle sweep — read from the file, because the SDK's launch spec does not carry it. */
	const wantsPersistent = (name: string): boolean => {
		try {
			return readRawEntries(filePath, log)[name]?.persistent === true;
		} catch {
			return false;
		}
	};

	/**
	 * Only the variables the user wrote into this server's entry — never what the SDK merged in.
	 *
	 * The SDK hands a stdio launcher `{...process.env, ...entry.env}`, and `process.env` here is **Android's**: replaying it
	 * with `env VAR=…` on Termux replaces the target's own `PATH` and `HOME` with the app's, so a server installed inside the
	 * distro dies before it starts with `env: can't execute 'ddgs': No such file or directory` — while the desktop, where
	 * `process.env` is the same machine the server runs on, never shows this. Where a command lives is the target's business;
	 * only what the user set for this server travels over the pipe. Same reason `wantsPersistent` re-reads the file.
	 */
	const userEnvFor = (name: string): Record<string, string> | undefined => {
		try {
			const raw = readRawEntries(filePath, log)[name]?.env;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
				return undefined;
			}
			return compactEnv(raw as Record<string, string | undefined>);
		} catch {
			return undefined;
		}
	};

	const manager = new InMemoryMcpManager({
		clientFactory: createDefaultMcpServerClientFactory({
			// Every MCP request goes out through the app: `globalThis.fetch` in this runtime never settles.
			fetch: options.fetch as never,
			clientName: "cline-android",
			settingsPath: filePath,
			...(pipes
				? {
						launchStdioServer: (spec: {
							serverName: string;
							command: string;
							args: string[];
							cwd?: string;
							env: Record<string, string | undefined>;
						}) =>
							// The pipe stands in for a child process; the adapter implements exactly the members the client uses.
							createPipeChildProcess(
								pipes.open({
									name: spec.serverName,
									command: spec.command,
									args: spec.args,
									// Not `spec.env`: that one carries the app's own Android environment. See `userEnvFor`.
									env: userEnvFor(spec.serverName),
									cwd: spec.cwd,
									distroAlias: options.distroAlias,
									// Which side of the wall: an SSH workspace gets a channel on the session the app already holds,
									// everything else gets a loopback socket the target dials into.
									remote,
									persistent: wantsPersistent(spec.serverName),
									// Off unless the settings file asks for it: nothing reads these files, and an append with no cap or
									// rotation is a poor trade for the bytes nobody looks at. See STDIO_LOGGING_SETTING. On an SSH
									// workspace stderr arrives on the channel instead, so there is no file to point it at.
									logPath: remote || !readStdioLogging(filePath) ? null : undefined,
								}),
								spec.serverName,
							) as unknown as McpStdioProcess,
					}
				: {}),
		}),
	});

	const listeners = new Set<() => void>();
	/** Tool descriptors per server, for the settings screen. */
	const toolViews = new Map<string, readonly McpToolView[]>();

	/**
	 * Stdio bridges the idle sweep closed, whose row therefore keeps saying "connected".
	 *
	 * The sweep is a resource decision, not a fault: the server is still configured, enabled, and known-good —
	 * it simply has no process behind it for the moment, and the next turn or the next open of this screen brings
	 * it back (that is what `verifyBeforeTurn` and `wakeForUi` are for). Rendering it red tells the user something
	 * is broken when nothing is, and pushes them at Retry, which costs a Termux launch to arrive at the same place.
	 * A row that genuinely fails clears this the moment a connect attempt runs, so a server that has actually died
	 * still reports itself as dead — the claim only covers the gap between two uses.
	 */
	const sweptBridges = new Set<string>();
	/**
	 * The loopback receiver for a provider's redirect, when this app build can bind one. Everything else about a sign-in —
	 * discovery, dynamic registration, PKCE, the token exchange, and writing tokens into the shared settings file — is core's.
	 */
	const oauthListeners = options.oauth ? new OAuthCallbackListeners(options.oauth.listener, log) : undefined;
	/** Servers with a sign-in in flight: the row reads "pending", and a second tap does not start a second flow. */
	const authenticating = new Set<string>();
	/** Why a sign-in ended badly, shown on the row until the next attempt or a connect that works. */
	const authErrors = new Map<string, string>();
	/** Cached "is this command on the target" answers, so a turn does not pay a Termux round trip per stdio server. */
	const stdioProbe = options.stdioProbe ? new StdioCommandProbe(options.stdioProbe, log) : undefined;
	/**
	 * Stdio servers deliberately not launched because their executable is missing, with the sentence that says what to install.
	 *
	 * Without this the row shows core's `MCP process exited for "x" (code=null, signal=null)` — true, and useless: no process was
	 * ever created, so nothing could report *command not found*. The claim lives here rather than in the manager because the
	 * manager never learns about a server we refused to start. Retry or any settings edit clears it.
	 */
	const stdioBlockers = new Map<string, string>();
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
		let signInStates = new Map<string, { configured: boolean; required: boolean }>();
		try {
			signInStates = new Map(
				listMcpServerOAuthStatuses({ filePath }).map((status) => [
					status.serverName,
					{ configured: status.oauthConfigured, required: status.authorizationRequired },
				]),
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
				// A bridge the sweep closed is not an error, and its row should not wear one. See `sweptBridges`.
				const swept = transport === "stdio" && entry.disabled !== true && sweptBridges.has(name);
				const signIn = signInStates.get(name);
				// A server that wants a sign-in gets the sentence that matches what its row offers next. Core's own text —
				// "Run authorizeMcpServerOAuth for this server" — names an SDK function nobody can call from a phone, and it
				// reads as a dead end under a button that now does exactly that. A failed flow keeps its own reason: "you
				// declined" is not the same advice as "sign in".
				const wantsSignIn = transport !== "stdio" && signIn?.required === true && signIn.configured !== true;
				// A command we refused to launch outranks everything else on the row: it is the freshest and most specific
				// thing known about this server, and a stale snapshot error underneath it would only muddle the advice.
				const blocked = transport === "stdio" ? stdioBlockers.get(name) : undefined;
				const error =
					transport === "stdio" && !canRunStdio
						? STDIO_UNSUPPORTED
						: blocked ??
							(swept
								? undefined
								: (authErrors.get(name) ?? (wantsSignIn ? SIGN_IN_REQUIRED : snapshot?.lastError)));
				const authStatus = authenticating.has(name)
					? "pending"
					: signIn?.configured
						? "authenticated"
						: wantsSignIn
							? "unauthenticated"
							: undefined;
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
					state:
						transport === "stdio" && !canRunStdio
							? "disconnected"
							: blocked
								? "disconnected"
								: swept
									? "connected"
									: (snapshot?.status ?? "disconnected"),
					...(error ? { error } : {}),
					oauthRequired: signIn?.required ?? false,
					...(authStatus ? { oauthAuthStatus: authStatus } : {}),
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

	/**
	 * One connect per server at a time.
	 *
	 * A turn brings bridges up (`verifyBeforeTurn`) while the panel or a registration sync may ask for the same server at the
	 * same moment, and each attempt launched its **own** stdio bridge: two Termux processes dialing in, and whichever client
	 * lost was disconnected while the other's Python was still importing — which on device read as "MCP server is not
	 * connected" 200 ms after a perfectly good socket had opened. A second caller waits for the attempt already running.
	 */
	const connecting = new Map<string, Promise<void>>();

	const connect = async (name: string): Promise<void> => {
		// Whatever the sweep decided about this server is now superseded by an actual attempt: it either comes back
		// connected on its own merits, or it fails and the row shows the error.
		sweptBridges.delete(name);
		const inFlight = connecting.get(name);
		if (inFlight) {
			await inFlight;
			return;
		}
		const attempt = (async (): Promise<void> => {
			try {
				// A command that is not on the target never becomes a process, so nothing downstream can say *command not
				// found* — core only sees a socket whose peer hung up. Asking `command -v` first turns that into advice. An
				// inconclusive probe (Termux blocked, watchdog fired) launches anyway: this may only sharpen a message, never
				// withhold a server. On an SSH workspace the question is asked on that host, over the same command channel.
				if (stdioProbe) {
					const entry = readRawEntries(filePath, log)[name] as RawEntry | undefined;
					if (entry && transportOf(entry) === "stdio" && typeof entry.command === "string") {
						const blocker = await stdioProbe.check(entry.command, options.distroAlias, remote);
						if (blocker) {
							stdioBlockers.set(name, blocker);
							log(`[mcp] not starting ${name}: ${blocker}`);
							return;
						}
						stdioBlockers.delete(name);
					}
				}
				await manager.connectServer(name);
				await refreshToolViews(name);
				log(`connected MCP server ${name}`);
			} catch (error) {
				// The manager records this on the snapshot, which is what the server row shows.
				log(`connecting ${name} failed: ${reason(error)}`);
			} finally {
				notify();
			}
		})();
		connecting.set(name, attempt);
		try {
			await attempt;
		} finally {
			connecting.delete(name);
		}
	};

	/**
	 * The last time anything happened that means "MCP is in use": a turn started, or an MCP screen was opened. The idle
	 * sweep works off this so it cannot land between two messages of one conversation, or while the panel is up.
	 */
	let lastActivityAt = now();
	/** Per server: when a turn last tried to bring it up. A server that will not start is not retried every message. */
	const lastConnectAttempt = new Map<string, number>();
	/** When the panel last asked for the list, to collapse the two surfaces that ask on mount into one launch. */
	let lastWakeAt = 0;

	/** Everything enabled that is not connected right now. */
	const serversDown = (): string[] =>
		manager
			.listServers()
			.filter((snapshot) => !snapshot.disabled && snapshot.status !== "connected")
			.map((snapshot) => snapshot.name);

	/** Connect `names` in parallel, giving up waiting after `budgetMs`; the connects themselves keep going. */
	const connectDown = async (names: readonly string[], budgetMs: number): Promise<void> => {
		if (names.length === 0) {
			return;
		}
		const attempts = Promise.allSettled(
			names.map(async (name) => {
				lastConnectAttempt.set(name, now());
				await connect(name);
			}),
		);
		await Promise.race([attempts, new Promise<void>((resolve) => setTimeout(resolve, budgetMs))]);
	};

	/**
	 * Make this turn's tool list reflect what is configured, as far as it can be had in `budgetMs`.
	 *
	 * Two things live here. Activity first: a bridge that a turn is about to use must not be swept. Then the connects —
	 * including stdio ones, which boot skips because each costs a Termux launch and most conversations never touch MCP. A
	 * server that answers comes back inside the budget (initialize→tools/list measured ≈ 0.7 s); one that does not costs the
	 * message at most `budgetMs` and is left alone for {@link RETRY_BACKOFF_MS} after, so an offline entry or a missing
	 * runtime does not slow down every message that follows.
	 */
	const verifyBeforeTurn = async (budgetMs = MCP_TURN_VERIFY_MS): Promise<void> => {
		lastActivityAt = now();
		const at = now();
		const down = serversDown().filter((name) => at - (lastConnectAttempt.get(name) ?? 0) >= RETRY_BACKOFF_MS);
		await connectDown(down, budgetMs);
		lastActivityAt = now();
	};

	/**
	 * An MCP screen was opened: show what the servers can do, not what they happened to be doing at launch.
	 *
	 * Stdio bridges are deliberately not started when the app boots (each one costs a Termux launch, and most sessions never
	 * touch MCP), which left a panel that said "not connected" until the user sent a message or pressed Retry. Opening the
	 * screen is just as clear an intent — so bring them up now, ignoring the turn's retry backoff, and let the rows flip to
	 * connected over `subscribeToMcpServers`. Two rules keep this honest: it never delays the list the page is waiting for
	 * (the caller fires it and forgets), and it is debounced, because both MCP surfaces ask within a frame of each other and
	 * a launch per ask would start the same server twice.
	 */
	const wakeForUi = async (budgetMs = MCP_TURN_VERIFY_MS): Promise<void> => {
		const at = now();
		lastActivityAt = at;
		if (at - lastWakeAt < WAKE_DEBOUNCE_MS) {
			return;
		}
		lastWakeAt = at;
		// Boot's registration pass is asynchronous, so a panel opened in the first heartbeat would otherwise find a manager
		// with nothing in it and report every server as down-but-unstartable. Same for an entry pushed into the file from a
		// laptop: opening the screen is the moment to pick it up, not the next app launch.
		if (manager.listServers().length === 0 && Object.keys(readRawEntries(filePath, log)).length > 0) {
			await syncRegistrations();
		}
		const down = serversDown();
		if (down.length === 0) {
			return;
		}
		log(`MCP screen opened: starting ${down.join(", ")}`);
		await connectDown(down, budgetMs);
		lastActivityAt = now();
	};

	/**
	 * Close bridges that have carried nothing for `idleTimeoutMs`, except those whose entry says `persistent`.
	 *
	 * Disconnecting through the manager rather than closing the socket directly: the client gets a chance to end its session,
	 * and the pipe close (which is what actually kills the process, by EOF) happens as part of that. Quietly rebuilding the
	 * tool cache afterwards means the next turn simply does not see the server until it is brought back up.
	 */
	const sweepIdleBridges = (at = now()): number => {
		if (!pipes || idleTimeoutMs <= 0) {
			return 0;
		}
		if (at - lastActivityAt < ACTIVITY_GRACE_MS) {
			return 0;
		}
		const quiet = pipes.idleNames({ timeoutMs: idleTimeoutMs, now: at });
		for (const name of quiet) {
			log(`closing the bridge to ${name}: nothing over it for ${Math.round(idleTimeoutMs / 1000)}s`);
			sweptBridges.add(name);
			void manager
				.disconnectServer(name)
				.catch(() => undefined)
				.then(async () => {
					// The cached tool list deliberately stays. `rebuildAgentTools` works off the manager, so this turn's
					// tools lose the server either way; what the cache feeds is the panel, and a row that claims to be
					// connected while listing no tools is a stranger story than one that still lists what it offered a
					// minute ago — which is also exactly what it will offer when the bridge comes back up.
					await rebuildAgentTools();
					notify();
				});
		}
		return quiet.length;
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
				(registration) => canRunStdio || registration.transport.type !== "stdio",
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
		// An edit can change which command a server runs (or add one whose runtime the user just installed), so nothing
		// previously learned about any server's command still applies. The next connect re-asks.
		stdioBlockers.clear();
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

		canRunStdio: () => pipes !== undefined,

		async addServer(input) {
			const transport = input.transport ?? (input.command ? "stdio" : "streamableHttp");
			// A stdio entry is written exactly as the desktop's JSON editor writes one, so a file added here opens the same
			// way after a sync to the laptop. `persistent` is ours alone and only the idle teardown reads it.
			const entry: Record<string, unknown> =
				transport === "stdio"
					? { type: "stdio", command: input.command, args: [...(input.args ?? [])] }
					: { type: transport, url: input.url };
			if (transport === "stdio") {
				if (input.env && Object.keys(input.env).length > 0) {
					entry.env = { ...input.env };
				}
				if (input.cwd) {
					entry.cwd = input.cwd;
				}
				if (input.persistent) {
					entry.persistent = true;
				}
			} else if (input.headers && Object.keys(input.headers).length > 0) {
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
			sweptBridges.delete(name);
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
				sweptBridges.delete(name);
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
			// Retry means *now*: a turn that failed to start this server a moment ago would otherwise make the button do
			// nothing until {@link RETRY_BACKOFF_MS} had elapsed, which reads as a dead control.
			lastConnectAttempt.delete(name);
			// And it re-asks the target whether the command exists — "I installed Node, now what" is precisely what this
			// button is for, and a cached "missing" would answer it with yesterday's news for a minute.
			stdioProbe?.invalidate();
			stdioBlockers.delete(name);
			lastActivityAt = now();
			await manager.disconnectServer(name).catch(() => undefined);
			toolViews.delete(name);
			await connect(name);
			lastActivityAt = now();
		},

		/**
		 * Sign in to a remote server through the user's browser.
		 *
		 * Core drives the protocol — discovery, dynamic client registration, PKCE, the code exchange, and writing tokens into
		 * `cline_mcp_settings.json` so a desktop sees them too. Two steps belong to the app because nothing in this isolate can
		 * do them: opening the authorization page, and holding a loopback socket for the redirect. The row shows "pending" while
		 * the person is in Chrome; on success this reconnects so the transport picks up the new bearer token, and either way the
		 * outcome lands on the row through `notify()`.
		 */
		async authorize(name) {
			if (!oauthListeners || !options.oauth) {
				throw new Error(
					`Signing in to "${name}" needs a loopback listener for the provider's redirect, and this app build has none. Put an access token in that server's headers instead.`,
				);
			}
			const entry = readRawEntries(filePath, log)[name] as RawEntry | undefined;
			if (!entry) {
				throw new Error(`MCP server "${name}" is not configured.`);
			}
			if (transportOf(entry) === "stdio") {
				throw new Error(
					`"${name}" runs as a command on the workspace target, and those servers do not take an OAuth sign-in.`,
				);
			}
			if (authenticating.has(name)) {
				log(`a sign-in for ${name} is already open in the browser; ignoring this one`);
				return;
			}
			authenticating.add(name);
			authErrors.delete(name);
			lastActivityAt = now();
			notify();
			try {
				const result = await authorizeMcpServerOAuth({
					serverName: name,
					filePath,
					fetch: options.fetch as never,
					openUrl: (url) => options.oauth?.openUrl(url),
					startCallbackServer: oauthListeners.startCallbackServer,
				});
				log(`[mcp] signed in to ${name}: ${result.message}`);
				lastConnectAttempt.delete(name);
				await connect(name);
			} catch (error) {
				authErrors.set(name, reason(error));
				log(`[mcp] sign-in for ${name} failed: ${reason(error)}`);
				throw error;
			} finally {
				authenticating.delete(name);
				lastActivityAt = now();
				notify();
			}
		},

		settleOAuthCallback(id, payloadJson) {
			oauthListeners?.settle(id, payloadJson);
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

		verifyBeforeTurn,
		wakeForUi,
		sweepIdleBridges,

		async dispose() {
			listeners.clear();
			agentTools = [];
			if (sweepTimer !== undefined) {
				clearInterval(sweepTimer);
				sweepTimer = undefined;
			}
			pipes?.closeAll("the MCP runtime was disposed");
			oauthListeners?.dispose();
			await manager.dispose();
		},
	};

	/**
	 * The idle sweep. One timer for the whole runtime rather than one per server, and `unref` so it can never be the reason a
	 * process stays alive (bun test runs this file; a phone's isolate has no such concept).
	 */
	let sweepTimer: ReturnType<typeof setInterval> | undefined =
		pipes && idleTimeoutMs > 0
			? setInterval(() => {
					sweepIdleBridges();
				}, Math.min(IDLE_SWEEP_INTERVAL_MS, Math.max(1_000, Math.floor(idleTimeoutMs / 2))))
			: undefined;
	(sweepTimer as unknown as { unref?: () => void } | undefined)?.unref?.();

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
