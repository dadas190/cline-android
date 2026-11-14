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
 * - tool execution is injected as a `TermuxRunCommandBridge` implemented in Kotlin over the
 *   `com.termux.RUN_COMMAND` intent, so no shell code lives in JS;
 * - the SDK core is injected as a factory rather than imported, so this package builds and tests without
 *   the SDK's dependency tree. Until a core bundle is staged on the device the app runs with UI and tools
 *   wired but no agent, and task RPCs answer with a clear "no agent client attached". This is not blocked on
 *   native SQLite: the SDK's local backend falls back to file-backed session storage when `node:sqlite` is
 *   missing, which is Javet's case.
 */

import { createAndroidHost, type AndroidHost, type HostTransport } from "./host";
import type { HostStateSeed } from "./rpc/host-state";
import type { CoreCreateOptions } from "./agent/core-factory";
import { createAndroidAgent } from "./agent/core-factory";
import type { ClineCoreLike } from "./agent/cline-core-adapter";
import { createRemoteToolExecutors } from "./exec/tool-executors";
import { createTermuxChannel, type TermuxRunCommandBridge } from "./exec/channel";
import { TermuxRunCommandBackend } from "./exec/termux";
import type { ExecutionTargetKind, ExecutionTargetProfile } from "./exec/types";

/** What Kotlin provides: a way to reach the WebView and Logcat. */
export interface NativeBridge {
	/** One JSON-serialized host frame, ready for `webView.evaluateJavascript`. */
	postToWebView(json: string): void;
	/** Optional Logcat sink; without it, logs go to the runtime's captured console. */
	log?(level: "info" | "warn" | "error", message: string): void;
}

export interface HostStartOptions {
	bridge: NativeBridge;
	/** Version, platform id and workspace root shown to / used by the reused webview. */
	seed?: HostStateSeed;
	/** Kotlin's Termux RUN_COMMAND bridge; omit for a host with no shell access. */
	shell?: TermuxRunCommandBridge;
	/** Where commands run. Only meaningful together with `shell`. */
	target?: { id?: string; name?: string; kind?: ExecutionTargetKind; workspaceRoot: string };
	/**
	 * `ClineCore.create` from the SDK bundle Kotlin loads separately. Supplying it is what turns
	 * task RPCs from a clear error into a real agent turn.
	 */
	newCore?: (options: CoreCreateOptions) => Promise<ClineCoreLike>;
	/** Provider / model selection for each turn, read from app settings. */
	buildConfig?: (userMessage?: string) => Record<string, unknown>;
}

export interface HostEntryPoint {
	/** Deliver a frame the WebView sent. Call only from the thread that owns the JS runtime. */
	receive(raw: string | unknown): void;
	/** True once an SDK-backed agent is attached, i.e. task RPCs will start real sessions. */
	agentAttached(): boolean;
	dispose(): Promise<void>;
}

function defaultProfile(target: {
	id?: string;
	name?: string;
	kind?: ExecutionTargetKind;
	workspaceRoot: string;
}): ExecutionTargetProfile {
	const now = Date.now();
	return {
		id: target.id ?? "termux-default",
		name: target.name ?? "Termux",
		kind: target.kind ?? "termux",
		workspaceRoot: target.workspaceRoot,
		createdAtMs: now,
		updatedAtMs: now,
	};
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
				options.bridge.postToWebView(JSON.stringify(frame));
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

	const host: AndroidHost = createAndroidHost({
		transport,
		seed: options.seed ?? {},
		logger: { warn: (message) => log("warn", message) },
	});

	let backend: TermuxRunCommandBackend | null = null;
	if (options.shell && options.target) {
		const profile = defaultProfile(options.target);
		backend = new TermuxRunCommandBackend({ profile, channel: createTermuxChannel(options.shell) });
		const executors = createRemoteToolExecutors(backend);

		if (options.newCore) {
			await createAndroidAgent({
				newCore: options.newCore,
				bridge: host.bridge,
				executors,
				buildConfig: options.buildConfig ?? (() => ({})),
				log: (message) => log("info", message),
			});
			log("info", "[host] SDK agent attached; task RPCs will start real sessions");
		} else {
			log("warn", "[host] execution target configured but no SDK core factory; tasks fail with 'no agent client attached'");
		}
	} else if (options.newCore) {
		log("warn", "[host] SDK core factory supplied without an execution target; ignoring it (tools would have nowhere to run)");
	}

	return {
		receive: (raw) => {
			if (!inbound) {
				log("warn", "[host] frame arrived before the host finished starting; dropping it");
				return;
			}
			inbound(raw);
		},
		agentAttached: () => host.bridge.currentAgent() !== null,
		dispose: async () => {
			await host.dispose();
			try {
				await backend?.dispose();
			} catch (error) {
				log("warn", `[host] execution target dispose failed: ${String(error)}`);
			}
		},
	};
}

