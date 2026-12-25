/**
 * The boundary the Kotlin / Javet layer evaluates.
 *
 * Everything Kotlin needs is here, and everything at this boundary is a string or a plain object:
 * Javet marshals those cheaply, while class instances, symbols and promises across the V8 <-> JVM
 * edge are a source of subtle breakage. So:
 *
 * - outbound frames go to `bridge.postToWebView(json)` already serialized — Kotlin never touches
 *   the frame shape;
 * - inbound frames arrive through `receive(raw)`, which accepts the WebView's JSON text or an
 *   already-parsed object;
 * - tool execution is injected as a `TermuxRunCommandBridge` implemented in Kotlin — a persistent per-workspace
 *   command channel for phone targets, the app's SSH client for remote ones — so no shell code lives in JS;
 * - the SDK core is injected as a factory rather than imported, so this package builds and tests without
 *   the SDK's dependency tree. Until a core bundle is staged on the device the app runs with UI and tools
 *   wired but no agent, and task RPCs answer with a clear "no agent client attached". This is not blocked on
 *   native SQLite: the SDK's local backend falls back to file-backed session storage when `node:sqlite` is
 *   missing, which is Javet's case.
 */

import { createAndroidHost, type AndroidHost, type HostTransport } from "./host";
import { chunkFrameForBridge } from "./frame-chunks";
import type { HostAutoApprovalSettings, HostStateSeed, HostUserSettings } from "./rpc/host-state";
import type { ClineAccountBridge } from "./rpc/services/account-service";
import type { CoreCreateOptions } from "./agent/core-factory";
import { createAndroidAgent } from "./agent/core-factory";
import { createUserFileLoader } from "./agent/user-file-loader";
import type { ClineCoreLike, ManualCompactionPort } from "./agent/cline-core-adapter";
import type { ClineProviderStagePort } from "./agent/agent-client";
import type { TurnPhase } from "./agent/turn-tracker";
import {
	buildTurnConfig,
	providerStatus,
	type HostFetch,
	type HostProviderSelection,
	type HostProviderStatus,
	type HostSystemPromptContext,
} from "./agent/provider-config";
import { createRemoteToolExecutors } from "./exec/tool-executors";
import { createTargetPatchFileSystem, type ApplyPatchExecutorFactory } from "./exec/patch-fs";
import { mimeForFileName } from "./mime-types";
import { createHostWebFetchExecutor } from "./exec/web-fetch";
import { createTermuxChannel, type TermuxRunCommandBridge } from "./exec/channel";
import {
	createTargetChannel,
	createTargetTransport,
	type TargetDescriptor,
	type TargetTransport,
} from "./exec/target-transport";
import { createEnvironmentProbe, type EnvironmentProbe } from "./exec/environment-probe";
import { TermuxRunCommandBackend } from "./exec/termux";
import { createRemoteSessionBridge } from "./agent/remote-sessions";
import { parseFrame } from "./exec/shell";
import { bulkDestination, bulkFetchScript, transferFailureSentence } from "./exec/transfer";
import type { TransferBridge, TransferSlot } from "./exec/transfer";
import { createBulkMover, describeBulkRoute } from "./exec/bulk-route";
import type { SftpBridge } from "./exec/sftp";
import { UPLOAD_DIRECTORY, type UploadTarget } from "./rpc/services/file-upload";
import { runWriteCheck, type WriteCheckOptions, type WriteCheckReport } from "./exec/write-check";
import { registerMarketplaceService } from "./mcp/marketplace";
import { registerMcpService } from "./mcp/service";
import type { McpPort } from "./mcp/types";
import type {
	HostClineRecommendedModels,
	HostProviderListing,
	HostProviderModels,
	HostStoredAuth,
} from "./rpc/services/models-service";
import type { BulkMover, ExecutionTargetProfile } from "./exec/types";

// boot.js validates and reports the provider file through these, so the parsing rules stay in one
// place (and under test) instead of being reimplemented in the asset script.
export { parseProviderSelection, providerStatus } from "./agent/provider-config";
export {
	apiConfigurationForWebview,
	applyProviderPatch,
	mergeProviderSelection,
	parseProviderFile,
	providerConfigKey,
	sameProvider,
	selectionFromApiConfigurationPatch,
	serializeProviderFile,
} from "./agent/provider-config";
export type {
	HostProviderFile,
	HostProviderProfile,
	HostProviderSelection,
	HostSystemPromptContext,
} from "./agent/provider-config";

// boot.js wires the HTTP bridge onto `globalThis.__clineHttp*`; the implementation lives in
// `src/net/http-bridge.ts` so its queueing, cancellation and body handling are testable.
export { createHttpBridge } from "./net/http-bridge";
export type { HttpBridge, HttpBridgeNative, HttpBridgeOptions } from "./net/http-bridge";

// boot.js builds the fs shim's workspace transport from this: the shim reads `.clinerules` and skills through Termux
// directly rather than through a tool backend, so it needs the same wrapping `startHost` gives the backend. It can only
// reach it as an export of *this* module — `src/index.ts` re-exports target-transport too, which is why checking there
// proves nothing: the bundle Javet loads is built from this file (see `entryPoints` in esbuild.mjs). Without it boot.js
// died with "hostModule.createTargetTransport is not a function" and no workspace could boot at all.
export { createTargetTransport } from "./exec/target-transport";
export type { TargetDescriptor, TargetTransport } from "./exec/target-transport";

// An MCP sign-in hashes its PKCE verifier with `crypto.subtle.digest`, and that promise never settles in this isolate — its
// completion comes from libuv, which Javet does not pump. boot.js installs the node:crypto-backed replacement before it loads
// anything else, so a name here is load-bearing (see `shims/webcrypto-digest.ts` and test/boot-host-options.test.ts).
export { installWebCryptoDigestShim as installWebCryptoShim } from "./shims/webcrypto-digest";

/** What Kotlin provides: a way to reach the WebView and Logcat. */
export interface NativeBridge {
	/** One JSON-serialized host frame, ready for `webView.evaluateJavascript`. */
	postToWebView(json: string): void;
	/** Optional Logcat sink; without it, logs go to the runtime's captured console. */
	log?(level: "info" | "warn" | "error", message: string): void;
	/**
	 * Streamed attachment sessions. `begin` answers JSON `{dest}` — the phone path every transfer direction streams
	 * into — or `{error}`; `sink` answers the same JSON shape for a loopback slot whose body lands on disk; the rest
	 * answer "" or the sentence to show. Closing a session is what raises Android's default app for the type.
	 * Undefined on app builds from before these callbacks, where both tapped doors say this build cannot open
	 * attachments.
	 */
	attachmentStreams?: {
		begin(sessionId: string, fileName: string, mime: string, totalBytes: number): string;
		sink(destPath: string): string;
		push(sessionId: string, dataBase64: string): string;
		end(sessionId: string): string;
		abort(sessionId: string): string;
	};
}

/**
 * A chunk of one image's base64, cut on a 4-char boundary so every piece decodes on its own: base64 groups are
 * independent 4-char blocks, so a cut there is the one cut that survives being decoded piece by piece.
 */
const IMAGE_CHUNK_CHARS = 768 * 1024;

/** How long the streamed fetch command may run: the script's own curl budget (`FETCH_MAX_TIME_S`) plus room to report. */
const FETCH_TIMEOUT_MS = 31 * 60 * 1000;

/** Session ids are keys and log lines; a counter keeps two taps in the same millisecond from colliding. */
let attachmentSessionCounter = 0;

/** Parse the `{dest}` / `{error}` JSON attachment sessions answer with, without throwing on a surprise. */
function parseSessionJson(raw: string): { dest?: string; error?: string } {
	try {
		const parsed = JSON.parse(raw) as { dest?: unknown; error?: unknown };
		return {
			...(typeof parsed.dest === "string" ? { dest: parsed.dest } : {}),
			...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
		};
	} catch {
		return { error: `the attachment session answered something unparseable: ${String(raw).slice(0, 120)}` };
	}
}

/** Parse the `{slot,url}` / `{error}` JSON a receive slot answers with — the slot server's own shape. */
function parseSinkJson(raw: string): { slot?: TransferSlot; error?: string } {
	try {
		const parsed = JSON.parse(raw) as { slot?: unknown; url?: unknown; sizeBytes?: unknown; error?: unknown };
		if (typeof parsed.slot === "string" && typeof parsed.url === "string") {
			return {
				slot: {
					slot: parsed.slot,
					url: parsed.url,
					sizeBytes: typeof parsed.sizeBytes === "number" ? parsed.sizeBytes : 0,
				},
			};
		}
		return {
			error:
				typeof parsed.error === "string"
					? parsed.error
					: `the transfer server answered something unparseable: ${String(raw).slice(0, 120)}`,
		};
	} catch {
		return { error: `the transfer server answered something unparseable: ${String(raw).slice(0, 120)}` };
	}
}

export interface HostStartOptions {
	bridge: NativeBridge;
	/** Version, platform id and workspace root shown to / used by the reused webview. */
	seed?: HostStateSeed;
	/** Kotlin's command bridge — the persistent Termux channel for phone workspaces, the SSH client for remote ones; omit for a host with no shell access. */
	shell?: TermuxRunCommandBridge;
	/**
	 * Where commands run: the workspace the user picked, and what kind of place it is. Only meaningful together with
	 * `shell`, because all three kinds are reached through Termux — a proot distro lives inside it, and an SSH host is
	 * reached with the `ssh` binary installed in it. See `exec/target-transport.ts`.
	 */
	target?: TargetDescriptor & { id?: string; name?: string };
	/**
	 * Bulk file transfer, supplied by boot.js when the app carries a loopback listener (`ClineNative.stageBytes` and its
	 * four siblings). With it, an attached file or a large read costs one command on the target; without it both travel
	 * as base64 inside shell commands — one round trip per 72 KiB, which on an 8 MB pick reads as the app hanging.
	 */
	transfer?: TransferBridge;
	/**
	 * The app's own SFTP client (`ClineNative.beginSftp`), supplied by boot.js whenever the build binds it.
	 *
	 * It is what a workspace on another machine uses to move a file whole: without it every large read or write there
	 * pages base64 through `ssh exec`, one command per 72 KiB. Only an SSH workspace whose commands this app delivers
	 * itself gets routed through it — see `exec/bulk-route.ts`.
	 */
	sftp?: SftpBridge;
	/**
	 * `ClineCore.create` from the SDK bundle Kotlin loads separately. Supplying it is what turns
	 * task RPCs from a clear error into a real agent turn.
	 */
	newCore?: (options: CoreCreateOptions) => Promise<ClineCoreLike>;
	/**
	 * The core bundle's manual compaction runner (`compactSessionMessages` in `core-entry.ts`, which
	 * mirrors `apps/vscode/src/sdk/sdk-compaction.ts`), for `/compact` and the task header's compact
	 * button. Without it `SlashService/condense` still answers — with the desktop's "Compaction is not
	 * supported by this runtime yet" info row — instead of compacting.
	 */
	manualCompaction?: ManualCompactionPort;
	/**
	 * The Cline provider wind-down port from the core bundle (`createClineProviderFlags`): its stage
	 * snapshot seeds the first state frame (`clineProviderStage` — the field the extension publishes
	 * from `getStateToPostToWebview.ts` and the webview derives every retirement UI from), its
	 * `refresh()` lands the fresh value a moment later, and its `checkGate` refuses starts, resumes
	 * and edits once the flag reaches "removed". Omit — a core bundle older than this feature, or a
	 * build with no PostHog key baked in — and the app runs exactly as it did before the retirement:
	 * full functionality, ungated.
	 */
	clineProviderFlags?: ClineProviderStagePort;
	/** Provider / model selection for each turn, read from app settings. */
	buildConfig?: (userMessage?: string) => Record<string, unknown>;
	/**
	 * Provider, model and credential to use per turn. Ignored when `buildConfig` is supplied.
	 * `selection` is called for every turn, so changing provider or model needs no restart — that is
	 * also what makes a settings screen possible without touching the runtime.
	 */
	provider?: {
		/** Current selection, or undefined when nothing usable is configured. */
		selection(): HostProviderSelection | undefined | null;
		/**
		 * Persist a patch from the webview's settings screen and report what is stored now (redacted), or undefined if
		 * the result would be unusable. This is what makes the Save button real: without it the API settings RPCs
		 * answer "no provider settings store" and the only way to configure a device is pushing a file over adb.
		 */
		saveSelection?(patch: Partial<HostProviderSelection>): HostProviderStatus | undefined;
		/** Cline's system prompt builder, from the core bundle (`getClineDefaultSystemPrompt`). */
		systemPrompt?(context: HostSystemPromptContext): string;
		/** Provider transport. Required on Android, where the runtime cannot open its own sockets. */
		fetch?: HostFetch;
		/** Git shadow-repo checkpoints; see `TurnConfigDeps`. */
		enableCheckpoints?: boolean;
	};
	/**
	 * The MCP runtime, built by boot.js from the core bundle (`createMcpRuntime`) with the same bridged fetch the provider
	 * calls use. Omit it and the MCP panel still answers — an empty list for reads, and a sentence explaining the missing
	 * bundle for edits — because "No handler for McpService/…" reads as a broken app rather than a limitation.
	 */
	mcp?: McpPort;
	/** Where the MCP settings file lives; shown by the RPC that stands in for "open the settings file". */
	mcpSettingsPath?: string;
	/**
	 * Called when the user finishes (or restarts) the welcome flow so the app can persist it; without this the
	 * flag dies with the JS runtime and onboarding reopens on the next launch. The other direction is
	 * `seed.welcomeViewCompleted`.
	 */
	persistWelcomeCompleted?: (completed: boolean) => void;
	/**
	 * Called when the user changes an auto-approval toggle so it survives the app being killed. The other direction
	 * is `seed.autoApprovalSettings`. Without this the bar's state resets to the shipped defaults on next launch,
	 * which looks to the user exactly like the toggle being ignored.
	 */
	persistAutoApprovalSettings?: (settings: HostAutoApprovalSettings) => void;
	/**
	 * Called when a settings-screen write changes a preference (a toggle, the Plan/Act choice, a dismissed banner,
	 * a favorited model) so it survives the app being killed. The other direction is `seed.settings`. Without this
	 * the next launch shows the shipped defaults, which reads to a user as the settings screen being ignored.
	 */
	persistSettings?: (settings: HostUserSettings) => void;
	/**
	 * Opens a URL in the device's browser. The runtime has no browser, and the reused webview asks for this from
	 * onboarding's action cards, a file path in a tool row, and the account card. Without it those RPCs answer that
	 * this build cannot open links.
	 */
	openExternal?: (url: string) => void;
	/** Puts text on the device clipboard — the copy button on a response or a code block. */
	copyToClipboard?: (text: string) => void;
	/**
	 * The SDK's provider registry, from the core bundle (`listProviderListings`). This is what the settings screen's
	 * provider picker lists; with none the list comes back empty and the device cannot be pointed at a provider.
	 */
	providerListings?: () => Promise<readonly HostProviderListing[]>;
	/**
	 * Cline account sign-in, from the core bundle: request a WorkOS device code, wait for the user to approve it in
	 * the browser, and read or drop the stored credential. `accountLoginClicked` and the auth-status stream run on
	 * this; with none, signing in answers that this build cannot and the webview stays signed out.
	 */
	clineAccount?: ClineAccountBridge;
	/**
	 * A provider's model catalog, from the core bundle (`resolveProviderModelCatalog`). Every picker on the reused page
	 * reads it through `ModelsService/resolveProviderModels`; with none that RPC answers "no catalog", which leaves
	 * ClinePass — a card grid with no manual entry — with nothing to choose.
	 */
	providerModels?: (providerId: string, options?: { forceRefresh?: boolean }) => Promise<HostProviderModels>;
	/** Cline's curated recommended / free / ClinePass lists (`clineRecommendedModels`), for the featured cards. */
	clineRecommendedModels?: () => Promise<HostClineRecommendedModels>;
	/** Whether the SDK holds credentials for a provider (`storedProviderAuth`) — `hasAccessToken` on the config panel. */
	storedProviderAuth?: (providerId: string) => HostStoredAuth;
	/**
	 * The core bundle's `createApplyPatchExecutor`, so a patch is parsed by the same engine every other Cline host uses
	 * while its reads and writes land on this workspace's execution target (`exec/patch-fs.ts`).
	 *
	 * Without it `apply_patch` is disabled by policy rather than falling through to the SDK's `node:fs` implementation —
	 * which on Android would either fail against paths it cannot open or, worse for a Termux workspace, write somewhere
	 * the user will never look. It also matters for model routing: GPT/Codex/OpenAI sessions disable `editor` in favour
	 * of `apply_patch`, so a host with neither has no file-writing tool at all.
	 */
	applyPatch?: ApplyPatchExecutorFactory;
	/**
	 * Every turn-phase transition, straight from the `TurnTracker` that decides it.
	 *
	 * Android is the only host that uses this today: it runs a foreground service while a turn is live and holds a wake
	 * lock while work is actually executing, because a minimized app otherwise loses CPU and network to Doze — and since
	 * this runtime's timers only fire when the app ticks them, a sleeping CPU does not pause a turn, it stops one.
	 *
	 * Omit it and nothing else changes: the phases still reach the webview inside state snapshots exactly as before.
	 *
	 * `notify` carries Cline's own alert preference (`AutoApprovalSettings.enableNotifications`) alongside the phase, so a
	 * host that alerts about blocked work can stay quiet for the users who turned that off. See `BootServiceHooks.onTurnState`.
	 */
	onTurnState?: (phase: TurnPhase, notify: boolean) => void;
}

export interface HostEntryPoint {
	/** Deliver a frame the WebView sent. Call only from the thread that owns the JS runtime. */
	receive(raw: string | unknown): void;
	/**
	 * Re-emit the whole state snapshot — transcript included — to every current subscriber.
	 *
	 * The repair half of the transcript-delta protocol (see `SnapshotEmitter` in `host-state.ts`):
	 * snapshots carry only changed rows after a subscriber's registration-time full emit, so a frame
	 * that never reached the page is a row change nothing will resend. The app asks for this on
	 * resume when its hidden-page frame queue had to evict ([EarlyFrameQueue] bounds), where one
	 * whole snapshot converges the page on what the store holds.
	 */
	resyncState(): void;
	/**
	 * The resume repair's stronger tier, for when the caught-up check finds the page behind the store:
	 * settle the reseed this resume started instead of racing it (a slow session-file read would let
	 * the check compare the page against a store that has not been refreshed yet), then raise the
	 * transcript fence so the page replaces its replica with exactly what the store holds — what
	 * reopening a task does, minus the reload. A reseed that appended rows already raised the fence
	 * and published wholesale; this then has nothing to do but log it.
	 */
	hardResyncState(): Promise<void>;
	/**
	 * The store's live transcript row count. The resume caught-up check compares the page's replica
	 * against this rather than against the count of the last snapshot the page applied: a repair frame
	 * that never reached the page leaves those two equal, and a check that trusts that equality
	 * answers "current" over a stale screen. A caller that gets an unusable answer must treat it as
	 * "unknown" and fall back to the snapshot count it already has.
	 */
	storeRowCount(): number;
	/** Why the last reseed answered what it answered — carried into the caught-up check's log line. */
	lastReseedVerdict(): string;
	/** True once an SDK-backed agent is attached, i.e. task RPCs will start real sessions. */
	agentAttached(): boolean;
	/** The provider the next turn will use, redacted — safe to show in a diagnostics surface. */
	providerStatus(): ReturnType<typeof providerStatus>;
	/**
	 * Debug probe (`probe=mcp`): what the MCP panel would show right now — each configured server, its transport, whether it
	 * connected, and how many tools it contributed. Header values are left out, so this is safe for Logcat.
	 */
	mcpStatus(): {
		attached: boolean;
		settingsPath?: string;
		/** The tool names a turn would receive from `extraTools()`, which is not the same list the panel renders. */
		agentToolNames: string[];
		servers: Array<{
			name: string;
			transport: string;
			state: string;
			disabled: boolean;
			toolCount: number;
			error?: string;
		}>;
	};
	/**
	 * Debug probe (`probe=writebig`): write a large file into the workspace through the same path `editor` uses, read it back
	 * byte for byte, and remove it. Resolves with a report rather than rejecting — see `exec/write-check.ts` for why only a
	 * device can answer it.
	 */
	writeCheck(sizeBytes?: number, verifyViaShim?: WriteCheckOptions["verifyViaShim"]): Promise<WriteCheckReport>;
	dispose(): Promise<void>;
}

/** The workspace the app chose, as an execution profile. Names come from the picker; kinds drive the transport. */
function defaultProfile(target: TargetDescriptor & { id?: string; name?: string }): ExecutionTargetProfile {
	const now = Date.now();
	const kind = target.kind ?? "termux";
	const profile: ExecutionTargetProfile = {
		id: target.id ?? `workspace-${kind}`,
		name: target.name ?? (kind === "termux" ? "Termux" : `${kind} workspace`),
		kind,
		workspaceRoot: target.workspaceRoot ?? "",
		createdAtMs: now,
		updatedAtMs: now,
	};
	if (target.prootDistro) {
		profile.prootDistro = target.prootDistro;
	}
	if (target.prootUser) {
		profile.prootUser = target.prootUser;
	}
	const host = target.ssh?.host?.trim();
	if (host) {
		profile.ssh = {
			host,
			...(target.ssh?.port ? { port: target.ssh.port } : {}),
			...(target.ssh?.user?.trim() ? { user: target.ssh.user.trim() } : {}),
			// Which side holds the credential decides what can move bytes (see `exec/bulk-route.ts`), so the profile
			// carries it rather than leaving every reader to re-derive it from the transport.
			...(target.ssh?.delivery ? { delivery: target.ssh.delivery } : {}),
			...(target.ssh?.connectionId ? { connectionId: target.ssh.connectionId } : {}),
		};
	}
	return profile;
}

/**
 * The prompt builder the SDK calls, with this workspace's environment attached.
 *
 * The SDK composes the context it passes and knows nothing about workspaces, so the one field describing where commands
 * run is added here, where the profile is. Without it the prompt would describe every workspace — a distro's guest, a
 * machine on the local network — as though it were the phone's own shell. The line itself comes from the environment
 * probe (`exec/environment-probe.ts`): the target's own uname and distribution name once it has reported them, the
 * profile's label until then.
 */
function systemPromptFor(
	systemPrompt: (context: HostSystemPromptContext) => string,
	probe: EnvironmentProbe,
): (context: HostSystemPromptContext) => string {
	return (context) => systemPrompt({ ...context, environment: probe.line() });
}

/**
 * Boot the host. Resolves once everything that can fail up front has succeeded: transport, RPC
 * services and (when a core factory was supplied) the SDK session client.
 */
export async function startHost(options: HostStartOptions): Promise<HostEntryPoint> {
	const log = (level: "info" | "warn" | "error", message: string): void => {
		if (options.bridge.log) {
			options.bridge.log(level, message);
			return;
		}
		(level === "error" ? console.error : level === "warn" ? console.warn : console.log)(message);
	};

	let inbound: ((raw: unknown) => void) | null = null;
	const transport: HostTransport = {
		postFrame: (frame) => {
			try {
				const json = JSON.stringify(frame);
				// An oversized frame crosses as pieces the page reassembles (frame-chunks.ts): a 26M-char
				// snapshot is a 52 MB Java String on the app's heap otherwise — the 12-25/12-26 OOMs.
				// Kotlin's own chunking (FrameDelivery) stays as the backstop.
				if (!chunkFrameForBridge(json, (wrapper) => options.bridge.postToWebView(wrapper))) {
					options.bridge.postToWebView(json);
				}
			} catch (error) {
				// A dead WebView (activity destroyed mid-flush) must not take the router down with it.
				log("warn", `[host] postToWebView failed: ${String(error)}`);
			}
		},
		onMessage: (handler) => {
			inbound = handler;
			return () => {
				if (inbound === handler) {
					inbound = null;
				}
			};
		},
	};

	// Declared above the host because the RPC layer is wired first and reads both lazily: nothing can run a tool or
	// tap a filename until boot returns, and by then the target exists — or this device has no shell, which the file
	// opener reports rather than swallowing.
	let backend: TermuxRunCommandBackend | null = null;
	/**
	 * Termux itself, with no transport in front of it: the streamed fetch script's curl writes to the app's own
	 * storage, which is inside no workspace root, so the workspace-bound backend is the wrong door for it.
	 */
	let rawFilesBackend: TermuxRunCommandBackend | null = null;
	/** Kept alongside the backend so a debug probe can write under the same root the tools do. */
	let workspaceRoot: string | null = null;
	/** The loopback transfer route for the active workspace, or null when this target has none. */
	let bulkMover: BulkMover | null = null;
	/**
	 * The same transport and bulk route as `backend`, with the workspace confinement check off: the
	 * execution target's Cline session store lives at its `$HOME`, inside no workspace root, so the
	 * confined backend refuses every path the session bridge needs with `outside_workspace`. The paths
	 * handed to this instance come from the bridge's own probe's `$HOME` and a validated session id —
	 * never from a model or a wire — and the bridge is its only consumer.
	 */
	let storeBackend: TermuxRunCommandBackend | null = null;
	/**
	 * The execution target's own Cline install, as a session source — see `agent/remote-sessions.ts`. Built once
	 * and read lazily like everything below: the store backend it runs on does not exist until boot finishes,
	 * and with no workspace the bridge's thunk answers null and every operation is a silent no-op.
	 */
	const remoteSessionBridge = createRemoteSessionBridge({
		backend: () => storeBackend,
		log: (message) => log("info", `[remote-sessions] ${message}`),
	});

	/**
	 * The workspace as the upload service sees it: `stat` and `writeBytes` through whatever transport this target uses,
	 * plus a forced bulk write for a payload too big to be worth chunking.
	 *
	 * Both routes end in the same place — `writeBytes` picks the mover itself above the direct-transfer size — so an
	 * upload cannot drift from what a patch does. A distro's bulk write runs on the **raw** Termux channel because its
	 * destination is the container's location on Termux's own filesystem; handing that script to `proot-distro login`
	 * would look for a guest path that is not there.
	 */
	function uploadTarget(): UploadTarget | null {
		const active = backend;
		if (!active) {
			return null;
		}
		const mover = bulkMover;
		// The chunked upload's move leg: a file already on the phone's disk, streamed to the workspace by whichever
		// bulk route this target carries. No in-memory fallback — a payload this size is exactly what the route
		// exists for, and `writeBytes` would page it through commands or hold it in the heap.
		const writeFromFile = mover?.writeFromFile?.bind(mover);
		return {
			stat: (path) => active.stat(path),
			writeBytes: (path, data) => active.writeBytes(path, data),
			...(mover
				? {
						bulkWrite: async (path: string, data: Uint8Array) =>
							(await mover.write(path, data)) ?? active.writeBytes(path, data),
					}
				: {}),
			...(writeFromFile
				? {
						bulkWriteFromFile: async (path: string, filePath: string, expectedBytes: number) => {
							const moved = await writeFromFile(path, filePath, expectedBytes);
							if (!moved) {
								throw new Error(`no bulk route from this device to ${path} for a file of ${expectedBytes} bytes`);
							}
							return moved;
						},
					}
				: {}),
		};
	}

	const host: AndroidHost = createAndroidHost({
		transport,
		seed: options.seed ?? {},
		logger: { warn: (message) => log("warn", message) },
		// Provider settings the webview can edit. `selection` is the same thunk the turn config reads, so what the
		// panel shows and what the next turn uses cannot drift apart.
		...(options.provider?.saveSelection
			? {
					providerSettings: {
						save: (patch: Partial<HostProviderSelection>) => options.provider?.saveSelection?.(patch),
						current: () => options.provider?.selection() ?? undefined,
						// Listing models means calling the endpoint with its own credential, and only the
						// app's bridge can open a socket here.
						...(options.provider.fetch ? { fetch: options.provider.fetch } : {}),
					},
				}
			: {}),
		// Write-through for "the user finished the welcome flow". The seed carries it in; this carries it out.
		...(options.persistWelcomeCompleted ? { persistWelcomeCompleted: options.persistWelcomeCompleted } : {}),
		// And the same round trip for auto-approval: `seed.autoApprovalSettings` in, this out.
		...(options.persistAutoApprovalSettings
			? { persistAutoApprovalSettings: options.persistAutoApprovalSettings }
			: {}),
		// And the same round trip for every other preference: `seed.settings` in, this out.
		...(options.persistSettings ? { persistSettings: options.persistSettings } : {}),
		// The two things only the app can do, handed to the RPCs that ask for them.
		...(options.openExternal ? { openExternal: options.openExternal } : {}),
		...(options.copyToClipboard ? { copyToClipboard: options.copyToClipboard } : {}),
		// A tapped filename: stream its bytes to one copy in the app's private storage — over a loopback slot for a
		// Termux or distro workspace, over a streaming sftp fetch for a remote one — then close the session, which is
		// what raises Android's default app for the type. Nothing about the workspace's location survives the transfer,
		// and no ceiling sits between a tap and a viewer: the bytes go to disk as they arrive.
		openFile: async (absolutePath: string): Promise<void> => {
			const active = backend;
			if (!active) {
				throw new Error(
					`Cannot open ${absolutePath}: this host has no execution target, and files live on the target rather than in the app.`,
				);
			}
			const streams = options.bridge.attachmentStreams;
			if (!streams) {
				throw new Error(`Cannot open ${absolutePath}: this app build has no viewer hand-off.`);
			}
			const fileName = absolutePath.split("/").pop() || absolutePath;
			const sessionId = `att-${Date.now()}-${++attachmentSessionCounter}`;
			const began = parseSessionJson(streams.begin(sessionId, fileName, mimeForFileName(fileName), 0));
			if (!began.dest) {
				streams.abort(sessionId);
				throw new Error(began.error ?? `Could not open ${fileName}`);
			}
			try {
				if (active.profile.kind === "ssh") {
					// A remote machine cannot dial the phone's loopback, so the app's own ssh session streams it.
					const sftp = options.sftp;
					if (!sftp?.fetch) {
						throw new Error(`Cannot open ${absolutePath}: this build has no streaming sftp fetch.`);
					}
					await sftp.fetch(absolutePath, began.dest, fileName);
				} else {
					const raw = rawFilesBackend;
					const sink = parseSinkJson(streams.sink(began.dest));
					if (!raw || !sink.slot) {
						throw new Error(
							sink.error ?? `Cannot open ${absolutePath}: this build has no loopback transfer server.`,
						);
					}
					// A distro's guest path means nothing outside its container; the script runs in raw Termux.
					const source = bulkDestination(active.profile, absolutePath) ?? absolutePath;
					const result = await raw.exec({
						command: bulkFetchScript(sink.slot, source),
						timeoutMs: FETCH_TIMEOUT_MS,
					});
					const frame = parseFrame(result.stdout);
					if (!frame || frame.kind === "error") {
						throw new Error(
							transferFailureSentence(
								frame?.kind === "error" ? frame.fields[0] : undefined,
								`Fetching ${absolutePath}`,
							),
						);
					}
				}
				const error = streams.end(sessionId);
				if (error) {
					throw new Error(error);
				}
			} catch (error) {
				streams.abort(sessionId);
				throw error;
			}
		},
		// An image tap arrives as base64 the page already holds; cut it on 4-char boundaries and push it in, ending at
		// the same door a filename does — without a second encode of bytes the page already encoded once.
		openImageData: async (fileName: string, mime: string, base64: string): Promise<void> => {
			const streams = options.bridge.attachmentStreams;
			if (!streams) {
				throw new Error("This build cannot open images: the app build has no viewer hand-off.");
			}
			const sessionId = `att-${Date.now()}-${++attachmentSessionCounter}`;
			// The decoded length is the total for the whole hand-off: the app counts bytes landed against it and
			// frames the percentage, which is what the page's bar reads. Base64 groups are independent 4-char
			// blocks, so the padding only ever sits at the very end.
			const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
			const totalBytes = (base64.length / 4) * 3 - padding;
			const began = parseSessionJson(streams.begin(sessionId, fileName, mime, totalBytes));
			if (!began.dest) {
				streams.abort(sessionId);
				throw new Error(began.error ?? `Could not open ${fileName}`);
			}
			try {
				for (let offset = 0; offset < base64.length; offset += IMAGE_CHUNK_CHARS) {
					const error = streams.push(sessionId, base64.slice(offset, offset + IMAGE_CHUNK_CHARS));
					if (error) {
						throw new Error(error);
					}
				}
				const error = streams.end(sessionId);
				if (error) {
					throw new Error(error);
				}
			} catch (error) {
				streams.abort(sessionId);
				throw error;
			}
		},
		// The `@` menu in the chat input lists this workspace through the same transport every tool call uses, so a
		// mention resolves to a path the tools can actually open. Read lazily: the router exists before a workspace
		// does, and until one is attached the menu says there is nothing to search rather than showing an empty tree.
		workspaceListing: { target: () => backend, workspaceRoot: () => workspaceRoot ?? "" },
		// The `+` button's picker writes through the same transport, into `<workspace>/.cline/uploads`, so a file the
		// user attached is readable by every tool exactly like one that was already in the project. Big picks go over
		// loopback rather than chunking — see `uploadTarget` — and the chunked spelling's slices accumulate through
		// the same attachment-stream store the image opens use, so the move leg starts from a phone path.
		uploads: {
			target: () => uploadTarget(),
			streams: () => options.bridge.attachmentStreams,
			workspaceRoot: () => workspaceRoot ?? "",
		},
		// The execution target's own Cline install, as a session source: the history list merges its sessions in,
		// opening one copies it to this device, and a settled turn mirrors this device's copy back. Always supplied —
		// with no workspace attached the bridge's backend thunk answers null and every operation is a no-op.
		remoteSessions: () => remoteSessionBridge,
		// The provider picker's list. Supplied only when the core bundle carries the SDK registry.
		...(options.providerListings ? { providerListings: options.providerListings } : {}),
		// Cline sign-in, same arrangement: only the core bundle has the WorkOS client and the credential file.
		...(options.clineAccount ? { clineAccount: options.clineAccount } : {}),
		// The model catalogs and the stored-credential probe also come from the core bundle; without them the pickers
		// answer "no catalog" and `readProviderConfig` can only ever report "not signed in".
		...(options.providerModels ? { providerModels: options.providerModels } : {}),
		...(options.clineRecommendedModels ? { clineRecommendedModels: options.clineRecommendedModels } : {}),
		...(options.storedProviderAuth ? { storedProviderAuth: options.storedProviderAuth } : {}),
		// Turn phases go straight to the tracker that decides them; Android is the only host that listens.
		...(options.onTurnState ? { onTurnState: options.onTurnState } : {}),
		// The wind-down flags port rides through to the boot services so a sign-in re-polls the
		// flags for the account, the way the extension does (`FeatureFlagsService.poll(userId)`).
		...(options.clineProviderFlags ? { clineProviderFlags: options.clineProviderFlags } : {}),
	});

	// The MCP panel is registered whether or not a runtime came with this build: reads answer an empty list, and edits
	// explain what is missing. Leaving the service unregistered would make every request from that screen read as
	// "No handler for McpService/…", which looks like a broken app rather than an unsupported feature.
	registerMcpService(host.router, {
		...(options.mcp ? { port: options.mcp } : {}),
		log: (message) => log("info", message),
		...(options.mcpSettingsPath ? { settingsPath: () => options.mcpSettingsPath as string } : {}),
	});

	/**
	 * The catalog browser in the same screen, over the same port. Browsing is only HTTP — which is why it works here at
	 * all, and why it is served even when no runtime attached (the list then comes back empty rather than erroring).
	 * Installing needs the port, so that RPC explains the missing bundle instead of failing on a null.
	 */
	registerMarketplaceService(host.router, {
		...(options.mcp ? { port: options.mcp } : {}),
		log: (message) => log("info", message),
		...(options.provider?.fetch ? { fetch: options.provider.fetch } : {}),
	});

	// Resolve the transport before anything else about the target: a workspace that names a kind it cannot run (a proot
	// workspace with no distro, an SSH one with no host) must not half-boot with a backend that fails on every call.
	// Logging here and leaving the device with no execution target is what makes the next error say "no agent client
	// attached" instead of something that reads like a broken tool.
	let targetTransport: TargetTransport | undefined;
	if (options.shell && options.target) {
		try {
			targetTransport = createTargetTransport(options.target);
		} catch (error) {
			log("warn", `[host] the selected workspace cannot be used: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	if (options.shell && options.target && targetTransport) {
		const profile = defaultProfile(options.target);
		const termuxChannel = createTermuxChannel(options.shell);
		workspaceRoot = profile.workspaceRoot;
		// Bare Termux, no transport in front of it: a bulk transfer addresses a distro's container path, which means
		// nothing once you are inside the chroot.
		const rawTermux = new TermuxRunCommandBackend({ profile, channel: termuxChannel });
		// The same raw door the bulk route runs on: a streamed fetch's curl writes to the app's own storage, which is
		// inside no workspace root, and a distro's guest path means nothing once you are inside its chroot.
		rawFilesBackend = rawTermux;
		const targetChannel = createTargetChannel(termuxChannel, targetTransport, {
			// An ssh command that could not be delivered even after the transport's retries is a lost
			// connection, not a command failure: hand it to the agent so the turn stops with a retryable
			// error instead of the model stepping over a dead target. Before the agent is attached there is
			// no turn to stop, and the failure stays the ordinary tool result it already is.
			onConnectionLost: (detail) => {
				const agent = host.bridge.currentAgent();
				if (agent?.reportTargetConnectionLost) {
					agent.reportTargetConnectionLost(detail);
				} else {
					log("warn", `[host] connection to the workspace was lost and no agent was attached to stop: ${detail}`);
				}
			},
		});
		/**
		 * The workspace transport with no bulk route of its own: the runner a mover uses to finish its work. An SFTP write
		 * stages bytes on the server and then needs one command there to check and rename them; handing that back through
		 * the real backend would re-enter the mover, so it comes to this instance instead.
		 */
		const targetRunner = new TermuxRunCommandBackend({ profile, channel: targetChannel });
		/**
		 * The bulk route for this workspace: loopback slots for Termux and its distros, SFTP for a machine reached
		 * through this app's own ssh session, or null when neither is available (see `exec/bulk-route.ts`).
		 *
		 * One mover, consulted by every read and write above the direct-transfer size — patching a file, reading one
		 * through the fs shim, saving an attachment. A target it cannot serve keeps the chunked path because that is its
		 * only route, not a consolation prize after a failure.
		 */
		bulkMover = createBulkMover({
			profile,
			...(options.transfer ? { transfer: options.transfer } : {}),
			...(options.sftp ? { sftp: options.sftp } : {}),
			rawExec: (request) => rawTermux.exec(request),
			targetExec: (request) => targetRunner.exec(request),
			log: (message) => log("info", `[transfer] ${message}`),
		});
		backend = new TermuxRunCommandBackend({
			profile,
			channel: targetChannel,
			...(bulkMover ? { bulk: bulkMover } : {}),
		});
		// The session store's door — see the declaration above: same transport and bulk route, confinement off.
		storeBackend = new TermuxRunCommandBackend({
			profile,
			channel: targetChannel,
			enforceWorkspace: false,
			...(bulkMover ? { bulk: bulkMover } : {}),
		});
		log("info", `[host] workspace "${profile.name}": commands run via ${targetTransport.describe()}`);
		// Said once per workspace, because "why did that 3 MB attachment take forty seconds?" is otherwise unanswerable
		// from Logcat: the route decides the cost, and only this line says which one was in force.
		log("info", `[transfer] large files move by ${describeBulkRoute(profile, bulkMover)}`);
		// One read-only probe per workspace, feeding the prompt's Environment line: the profile names the
		// target, but only the target itself can say its kernel and distribution. Fire-and-forget — the
		// system prompt is composed synchronously at session start, so a probe that has not landed leaves
		// the line label-only and the next session picks the facts up.
		const environmentProbe = createEnvironmentProbe({
			backend,
			profile,
			log: (message) => log("info", message),
		});
		environmentProbe.start();
		const executors = {
			...createRemoteToolExecutors(backend, {
				// `fetch_web_content` needs the app's HTTP bridge; without it the tool is disabled by policy
				// rather than falling through to the SDK's built-in, whose global fetch never settles here.
				...(options.provider?.fetch
					? {
							webFetch: createHostWebFetchExecutor({
								fetch: options.provider.fetch,
							}),
						}
					: {}),
				// What the model was told when a tool did not work. These results are returned as text rather than thrown,
				// so before this a turn could hit a failing tool, work around it, and leave no trace in Logcat — "why did
				// `editor` fail on this workspace?" was only answerable by asking the model, which had already moved on.
				log: (message) => log(message.includes(" failed:") ? "warn" : "info", `[tools] ${message}`),
			}),
			// The patch engine lives in the core bundle (`@cline/core` is external here); the filesystem it patches lives
			// here. Handing one to the other is what makes `apply_patch` real on a device whose workspace this process
			// cannot open — and it is the only writer a GPT/Codex session gets, since routing turns `editor` off for them.
			...(options.applyPatch
				? {
						applyPatch: options.applyPatch(
							createTargetPatchFileSystem(backend, {
								log: (message) => log("info", `[tools] ${message}`),
							}),
						),
					}
				: {}),
		};
		// Worth a line in Logcat: with no engine from the core bundle the tool is disabled by policy, and a GPT/Codex
		// session — whose routing turns `editor` off in favour of this one — then has no way to write a file at all.
		if (!options.applyPatch) {
			log("warn", "[tools] no apply_patch engine from the core bundle; apply_patch stays disabled by policy");
		}

		if (options.newCore) {
			// Provider config is resolved per turn, but log it now: an unconfigured device otherwise
			// fails at the first message with an SDK error that says nothing about missing settings.
			const turnConfig =
				options.buildConfig ??
				(options.provider
					? buildTurnConfig({
							selection: options.provider.selection,
							workspaceRoot: profile.workspaceRoot,
							...(options.provider.systemPrompt
								? { systemPrompt: systemPromptFor(options.provider.systemPrompt, environmentProbe) }
								: {}),
							...(options.provider.fetch ? { fetch: options.provider.fetch } : {}),
							// The composer's Plan/Act toggle (and the settings panel's Mode row) write host state;
							// the turn config reads it per start, so the selected mode reaches the system prompt,
							// the runtime's tool preset and plan-mode guard, and the `<user_input mode="…">` stamp.
							// It used to be a boot-time option that no caller passed — every session ran act no
							// matter what the composer showed, which read as "plan mode does nothing".
							mode: () => host.bridge.store.get().mode,
							...(options.provider.enableCheckpoints === undefined
								? {}
								: { enableCheckpoints: options.provider.enableCheckpoints }),
							// Auto-compaction, read from the settings bag on every turn. Both keys are already
							// persisted (`PERSISTED_STATE_KEYS`) and written by the settings panel's
							// `updateSettings`; nothing used to carry them into the session config, so the SDK
							// built no compaction pipeline and a long conversation died on the provider's
							// context limit with "there is no conversation history to compact".
							//
							// Read per turn, but only a (re)started session consumes it: a new task or a resumed
							// history task builds its config here, while follow-ups on a live conversation reuse the
							// session prepareTurn snapshotted at its start — the same boundary the desktop's per-task
							// session factory has. A toggle therefore lands on the next task, not mid-conversation.
							compaction: () => {
								const state = host.bridge.store.get();
								return {
									// Defaulted on, matching the seed: a device that never opened the settings
									// panel still gets its context protected.
									enabled: state.useAutoCondense !== false,
								// Agentic unless the user explicitly chose Basic — the SDK's and the desktop's
								// default too (`readCompactionStrategyGlobally()` falls back to "agentic", and the
								// settings panel shows Agentic for an unset key). Mapping everything that is not
								// exactly "agentic" to "basic" here once shipped the lossy deterministic fold as
								// the default: it drops tool results and all but the three newest assistant
								// answers, so a long session forgets its own work and repeats it.
								strategy: state.compactionStrategy === "basic" ? "basic" : "agentic",
								};
							},
							// MCP tools, read from the runtime's cache at turn time — a server that connected after boot
							// therefore contributes to the next message instead of needing a restart.
							...(options.mcp ? { extraTools: () => (options.mcp as McpPort).extraTools() } : {}),
							// ...and the SDK must not open a second client for the same settings file: its own loader has no
							// bridged fetch, so on this runtime it can only stall until that server's timeout expires.
							...(options.mcp ? { disableSettingsMcp: true } : {}),
						})
					: undefined);
			if (options.provider) {
				log("info", `[host] turns use provider ${JSON.stringify(providerStatus(options.provider.selection()))}`);
			} else if (!turnConfig) {
				log("warn", "[host] no provider configured and no buildConfig; the first task will report it");
			}

			await createAndroidAgent({
				newCore: options.newCore,
				bridge: host.bridge,
				executors,
				// Attached files are read back through the same transport every tool uses, resolved against
				// the workspace root — the SDK default would stat them against the Javet process's cwd,
				// which is `/` on Android and has never held anything of the user's. Both read lazily: the
				// target and root change as workspaces attach and switch.
				userFileContentLoader: createUserFileLoader({
					target: () => backend,
					workspaceRoot: () => workspaceRoot ?? "",
				}),
				buildConfig: turnConfig ?? (() => ({})),
				// Manual `/compact` through the same core bundle the turns come from; without it the
				// RPC answers the desktop's "not supported" info row instead of compacting.
				...(options.manualCompaction ? { manualCompaction: options.manualCompaction } : {}),
			// The wind-down gate: a refusal reads as the extension's blocked-start row (prompt +
			// guidance sentence), never a session that quietly failed. Without the port every start
			// runs ungated, exactly as builds before the retirement did.
			...(options.clineProviderFlags ? { clineProviderGate: options.clineProviderFlags.checkGate } : {}),
				// The first turn waits up to 2.5s for boot's MCP connects so its session is not built from a tool cache that is
				// still empty; later turns return at once, and an unreachable server costs one capped wait instead of slowing
				// every message. Measured on device: a reachable server settles well inside this (initialize→tools/list ≈ 0.7s).
				...(options.mcp
					? {
							beforeStart: async () => {
								const mcp = options.mcp as McpPort;
								await Promise.resolve(mcp.waitForInitialConnect?.(2_500)).catch(() => undefined);
								// ...then whatever the file gained since boot, stdio included: a local server added from the form
								// starts here rather than at launch, so its tools are in this message. Capped, and a server
								// that will not start is left alone for a minute afterwards.
								await Promise.resolve(mcp.verifyBeforeTurn?.(5_000)).catch(() => undefined);
							},
						}
					: {}),
				log: (message) => log("info", message),
			});
			log("info", "[host] SDK agent attached; task RPCs will start real sessions");
		} else {
			log(
				"warn",
				"[host] execution target configured but no SDK core factory; tasks fail with 'no agent client attached'",
			);
		}
	} else if (options.newCore) {
		log(
			"warn",
			"[host] SDK core factory supplied without an execution target; ignoring it (tools would have nowhere to run)",
		);
	}

	// The wind-down stage rides every state frame from the first one: the persistent flag cache
	// seeds it synchronously — an offline launch still shows the last known stage, and the
	// onboarding/retirement UI derives from it immediately — while the refresh that follows lands
	// the fresh value a moment later. The same two beats the desktop sidecar's snapshot gives the
	// webview, over the same "keep the last known flags when a fetch fails" semantics.
	if (options.clineProviderFlags) {
		const flags = options.clineProviderFlags;
		host.bridge.store.patch({ clineProviderStage: flags.getStage() });
		void flags
			.refresh()
			.then((stage) => host.bridge.store.patch({ clineProviderStage: stage }))
			.catch((error) => log("warn", `[flags] refresh failed: ${String(error)}`));
	}

	// The reseed the current resume started, tracked so the repair ([hardResyncState] below) can
	// await it instead of racing it: the caught-up check compares the page against the store this
	// read refreshes, so against a store the reseed has not landed on yet it answers "current" and
	// stops repairing. Replaced on every resume; a resolved promise between resumes is harmless.
	let resumeReseed: Promise<boolean> | null = null;

	/**
	 * The reseed with its retry. A resume's first read can answer "nothing missing" too early — the
	 * runtime's persist still landing, the execution bridge still coming back from doze — and a
	 * too-early negative is indistinguishable from a healthy store, which is how a stale tail survived
	 * every earlier repair on device. Re-ask once after a beat before any caller is allowed to trust
	 * the negative; a success ends the chain immediately.
	 */
	const runReseedWithRetry = async (attempt: number): Promise<boolean> => {
		const appended = await host.bridge.history.reseedOpenTranscriptIfStale().catch((error) => {
			log("warn", `[history] the resume reseed failed: ${String(error)}`);
			return false;
		});
		// Only a negative a later read could still change deserves the wait: `skipped` means there is
		// nothing to reseed from (no open session, a live turn) and retrying would just spend the delay.
		// A `nothing-missing` that a too-early or flaky read produced is the stale tail this retry exists
		// for — and the late-persist shape (device logcat 2026-12-24: turn idle 13:36:44.85, the resume
		// reads at 13:36:51-56 found neither the store nor the session holding the reply, it was there
		// by 13:37:01, and only the user's reopen converged the screen) is exactly a `nothing-missing`
		// over a tail that settled seconds ago, so re-ask while [HistoryService.lastReseedTailRecent]
		// says the session can still grow, on a widening backoff. A failed read re-asks too. An old tail
		// means nothing will land later and the extra read is waste.
		const verdict = host.bridge.history.lastReseedVerdict;
		const worthReasking =
			verdict === "failed" || (verdict === "nothing-missing" && host.bridge.history.lastReseedTailRecent);
		if (!appended && verdict !== "skipped" && attempt < 3 && worthReasking) {
			await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 2500 : attempt === 1 ? 7500 : 20000));
			return runReseedWithRetry(attempt + 1);
		}
		return appended;
	};

	return {
		receive: (raw) => {
			if (!inbound) {
				log("warn", "[host] frame arrived before the host finished starting; dropping it");
				return;
			}
			inbound(raw);
		},
		resyncState: () => {
			// The store is a cache of the runtime's session file, and a turn that settled while the page
			// was hidden can leave the cache behind (the phone logcat of 2026-12-17 00:40: the store's
			// whole transcript ended at the compaction divider while the session file held the reply).
			// Reseed first, resync after: when the two differ, the reseed's own publish lands after this
			// resync and supersedes it, which is what makes the screen converge on resume the way
			// reopening a task does — without the user reopening anything. Gated inside (live turn, no
			// open session, or a store that already matches the session file publish nothing).
			//
			// The reseed is tracked, not just fired: the repair ([hardResyncState] below) awaits it
			// instead of racing it, because the app's caught-up check compares the page against the
			// store this read refreshes.
			resumeReseed = runReseedWithRetry(0);
			// The store re-emits to every live subscriber; the frames leave through the same bridge
			// path a patch would take, so ordering against in-flight frames is the normal one.
			host.bridge.store.resyncFullTranscript();
		},
		hardResyncState: async () => {
			// Settle the reseed this resume started. When it appended rows it already raised the fence
			// and published wholesale (its `beginTranscript`), so the page converges on its own and a
			// second bump would only cost a redundant render. When it found nothing — or could not run
			// — raise the fence here so the page replaces its replica with exactly what the store
			// holds: the emitter ships the whole transcript when the epoch moves (`SnapshotEmitter`),
			// and the page's reducer replaces on a new epoch (`resetTo`). That is the convergence of
			// reopening a task, without reloading the page — draft, view, scroll and expanded rows
			// survive. A fresh reseed runs when none is in flight; the first resync always starts one,
			// and this covers the path that reaches here after a rebuild replaced the page in between.
			const appended = resumeReseed ? await resumeReseed : await runReseedWithRetry(0);
			if (appended) {
				log("info", "[resume] hard resync: the reseed already replaced the transcript; leaving the fence where it landed");
				return;
			}
			// A negative answer is not proof the store is right: the first read can race a persist that is
			// still landing or a bridge still coming back from doze, and "nothing missing" from a too-early
			// read is indistinguishable from a healthy store. Take one more fresh read before replacing the
			// page with what the store holds — if it appends, its fence bump converges the page on its own.
			const fresh = await runReseedWithRetry(0);
			if (fresh) {
				log(
					"info",
					"[resume] hard resync: a fresh reseed read appended rows the first missed; the fence bump converges the page",
				);
				return;
			}
			const epoch = host.bridge.store.beginTranscript({});
			log("info", `[resume] hard resync: replaced the page transcript wholesale at epoch ${epoch}`);
		},
		agentAttached: () => host.bridge.currentAgent() !== null,
		// Read-only diagnostics for the app's resume caught-up check (MainActivity.verifyPageCaughtUp):
		// the store's live row count, and why the last reseed answered what it answered. The check needs
		// the store's truth, not the count of the last snapshot the page applied — a repair frame that
		// never reached the page leaves those two equal and the check blind.
		storeRowCount: () => ((host.bridge.store.get().clineMessages ?? []) as unknown[]).length,
		lastReseedVerdict: () => host.bridge.history.lastReseedVerdict,
		providerStatus: () => providerStatus(options.provider?.selection()),
		mcpStatus: () => ({
			attached: options.mcp !== undefined,
			...(options.mcpSettingsPath ? { settingsPath: options.mcpSettingsPath } : {}),
			// What a turn would actually contribute. The panel's per-server list and this cache are built by different calls, so
			// a server can show two tools here and still hand the session nothing — a difference that is otherwise invisible
			// unless the model happens to say which tools it was given.
			agentToolNames: (options.mcp?.extraTools() ?? []).map((tool) => {
				const name = (tool as { name?: unknown } | undefined)?.name;
				return typeof name === "string" ? name : "?";
			}),
			servers: (options.mcp?.servers() ?? []).map((server) => ({
				name: server.name,
				transport: server.transport,
				state: server.state,
				disabled: server.disabled,
				toolCount: server.tools.length,
				...(server.error ? { error: server.error } : {}),
			})),
		}),
		/**
		 * Debug probe: write a large file into the workspace through the same path `editor` uses, then read it back byte for
		 * byte. Asked for from logcat as `probe=writebig` (see `ClineHostEngine`); see `exec/write-check.ts` for why only a
		 * device can answer it — the chunking, dash parsing and argv ceiling that could break it are all Termux-side.
		 */
		writeCheck: (sizeBytes?: number, verifyViaShim?: WriteCheckOptions["verifyViaShim"]) =>
			runWriteCheck(backend, workspaceRoot, { sizeBytes, ...(verifyViaShim ? { verifyViaShim } : {}) }),
		dispose: async () => {
			// Say the turn is over before anything else goes quiet. The app's keep-alive (foreground service, wake lock)
			// ends on a phase change, and a runtime torn down mid-turn never reports one on its own — without this the
			// notification would go on claiming work that stopped with the isolate.
			try {
				options.onTurnState?.("idle", false);
			} catch (error) {
				log("warn", `[host] reporting the final turn phase failed: ${String(error)}`);
			}
			// MCP first: closing a connection can report a state change, and it is better delivered to a router that still
			// exists than dropped on the way out. The runtime clears its own listeners before disconnecting.
			try {
				await options.mcp?.dispose();
			} catch (error) {
				log("warn", `[mcp] dispose failed: ${String(error)}`);
			}
			await host.dispose();
			for (const target of [backend, rawFilesBackend]) {
				if (!target) {
					continue;
				}
				try {
					await target.dispose();
				} catch (error) {
					log("warn", `[host] execution target dispose failed: ${String(error)}`);
				}
			}
		},
	};
}
