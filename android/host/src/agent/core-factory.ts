/**
 * Composition helpers that turn a booted host bridge into a live SDK-backed agent.
 *
 * Why this is its own module: `cline-core-adapter.ts` deliberately knows nothing about how
 * `ClineCore` is constructed, and the Kotlin/Javet layer must not hand-assemble those options —
 * two mistakes are silent and severe:
 *
 * - Omitting `capabilities.requestToolApproval` means the SDK runs every tool with nobody gating
 *   it, or blocks forever waiting for a handler that never answers.
 * - `ToolPolicy.autoApprove` defaults to **true** in `@cline/shared`, so an unset `toolPolicies`
 *   lets the model edit files and run shell commands on a phone with no prompt at all.
 *
 * Nothing here imports `@cline/core`: `createAndroidAgent` receives the constructor as a value, so
 * this package still builds and tests where the SDK is not built. Assignability to the real
 * `ClineCoreOptions` is proven by `core-factory-conformance.ts`, which
 * `scripts/check-sdk-conformance.ts` typechecks against the built SDK.
 */

import type { RemoteToolExecutors } from "../exec/tool-executors";
import type { AgentClient, AgentEvent, ClineProviderGatePort } from "./agent-client";
import type { AskCoordinator, HostToolApprovalRequest, HostToolApprovalResult } from "./approvals";
import { createClineCoreAgent, type ClineCoreLike, type ManualCompactionPort } from "./cline-core-adapter";
import type { HostClineMessage } from "./display-mapping";
import type { HostStateStore } from "../rpc/host-state";
import type { TurnTracker } from "./turn-tracker";

/** A normalized host event (`task_aborted`, `turn_complete`, ...), never a raw SDK envelope. */
export type HostEventListener = (event: AgentEvent) => void;

/** Structural mirror of `ToolPolicy` from `@cline/shared`. */
export interface HostToolPolicy {
	enabled?: boolean;
	autoApprove?: boolean;
}

/**
 * Nothing is auto-approved here on purpose.
 *
 * The AutoApproveBar's toggles (Read / Edit / Commands / Web Fetch / MCP) are what decide whether a call
 * prompts, and they can change mid-conversation — `toolPolicies` are read once at session start, so any
 * allowlist baked in here would both override the user's choice and go stale when they flip it. Every
 * tool therefore resolves to `{ autoApprove: false }` below, which makes the SDK ask this host, and
 * `isToolAutoApproved` answers from live settings (`agent/auto-approve.ts`, mirroring
 * `shouldAutoApproveTool` in `apps/vscode/src/sdk/SdkController.ts`).
 */

/**
 * Tools the SDK registers but this host cannot honour, whatever executor it spreads in.
 *
 * The SDK builds executors as `{ ...createDefaultExecutors(), ...(host overrides ?? {}) }`
 * (`sdk/packages/core/src/extensions/tools/index.ts:217`), so **any tool the host does not implement gets the desktop
 * implementation rather than nothing** — which is how a tool left out by omission becomes dangerous instead of absent.
 * This list is the place to put one, because `enabled: false` is not merely a refusal at call time: the SDK filters
 * disabled tools out of the list handed to the model (`filterToolsByPolicies` in
 * `sdk/packages/core/src/runtime/orchestration/runtime-builder.ts`), so the model never reaches for something this host
 * would only fake.
 *
 * It is empty now that `apply_patch` has a target-backed implementation (`exec/patch-fs.ts`): the engine takes an
 * injectable filesystem — `PatchFileSystem` in `sdk/packages/core/src/extensions/tools/executors/apply-patch.ts` — so a
 * patch is parsed by the same code every other Cline host uses while its bytes move through Termux or SSH. Leaving it off
 * was never neutral: model routing disables `editor` for GPT/Codex/OpenAI models in favour of this very tool
 * (`model-tool-routing.ts`), so a host without it has no file-writing tool at all for those models. A tool whose executor
 * depends on an optional port is disabled from `buildAndroidToolPolicies`, where "was the port supplied?" is known.
 */
export const UNSUPPORTED_TOOLS: readonly string[] = [];

/**
 * Android tool policies. The wildcard comes first on purpose: `autoApprove` defaults to true in the
 * SDK, so an allowlist alone would silently auto-approve any tool added later. `"*"` is the same
 * wildcard the SDK's own callers use (see `sdk/packages/core/src/cloud/controller.ts`).
 */
export function buildAndroidToolPolicies(
	options: { webFetch?: boolean; applyPatch?: boolean } = {},
): Record<string, HostToolPolicy> {
	const policies: Record<string, HostToolPolicy> = { "*": { autoApprove: false } };
	// Without a bridged executor the SDK's own `fetch_web_content` would run, and its global fetch never
	// settles here — a 30 s stall and then a failure, every time. Better an absent tool than a fake one.
	if (!options.webFetch) {
		policies.fetch_web_content = { enabled: false, autoApprove: false };
	}
	// The same rule for `apply_patch` when the core bundle supplied no patch engine: its built-in reads and writes
	// through `node:fs/promises`, which here runs as the *app's* UID — so a patch would land where neither the user nor
	// their shell can see it, behind an approval that promised a real edit.
	if (!options.applyPatch) {
		policies.apply_patch = { enabled: false, autoApprove: false };
	}
	for (const tool of UNSUPPORTED_TOOLS) {
		policies[tool] = { enabled: false, autoApprove: false };
	}
	return policies;
}

/** Structural mirror of `BasicLogger` from `@cline/shared`. */
export interface CoreLogger {
	debug(message: string, metadata?: unknown): void;
	log(message: string, metadata?: unknown): void;
	error?(message: string, metadata?: unknown): void;
}

/** Forward one core log line to the host (Logcat through Javet's captured `console`). */
export type CoreLogSink = (message: string) => void;

/** Structural mirror of the `ClineCoreOptions.capabilities` slice this host sets. */
export interface CoreCapabilities {
	toolExecutors: RemoteToolExecutors & {
		askQuestion: (question: string, options?: string[]) => Promise<string>;
	};
	requestToolApproval(request: HostToolApprovalRequest): Promise<HostToolApprovalResult>;
}

/** Structural mirror of the `ClineCoreOptions` slice this host sets. */
export interface CoreCreateOptions {
	clientName: string;
	/**
	 * Always `"local"`: the phone has no websocket hub, and `"auto"` would waste startup probing
	 * for one. Local mode runs the agent loop in-process with local SQLite/file storage, which is
	 * what Javet gives us.
	 */
	backendMode: "local";
	logger?: CoreLogger;
	toolPolicies: Record<string, HostToolPolicy>;
	capabilities: CoreCapabilities;
	/**
	 * Resolves a user-attached file path to the text the model reads, through this host's transport.
	 * Without it the SDK reads the upload path against the Javet process's cwd — `/` on Android — and
	 * every attachment reaches the model as an error instead of bytes.
	 */
	userFileContentLoader?: (path: string) => Promise<string>;
}

/** Cap for one serialized metadata object, so a single diagnostic cannot swallow the log. */
const METADATA_LOG_LIMIT = 1_500;

/**
 * The SDK passes structured diagnostics as a second argument (`BasicLogger.debug(message, metadata)`):
 * a compaction's token counts, budget and skip reasons all live there, never in the message. Logcat is
 * a string-only channel, and a sink that accepted only the message dropped every one of them — every
 * `[debug]` line arrived as a label with no numbers, which is why compaction could run badly on a
 * device and be impossible to diagnose from its logs. Serialize the object onto the line instead.
 */
function formatLogMetadata(metadata: unknown): string {
	if (metadata === undefined || metadata === null) {
		return "";
	}
	let serialized: string;
	try {
		// The replacer keeps `error: new Error(...)` metadata readable: JSON.stringify would
		// otherwise flatten every Error to `{}`, the one payload most worth seeing.
		serialized =
			typeof metadata === "string"
				? metadata
				: (JSON.stringify(metadata, (_key, value) =>
					value instanceof Error ? `${value.name}: ${value.message}` : value,
			  ) ?? String(metadata));
	} catch {
		// Circular or otherwise unserializable: the string form is still better than losing the line.
		serialized = String(metadata);
	}
	if (serialized.length > METADATA_LOG_LIMIT) {
		serialized = `${serialized.slice(0, METADATA_LOG_LIMIT)}…[truncated ${serialized.length - METADATA_LOG_LIMIT} chars]`;
	}
	return ` ${serialized}`;
}

function toCoreLogger(sink?: CoreLogSink): CoreLogger | undefined {
	if (!sink) {
		return undefined;
	}
	return {
		debug: (message, metadata) => sink(`[debug] ${message}${formatLogMetadata(metadata)}`),
		log: (message, metadata) => sink(`${message}${formatLogMetadata(metadata)}`),
		error: (message, metadata) => sink(`[error] ${message}${formatLogMetadata(metadata)}`),
	};
}

/** The create-options object `ClineCore.create` receives on Android. Pure; unit-tested. */
export function buildCoreCreateOptions(deps: {
	executors: RemoteToolExecutors;
	interactions: Pick<AskCoordinator, "requestToolApproval" | "askQuestion">;
	clientName?: string;
	log?: CoreLogSink;
	/** Extra policies merged over `buildAndroidToolPolicies()`, e.g. a per-workspace override. */
	toolPolicies?: Record<string, HostToolPolicy>;
	/** Forwarded to `ClineCore.create`; see `CoreCreateOptions.userFileContentLoader`. */
	userFileContentLoader?: (path: string) => Promise<string>;
}): CoreCreateOptions {
	const logger = toCoreLogger(deps.log);
	return {
		clientName: deps.clientName ?? "cline-android",
		backendMode: "local",
		...(logger ? { logger } : {}),
		...(deps.userFileContentLoader ? { userFileContentLoader: deps.userFileContentLoader } : {}),
		toolPolicies: {
			...buildAndroidToolPolicies({
				webFetch: Boolean(deps.executors.webFetch),
				applyPatch: Boolean(deps.executors.applyPatch),
			}),
			...(deps.toolPolicies ?? {}),
		},
		capabilities: {
			// The SDK's `ask_question` tool is an executor, not a capability: it is the only place
			// the model can prompt the user, so it must reach the same footer the approvals use.
			toolExecutors: { ...deps.executors, askQuestion: deps.interactions.askQuestion },
			requestToolApproval: deps.interactions.requestToolApproval,
		},
	};
}

export interface AndroidAgentDeps {
	/**
	 * `ClineCore.create` from `@cline/core`, passed in rather than imported so this module stays
	 * loadable without the SDK: the Javet entry point does
	 * `(await import("@cline/core")).ClineCore.create.bind(ClineCore)`.
	 */
	newCore: (options: CoreCreateOptions) => Promise<ClineCoreLike>;
	/** The booted bridge; its `store`/`tracker` are shared with the RPC layer and the approvals. */
	bridge: {
		store: HostStateStore;
		tracker: TurnTracker;
		interactions: AskCoordinator;
		/**
		 * The webview's partial-message channel (`UiService/subscribeToPartialMessage`). Streaming rows go
		 * here while a subscription is open, instead of re-serializing the whole transcript into a state
		 * snapshot per update. Optional: without it the adapter patches snapshots, which still works.
		 */
		partialMessages?: { publish(rows: readonly HostClineMessage[]): number };
		attachAgent(agent: AgentClient | null): void;
		/**
		 * The adapter learned which session the live turn belongs to — from its first envelope, mid-turn,
		 * before `core.start` resolves. Boot treats this like any other session change, so
		 * `currentTaskItem` follows the live session and the task header's delete button is actionable
		 * during the first turn too. Optional: an agent built from a bridge without it simply keeps
		 * publishing the item when the turn ends.
		 */
		onSessionIdAdopted?: (sessionId: string) => void;
	};
	executors: RemoteToolExecutors;
	/**
	 * Resolves a user-attached file path to the text the model reads, through this host's transport.
	 * Built by the entry point from the active target and workspace root; without it the SDK reads
	 * the upload path against the Javet process's cwd (`/` on Android) and every attachment fails.
	 */
	userFileContentLoader?: (path: string) => Promise<string>;
	clientName?: string;
	log?: CoreLogSink;
	toolPolicies?: Record<string, HostToolPolicy>;
	/** Per-turn `start()` config (provider id, model id, workspace root). */
	buildConfig?: (userMessage?: string) => Record<string, unknown>;
	/** Awaited before the first `start()` of each turn — see `ClineCoreAgentOptions.beforeStart`. */
	beforeStart?: () => Promise<void>;
	/** The Cline provider wind-down gate forwarded to the adapter — see `ClineCoreAgentOptions.clineProviderGate`. */
	clineProviderGate?: ClineProviderGatePort;
	/**
	 * The core bundle's manual compaction runner (`compactSessionMessages` in `core-entry.ts`), for
	 * `/compact` and the header's compact button. Omit it and `compactConversation` answers the
	 * desktop's "not supported by this runtime yet" info row instead of compacting.
	 */
	manualCompaction?: ManualCompactionPort;
}

export interface AndroidAgent {
	agent: AgentClient;
	core: ClineCoreLike;
	/** Normalized host events, in addition to whatever the bridge already projects into state. */
	subscribe(listener: HostEventListener): () => void;
	dispose(): Promise<void>;
}

/**
 * Provider / model / workspace selection lives in host settings, which the Android app does not
 * have yet. An empty config means "start with whatever the core already has configured".
 */
const defaultBuildConfig = (): Record<string, unknown> => ({});

/**
 * Build the SDK core and attach it to the bridge so task RPCs stop answering "no agent client
 * attached".
 *
 * Approvals must be wired before the first message: `AskCoordinator` lives on the bridge so the
 * webview's `askResponse` can settle it, and that same instance is handed to the SDK here.
 */
export async function createAndroidAgent(deps: AndroidAgentDeps): Promise<AndroidAgent> {
	const options = buildCoreCreateOptions({
		executors: deps.executors,
		interactions: deps.bridge.interactions,
		...(deps.clientName !== undefined ? { clientName: deps.clientName } : {}),
		...(deps.log ? { log: deps.log } : {}),
		...(deps.toolPolicies ? { toolPolicies: deps.toolPolicies } : {}),
		...(deps.userFileContentLoader ? { userFileContentLoader: deps.userFileContentLoader } : {}),
	});

	const core = await deps.newCore(options);
	const listeners = new Set<HostEventListener>();
	const agent = createClineCoreAgent({
		core,
		store: deps.bridge.store,
		tracker: deps.bridge.tracker,
		buildConfig: deps.buildConfig ?? defaultBuildConfig,
		...(deps.beforeStart ? { beforeStart: deps.beforeStart } : {}),
		...(deps.clineProviderGate ? { clineProviderGate: deps.clineProviderGate } : {}),
		// The session on screen, published as soon as the turn reveals it — not only when it ends. The
		// boot layer treats it like any other session change, so the task header's delete button follows
		// the new chat from its first event instead of staying grayed out for the whole first turn.
		...(deps.bridge.onSessionIdAdopted ? { onSessionIdAdopted: deps.bridge.onSessionIdAdopted } : {}),
		// A transcript refresh replaces the message list, so the adapter needs to know which rows
		// the host appended (a pending approval, an answered question) and must keep.
		interactions: deps.bridge.interactions,
		// Streaming rows ride the webview's own partial channel while it has a subscriber. With nobody
		// listening — a task that starts before the page mounts, or after it was recreated — this returns 0
		// and the adapter patches them into state snapshots instead, so streaming never just stops.
		publishPartial: (rows) => deps.bridge.partialMessages?.publish(rows) ?? 0,
		// Manual `/compact`: the core bundle's compaction runner. Without one the adapter answers the
		// RPC with the desktop's "not supported" info row instead of compacting.
		...(deps.manualCompaction ? { manualCompaction: deps.manualCompaction } : {}),
		...(deps.log ? { logger: { warn: (message: string) => deps.log?.(message) } } : {}),
	});

	const unsubscribeCore = agent.subscribe((event: AgentEvent) => {
		for (const listener of [...listeners]) {
			listener(event);
		}
	});

	deps.bridge.attachAgent(agent);

	return {
		agent,
		core,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: async () => {
			unsubscribeCore();
			deps.bridge.attachAgent(null);
			await agent.dispose?.();
		},
	};
}
