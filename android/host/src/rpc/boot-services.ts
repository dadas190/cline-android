/**
 * Boot-path service registration.
 *
 * `registerBootServices` installs everything the reused webview needs to paint a usable
 * first screen: the state snapshot stream, the UI event streams, and placeholder
 * ("parked") subscriptions for features whose backend does not exist yet. A parked
 * stream stays open and emits nothing — the webview keeps its own defaults instead of
 * receiving an error frame — and logs once at registration so the gap stays visible.
 */

import { TurnTracker, type TurnPhase } from "../agent/turn-tracker";
import type { RemoteSessionBridge } from "../agent/remote-sessions";
import type { HostClineMessage } from "../agent/display-mapping";
import { AskCoordinator } from "../agent/approvals";
import { PartialMessageBus } from "../agent/partial-bus";
import { partialMessageWire } from "../agent/partial-wire";
import { isToolAutoApproved } from "../agent/auto-approve";
import { NoAgentError, type AgentClient, type ClineProviderStagePort } from "../agent/agent-client";
import {
	apiConfigurationForWebview,
	mergeProviderSelection,
	selectionFromApiConfigurationPatch,
	type HostFetch,
	type HostProviderSelection,
	type HostProviderStatus,
	type ProtoApiConfigurationShape,
} from "../agent/provider-config";
import {
	registerModelsService,
	CATALOG_MODEL_REFRESH_RPCS,
	type HostClineRecommendedModels,
	type HostProviderListing,
	type HostProviderModels,
	type HostStoredAuth,
} from "./services/models-service";
import { registerHistoryService, type HistoryService } from "./services/history-service";
import { registerFileService } from "./services/file-service";
import { registerFileSearchService, type FileSearchDeps } from "./services/file-search";
import { registerFileUploadService, type FileUploadDeps } from "./services/file-upload";
import { registerUploadSessionService, type UploadTempStreams } from "./services/upload-session";
import { AccountService, registerAccountService, type ClineAccountBridge } from "./services/account-service";
import {
	HostStateStore,
	primaryWorkspaceRoot,
	type HostAutoApprovalSettings,
	type HostStateSeed,
	type HostUserSettings,
} from "./host-state";
import { persistUserSettings, readTerminalExecutionMode, readToggledMode } from "./settings-map";
import { untilAborted, type RpcRouter } from "./router";
import { applyWelcomeViewCompleted, registerStateService } from "./services/state-service";
import { registerTaskService } from "./services/task-service";
import { registerUiService } from "./services/ui-service";
import { UiEventBus } from "./ui-events";

export interface BridgeLogger {
	warn(message: string): void;
}

/**
 * Where a settings save from the webview gets persisted.
 *
 * The host deliberately does not know how provider config is stored — on Android it is a 0600 JSON file in the app's
 * private dir, written by the boot layer that owns the filesystem shim. All the router needs is "merge this patch"
 * and "tell me what is configured now", which keeps the handler testable without a disk.
 */
export interface ProviderSettingsWriter {
	/**
	 * Merge `patch` into the stored config. Return the redacted status of what is now stored, or undefined when the
	 * result would be unusable (no provider, no model) or the write failed — the caller turns that into an error
	 * frame rather than reporting a save that did not happen.
	 */
	save(patch: Partial<HostProviderSelection>): HostProviderStatus | undefined;
	/** The current selection, for replying to a save whose patch changed nothing. */
	current?(): HostProviderSelection | undefined;
	/**
	 * The app's bridged fetch. Listing models means calling the configured endpoint with its credential, and only
	 * the host that owns provider config also owns the transport that can reach it — the runtime's own sockets never
	 * complete here. Optional because a listing is a nicety: without it the RPC says so instead of returning empty.
	 */
	fetch?: HostFetch;
}

export interface HostBridge {
	store: HostStateStore;
	events: UiEventBus;
	tracker: TurnTracker;
	tasks: ReturnType<typeof registerTaskService>;
	/** Stored conversations: the list, opening one, favorites, deletion. */
	history: HistoryService;
	/**
	 * Pending approval/question prompts. Pass `bridge.interactions.requestToolApproval` (and
	 * `.askQuestion`) into `ClineCore`'s capabilities so tool gating renders in the webview;
	 * `TaskService.askResponse` settles them.
	 */
	interactions: AskCoordinator;
	/**
	 * Streaming text/reasoning rows, one per delivery. The agent publishes here while
	 * `UiService/subscribeToPartialMessage` has a subscriber; with none it keeps patching them into state
	 * snapshots, which costs a full re-serialization of the conversation per update.
	 */
	partialMessages: PartialMessageBus;
	/**
	 * Installs the SDK-backed agent. Until then, task RPCs answer with a clear
	 * "no agent client attached" error instead of pretending a task started.
	 *
	 * Attaching one also re-reads the stored session list into `taskHistory`, so the welcome screen's
	 * recent-chats preview is populated from the first snapshots instead of staying empty until the
	 * user opens the history tab (see the comment at the returned `attachAgent`).
	 */
	attachAgent(agent: AgentClient | null): void;
	/** The currently attached agent, for lifecycle owners that must dispose it. */
	currentAgent(): AgentClient | null;
	/**
	 * The attached agent learned which session the live turn belongs to — from its first envelope,
	 * mid-turn, before `core.start` resolves. Treated exactly like a TaskService session change: the
	 * screen is no longer a stored conversation being read, and `currentTaskItem` must follow the live
	 * session so the task header's delete button is actionable while the first reply is still streaming.
	 * The adapter reaches it through `AndroidAgentDeps.bridge`.
	 */
	onSessionIdAdopted: (sessionId: string) => void;
}

const consoleLogger: BridgeLogger = {
	warn: (message) => console.warn(message),
};

/**
 * Everything a host can supply beyond the router, seed and logger. An options object rather than more positional
 * parameters: callers used to line up five `undefined`s to reach the ones they cared about, and a seventh slot
 * would only have made that worse.
 */
export interface BootServiceHooks {
	/** Persists provider settings saved from the settings screen; omit and those RPCs answer an error. */
	providerSettings?: ProviderSettingsWriter;
	/**
	 * Persists "the user finished the welcome flow" so the next launch does not open it again. Optional like
	 * `providerSettings`: a host with nowhere to write still works, it just forgets.
	 */
	persistWelcomeCompleted?: (completed: boolean) => void;
	/**
	 * Persists auto-approval settings as the user leaves them, so a permission granted on the AutoApproveBar is
	 * still granted after the app is killed. The other direction is `seed.autoApprovalSettings`.
	 */
	persistAutoApprovalSettings?: (settings: HostAutoApprovalSettings) => void;
	/**
	 * Persists the preference slice — every toggle in the settings screens, the Plan/Act choice, dismissed
	 * banners, favorited models. This is the host's stand-in for the desktop's global state; without it those
	 * writes live until the app is killed, and the next launch shows defaults, which reads as the settings
	 * screen being ignored. The other direction is `seed.settings`.
	 */
	persistSettings?: (settings: HostUserSettings) => void;
	/** Opens a URL outside the app. Optional: without it the RPC says this build cannot open links. */
	openExternal?: (url: string) => void;
	/** Puts text on the device clipboard. Optional for the same reason as `openExternal`. */
	copyToClipboard?: (text: string) => void;
	/**
	 * Shows a file that lives on the execution target — the tap on a filename in a diff header or a read card. Optional
	 * for the same reason as the two above: a host with no target cannot open anything, and says so.
	 */
	openFile?: (absolutePath: string) => void | Promise<void>;
	/**
	 * Hands one image's base64 payload and MIME type to the phone, see `host.ts` and
	 * `rpc/services/file-service.ts`. Optional for the same reason as the three above: without it an image tap
	 * answers that this build cannot open images.
	 */
	openImageData?: (fileName: string, mime: string, base64: string) => Promise<void>;
	/**
	 * The execution target the chat input's `@` menu searches, plus the workspace root to search. Read lazily and
	 * nullable: the router is wired before a workspace exists, and until one does the menu answers why it has
	 * nothing to show instead of appearing to return an empty project.
	 */
	workspaceListing?: Omit<FileSearchDeps, "log">;
	/**
	 * Where a file the user picked on the phone gets written so tools can read it (see
	 * `rpc/services/file-upload.ts`). Same lazy, nullable arrangement as `workspaceListing`. `streams` is the
	 * phone-side temp store the chunked-upload spelling (`rpc/services/upload-session.ts`) accumulates a large
	 * pick in before moving it into the workspace in one command.
	 */
	uploads?: Omit<FileUploadDeps, "log"> & { streams?: () => UploadTempStreams | undefined };
	/**
	 * The SDK's provider registry, from the core bundle (`listProviderListings`). This is what fills the settings
	 * screen's provider picker; without it the list is empty and no provider can be chosen on the device.
	 */
	providerListings?: () => Promise<readonly HostProviderListing[]>;
	/**
	 * Cline account sign-in: the WorkOS device-code halves plus the credential store, all from the core bundle
	 * (`startClineDeviceLogin` / `completeClineDeviceLogin` / `readClineAccount` / `clearClineAccount`). Without
	 * it the onboarding card still appears but answers that this build cannot sign in — which is what every
	 * Android build did before this hook existed.
	 */
	clineAccount?: ClineAccountBridge;
	/**
	 * A provider's model list, from the SDK catalog in the core bundle (`resolveProviderModelCatalog`). This is what
	 * every model picker on the reused page reads; without it `resolveProviderModels` answers `ok:false` and, for a
	 * provider whose panel offers no manual entry (ClinePass), there is no way to choose a model at all.
	 */
	providerModels?: (providerId: string, options?: { forceRefresh?: boolean }) => Promise<HostProviderModels>;
	/** Cline's curated recommended / free / ClinePass lists (`clineRecommendedModels`). */
	clineRecommendedModels?: () => Promise<HostClineRecommendedModels>;
	/**
	 * Whether a provider has credentials stored by the SDK rather than in this host's own file
	 * (`storedProviderAuth`) — the Cline account token behind `cline` and `cline-pass`. Reported on
	 * `readProviderConfig`, where it is what turns a "Sign in" prompt into an account card.
	 */
	storedProviderAuth?: (providerId: string) => HostStoredAuth;
	/**
	 * Every turn-phase transition, as it happens.
	 *
	 * Android uses this to hold a foreground service while a turn is live and a wake lock while work is actually
	 * running: a minimized app gets neither CPU nor network once the device dozes, and this runtime's timers only fire
	 * when something ticks them, so a sleeping CPU means a turn that stops mid-sentence rather than one that pauses.
	 * Omit it — as the CLI/desktop hosts do — and nothing changes: the phases still reach the webview inside state
	 * snapshots exactly as before.
	 *
	 * The second argument is Cline's own alert switch (`AutoApprovalSettings.enableNotifications`, the toggle the desktop
	 * calls "notify me when input is needed"). Keeping a turn alive is not consent to make a sound about it, so the host OS
	 * gets both facts rather than having to guess one. Read from the live snapshot, like the approval toggles below: a
	 * setting flipped while the agent works has to apply to the transition that follows it.
	 */
	onTurnState?: (phase: TurnPhase, notify: boolean) => void;
	/**
	 * The execution target's own Cline install, as a session source (see `agent/remote-sessions.ts`). Handed to the
	 * history service, which merges the target's sessions into the list — the target's record winning any
	 * duplicate, so a remote row stays badged and every open re-fetches — and, through the turn-phase hook below,
	 * mirrors this device's copy back once a turn settles. Omit it and history is this phone's alone.
	 */
	remoteSessions?: () => RemoteSessionBridge | null;
	/**
	 * The Cline provider wind-down port (the core bundle's flags service). On sign-in the extension
	 * re-polls its flags for the account; here the account identity goes to the same service and the
	 * fresh stage lands straight in the state frame, so a rollout that targets accounts applies
	 * without a restart. Omit and the boot-time stage stands until the next launch.
	 */
	clineProviderFlags?: ClineProviderStagePort;
	/**
	 * Test seam for the history service's remote-listing TTL: 0 makes every listing a fresh probe, which is
	 * what a connect/disconnect transition needs to show. Production omits it and keeps the default.
	 */
	remoteListTtlMs?: number;
}

/**
 * The phases a turn passes through on its way out of running, and the moments the runtime has persisted the
 * session to disk. Mirroring the phone's copy to the execution target is only worth an exec at these points:
 * mid-turn (streaming, awaiting_approval) the store is half-written and a settled turn re-mirrors anyway.
 * `awaiting_followup` is included because a question is a real pause — the phone may be closed until the next
 * one, and a desktop picking the conversation up should have everything asked so far.
 */
const MIRRORABLE_PHASES: ReadonlySet<TurnPhase> = new Set<TurnPhase>([
	"idle",
	"completed",
	"error",
	"resumable",
	"awaiting_followup",
]);

export function registerBootServices(
	router: RpcRouter,
	seed: HostStateSeed = {},
	logger: BridgeLogger = consoleLogger,
	hooks: BootServiceHooks = {},
): HostBridge {
	const {
		providerSettings,
		persistWelcomeCompleted,
		persistAutoApprovalSettings,
		persistSettings,
		openExternal,
		copyToClipboard,
		openFile,
		openImageData,
		workspaceListing,
		uploads,
		providerListings,
		clineAccount,
		providerModels,
		clineRecommendedModels,
		storedProviderAuth,
		onTurnState,
		remoteSessions,
		remoteListTtlMs,
		clineProviderFlags,
	} = hooks;
	const store = new HostStateStore(seed);
	const events = new UiEventBus();
	const tracker = new TurnTracker(store);
	const interactions = new AskCoordinator({
		store,
		tracker,
		// Read from the live snapshot, not a captured copy: the AutoApproveBar writes into `store`, and a
		// toggle flipped while the agent is working has to apply to the very next call.
		shouldAutoApprove: (toolName) => isToolAutoApproved(toolName, store.get().autoApprovalSettings),
		// The root approval cards shorten their paths against — read live for the same reason as the toggle above:
		// it is the workspace of the target the call will actually run on.
		getCwd: () => primaryWorkspaceRoot(store.get()),
		log: (message) => logger.warn(`[approvals] ${message}`),
	});
	let agent: AgentClient | null = null;

	registerStateService(router, {
		store,
		...(persistWelcomeCompleted ? { persistWelcomeCompleted } : {}),
		...(persistAutoApprovalSettings ? { persistAutoApprovalSettings } : {}),
		...(persistSettings ? { persistSettings } : {}),
		// `saveApiConfiguration` is defined below with the provider plumbing. Wrapping it in a closure is what
		// lets the settings service reach it without owning `provider.json`: the RPC runs after boot, so the
		// binding is initialized by then.
		saveApiConfiguration: (payload) => saveApiConfiguration(payload),
		log: (message) => logger.warn(`[settings] ${message}`),
	});
	registerUiService(router, events);

	// History follows the conversation, and the two need each other: `TaskService` reports which session is
	// on screen (so deleting it can clear the transcript) and asks for a refresh when that changes. The
	// indirection is because the history service is built after the task one — it needs the current id from
	// it, while the task service only calls into history at runtime, never during construction.
	let refreshHistory: () => void = () => {};
	// The stored conversation currently on screen, if any. Starting a task clears it: from then on the
	// transcript belongs to a live session again.
	const viewed = { storedSessionId: null as string | null };
	// Any task transition means the screen is no longer just a stored conversation being read. Shared by
	// the two signals that say so: TaskService's own session change (a task started, cleared, or rebuilt
	// on the RPC side), and the adapter announcing the session id it adopted from the turn's first
	// envelope — mid-turn, before `core.start` resolves. Without the second signal a new chat's task
	// header would keep the delete button grayed out for its whole first turn: the webview reads
	// `currentTaskItem.id` to decide whether the button is actionable, and the session's record is
	// already in the store by then (the runtime persists it at turn start) — only the publish was late.
	const onScreenSessionChanged = (): void => {
		viewed.storedSessionId = null;
		refreshHistory();
	};
	const tasks = registerTaskService(router, {
		store,
		tracker,
		getAgent: () => agent,
		interactions,
		openedSessionId: () => viewed.storedSessionId,
		log: (message) => logger.warn(`[task] ${message}`),
		onSessionChange: onScreenSessionChanged,
	});
	/**
	 * Mirrors the on-screen session back to the execution target once a turn settles there. Fire-and-forget: the
	 * mirror is a courtesy to the other machine, never part of the turn, so a failure is a log line and the turn's
	 * own result is untouched. The session id is the live one — a conversation opened from history and merely read
	 * has nothing to mirror, and a bridge with no target attached answers null here anyway.
	 *
	 * The observer is attached here, after the task service exists, rather than at the tracker's creation: a phase
	 * transition during boot would otherwise reach this closure before `tasks` is initialized.
	 */
	const mirrorAfterTurn = (phase: TurnPhase): void => {
		if (!MIRRORABLE_PHASES.has(phase)) {
			return;
		}
		const bridge = remoteSessions?.();
		const sessionId = tasks.currentSessionId();
		if (!bridge || !sessionId) {
			return;
		}
		void bridge
			.syncAfterTurn(sessionId)
			.catch((error) => logger.warn(`[history] mirroring the session back failed: ${String(error)}`));
	};
	// The host OS needs every transition, not just the ones the footer renders: Android's foreground service is what
	// keeps a minimized app's runtime on a CPU at all. Assigned here rather than passed to the constructor so the
	// tracker stays constructible without an observer (as every test does).
	tracker.onPhase = (phase) => {
		if (onTurnState) {
			onTurnState(phase, store.get().autoApprovalSettings?.enableNotifications !== false);
		}
		mirrorAfterTurn(phase);
	};

	const history = registerHistoryService(router, {
		store,
		tracker,
		events,
		getAgent: () => agent,
		interactions,
		// The session the user is actually looking at. A stored conversation opened from
		// history wins over a potentially stale live session: `onSessionChange` clears
		// `viewed.storedSessionId` the moment a new task starts, so it is non-null only
		// when the user has explicitly opened a stored conversation and no new task has
		// been started since. Without this priority, opening a stored conversation while
		// a previous live session lingers would leave `currentTaskItem` pointing at the
		// wrong task, and the delete button would target the wrong session.
		currentSessionId: () => viewed.storedSessionId ?? tasks.currentSessionId() ?? agent?.currentSessionId?.() ?? null,
		onOpenStoredSession: (sessionId) => {
			viewed.storedSessionId = sessionId;
			// Refresh so `currentTaskItem` follows the conversation the user just opened. Without this
			// the delete button stays disabled after opening from history: the webview reads
			// `currentTaskItem.id` to decide whether the button is actionable, and the field still
			// names the previous live session (or nothing at all on a cold launch).
			void history.refresh().catch((error) => logger.warn(`[history] refresh failed: ${String(error)}`));
		},
		remoteSessions,
		remoteListTtlMs,
		log: (message) => logger.warn(`[history] ${message}`),
	});
	refreshHistory = () => {
		void history.refresh().catch((error) => logger.warn(`[history] refresh failed: ${String(error)}`));
	};
	// Opening the list re-reads it, so a task finished while another screen was up is there by the time the
	// user looks for it. (Sessions persist on their own; this host keeps no second copy of the list.)
	events.subscribe("historyButtonClicked", () => refreshHistory());

	/* The task header's compact button and the `/compact` (alias `/smol`) slash command: manual context
	 * compaction. The webview intercepts the slash command and sends `SlashService/condense`; before this
	 * handler existed the tap answered "No handler for SlashService/condense" and the page only console-logged
	 * it, so compaction read as a dead button on the phone.
	 *
	 * Target resolution mirrors the desktop coordinator (`SdkCompactionCoordinator.compactTask`): the stored
	 * conversation the user opened from history wins when one is on screen — the adapter's live session id can
	 * still name the *previous* conversation in that case — and the live session is what gets compacted
	 * otherwise. The adapter owns the refusal messages ("Cannot compact while a response is in progress",
	 * "No messages to compact", …) exactly as the desktop's do, and reports progress through `say:
	 * "compaction"` divider rows; the RPC itself resolves (a failed compaction is a row, not an error frame,
	 * which is also what the desktop does).
	 */
	router.registerUnary("SlashService", "condense", async () => {
		const current = agent;
		if (!current) {
			throw new NoAgentError("SlashService/condense");
		}
		if (!current.compactConversation) {
			// The SDK adapter always implements it; an agent without the method gets the desktop's
			// "not supported" sentence rather than a silent no-op.
			throw new Error("This build cannot compact: the attached agent exposes no compaction support.");
		}
		const target = viewed.storedSessionId ?? current.currentSessionId?.() ?? undefined;
		await current.compactConversation(target);
		return {};
	});

	// Streaming text/reasoning rides its own channel, the way the desktop host sends it: one row per
	// update instead of a re-serialized transcript inside every state snapshot (measured on device, that
	// full-snapshot repaint was what made typing look choppy while VS Code streamed smoothly). The agent
	// publishes here while this stream holds a subscriber and patches `clineMessages` until it does.
	//
	// Rows are encoded on the way out (`agent/partial-wire.ts`), not passed straight through: this stream's declared
	// payload is proto `ClineMessage`, and the standalone page decodes every frame with the generated decoder, which
	// maps the host's `say: "reasoning"` to UNRECOGNIZED and drops it — leaving ChatRow to render streamed thinking as
	// ordinary reply text until the next snapshot replaced the row. State snapshots keep going out app-shaped, because
	// those travel as one JSON string the page parses itself rather than through a decoder.
	const partialMessages = new PartialMessageBus();
	router.registerStream("UiService", "subscribeToPartialMessage", async (_message, emit, context) => {
		const unsubscribePartial = partialMessages.subscribe((row) => emit(partialMessageWire(row)));
		try {
			await untilAborted(context.signal);
		} finally {
			unsubscribePartial();
		}
	});
	// The MCP runtime attaches a beat later — the core bundle loads asynchronously — and `registerMcpService` takes this
	// stream over when it does (the webview's first subscription, parked here, is what receives the first real update). The
	// message is only ever a log line for that window, so it says what is missing rather than claiming none exists.
	parkStream(router, "McpService", "subscribeToMcpServers", logger, "MCP runtime not attached yet");
	// Cline account sign-in. The bridge comes from the core bundle (WorkOS device flow + the credential file);
	// with none — no bundle in the APK, or an older one — `accountLoginClicked` answers with a sentence and the
	// auth stream stays signed out, which is what every earlier Android build did for every user.
	const accountService = new AccountService({
		...(clineAccount ? { bridge: clineAccount } : {}),
		...(openExternal ? { openExternal } : {}),
		// A signed-in user has finished setup whether or not they ever tapped past the welcome screen, and this is the
		// only host-side writer of that flag. Without it, approving in the browser leaves the phone spinning on
		// "Almost there!" over an app that works — the desktop closes the same step in `SdkAuthService`.
		onSignedIn: (user) => {
			applyWelcomeViewCompleted(store, true, persistWelcomeCompleted, (message) =>
				logger.warn(`[state] ${message}`),
			);
			// The extension re-polls its feature flags for the signed-in account
			// (`FeatureFlagsService.poll(userId)`); same here — the account identity goes to the
			// wind-down flags service and the fresh stage lands straight in the state frame the
			// webview reads capabilities from. A failed refresh keeps the last known stage: the
			// service restores it before rethrowing, and the port swallows that into the snapshot.
			if (clineProviderFlags) {
				try {
					clineProviderFlags.setAccount?.({ id: user.uid, email: user.email });
					void clineProviderFlags
						.refresh()
						.then((stage) => store.patch({ clineProviderStage: stage }))
						.catch((error) => logger.warn(`[flags] sign-in refresh failed: ${String(error)}`));
				} catch (error) {
					logger.warn(`[flags] sign-in account context failed: ${String(error)}`);
				}
			}
		},
		log: (_level, message) => logger.warn(message),
	});
	registerAccountService(router, accountService);
	logger.warn(
		clineAccount
			? `[host-bridge] Cline sign-in via the WorkOS device flow${accountService.user ? ` (already signed in as ${accountService.user.email || accountService.user.uid})` : ""}`
			: "[host-bridge] Cline sign-in unavailable: no account bridge from the core bundle",
	);

	/* Every refresher in `CATALOG_MODEL_REFRESH_RPCS` (OpenRouter, Vercel AI Gateway, Groq, Baseten, Requesty, Hicap,
	 * Hugging Face) is answered from the SDK catalog through `registerModelsService`. What follows is only the fallback for
	 * a build with no core bundle attached: an empty map, which those panels read as "nothing extra to add" and answer
	 * from their own bundled list. Registered here rather than left unanswered so a missing catalog degrades to a shorter
	 * dropdown instead of a rejected promise every time someone opens settings.
	 */
	if (!providerModels) {
		for (const { method } of CATALOG_MODEL_REFRESH_RPCS) {
			logger.warn(`[host-bridge] ModelsService/${method} answers empty: no provider catalog from the core bundle`);
			router.registerUnary("ModelsService", method, () => ({ models: {} }));
		}
	}
	if (!clineRecommendedModels) {
		logger.warn("[host-bridge] ModelsService/refreshClineRecommendedModelsRpc answers empty: no core bundle feed");
		router.registerUnary("ModelsService", "refreshClineRecommendedModelsRpc", () => ({
			recommended: [],
			free: [],
			clinePass: [],
		}));
	}
	if (!providerModels) {
		logger.warn(
			"[host-bridge] ModelsService/resolveProviderModels answers not-ok: no provider catalog from the core bundle",
		);
		router.registerUnary("ModelsService", "resolveProviderModels", (message: { providerId?: string }) => ({
			providerId: message?.providerId ?? "",
			ok: false,
			models: {},
		}));
	}

	// One place turns a patch into "stored and published", because four RPCs need it: the two `updateApiConfiguration`
	// spellings, `writeProviderConfig`, and `commitModelSelection`. Publishing after writing is what keeps the panel's
	// own view of the config from drifting away from the file the next turn reads.
	// Choosing a provider in the picker arrives naming the provider and nothing else, and a config with no model cannot
	// be stored at all — so without a fallback, the first tap of setup on a fresh device is an error. Every provider in
	// the SDK registry carries a default model, which is what the desktop panel would have selected anyway. The list is
	// fetched once and kept: `listProviders` has usually warmed it before anyone taps, and a cold cache costs the
	// fallback rather than the save.
	const noDefaults: ReadonlyMap<string, string> = new Map();
	let defaultModels: Promise<ReadonlyMap<string, string>> | undefined;
	const providerDefaultModels = (): Promise<ReadonlyMap<string, string>> => {
		if (!providerListings) {
			return Promise.resolve(noDefaults);
		}
		if (!defaultModels) {
			defaultModels = providerListings()
				.then((entries) => {
					const byProvider = new Map<string, string>();
					for (const entry of entries) {
						if (entry.id && entry.defaultModelId) {
							byProvider.set(entry.id, entry.defaultModelId);
						}
					}
					return byProvider as ReadonlyMap<string, string>;
				})
				.catch((error) => {
					logger.warn(`[host-bridge] provider default models unavailable: ${String(error)}`);
					return noDefaults;
				});
		}
		return defaultModels;
	};

	const persistProviderPatch = async (patch: Partial<HostProviderSelection>): Promise<void> => {
		if (!providerSettings) {
			throw new Error("This host has no provider settings store; cannot save API configuration.");
		}
		if (Object.keys(patch).length === 0) {
			throw new Error("The settings request carried no provider or model to save.");
		}
		let next = patch;
		if (patch.providerId && !patch.modelId && !providerSettings.current?.()?.modelId) {
			const fallback = (await providerDefaultModels()).get(patch.providerId);
			if (fallback) {
				next = { ...patch, modelId: fallback };
				logger.warn(`[host-bridge] save named no model; using ${patch.providerId}'s default "${fallback}"`);
			}
		}
		const status = providerSettings.save(next);
		if (!status) {
			throw new Error(
				"Those settings were not saved: a provider id and a model id are both required, and the file must be writable.",
			);
		}
		// `current()` is the store's own view; falling back to a merge of the patch keeps this correct for hosts that
		// only implement `save`.
		const stored = providerSettings.current?.() ?? mergeProviderSelection(undefined, next);
		const apiConfiguration = apiConfigurationForWebview(stored);
		if (apiConfiguration) {
			store.patch({ apiConfiguration });
		}
		logger.warn(`[host-bridge] provider settings saved: ${JSON.stringify(status)}`);
		// Desktop parity (`SdkController.updateActiveSessionModel`): the saved selection also lands on the
		// live session, so the next turn runs on the new provider/model without closing the chat. A session
		// snapshots its config at start and `send` carries none, so without this a model change only took
		// effect after the conversation was closed and reopened. Fire-and-forget: the selection is stored by
		// this point, and no live session (or a failed update) must not fail the save — the next session
		// start snapshots the stored selection anyway.
		if (agent?.applyProviderSelectionToActiveSession) {
			void agent.applyProviderSelectionToActiveSession().catch((error: unknown) => {
				logger.warn(
					`[host-bridge] provider selection saved; applying it to the live session failed: ${String(error)}`,
				);
			});
		}
	};

	registerModelsService(router, {
		selection: () => providerSettings?.current?.(),
		persist: persistProviderPatch,
		...(providerSettings?.fetch ? { fetch: providerSettings.fetch } : {}),
		...(providerListings ? { listProviders: providerListings } : {}),
		// The pickers' data. Present only when the core bundle is attached and wired through `startHost`; without them
		// `resolveProviderModels` keeps the not-ok stub above and the Cline/ClinePass featured cards use their bundled
		// lists, which is what every build before this hook did.
		...(providerModels ? { providerModels } : {}),
		...(clineRecommendedModels ? { clineRecommendedModels } : {}),
		...(storedProviderAuth ? { storedAuth: storedProviderAuth } : {}),

		log: (message) => logger.warn(message),
	});

	// Saving provider settings. Without these two the settings screen's Save button fails with "No handler" and the
	// only way to configure a device is `adb push` of provider.json — which no phone user can do. Both spellings are
	// registered because the webview uses each in different flows: `updateApiConfigurationProto` takes
	// `{ apiConfiguration: { options, secrets } }`, `updateApiConfiguration` takes `{ updates: { options, secrets } }`.
	const saveApiConfiguration = async (message: any): Promise<Record<string, never>> => {
		const payload = (message?.apiConfiguration ?? message?.updates ?? message) as ProtoApiConfigurationShape;
		// The provider on disk disambiguates a patch that names none: with one model-id field per provider, the page can
		// carry several, and the stored provider's own field is the one holding the model actually in use.
		await persistProviderPatch(
			selectionFromApiConfigurationPatch(payload, store.get().mode, providerSettings?.current?.()?.providerId),
		);
		return {};
	};
	router.registerUnary("ModelsService", "updateApiConfigurationProto", saveApiConfiguration);
	router.registerUnary("ModelsService", "updateApiConfiguration", saveApiConfiguration);

	// Onboarding analytics has nowhere to go; accepting the call keeps the welcome flow from erroring.
	router.registerUnary("StateService", "captureOnboardingProgress", () => ({}));

	// The message editor's "Reset Code" (workspace restore) button asks whether a checkpoint exists for the
	// message it is editing. This host does not maintain the extension's shadow-git checkpoints, so the honest
	// answer is always `false` — registering it lets the button settle into its unavailable state with the
	// explanatory tooltip instead of logging a rejected RPC every time an editor opens. (`restoreWorkspace`
	// edits are refused by `TaskService/editMessageAndRegenerate` with the desktop's own sentence.)
	router.registerUnary("CheckpointsService", "checkpointExistsForMessage", () => ({ value: false }));

	// The Plan/Act switch in the composer, and the "switch to Act" links markdown renders. Nothing else on this
	// host wrote `mode`, so the chip could not move: the page takes mode straight from the snapshot, and the RPC
	// that would have changed it did not exist.
	//
	// A tap switches mode — the one exception is the desktop's auto-continue: a switch into Act over
	// a presented plan spends the composer's draft as the approval, and the rebuilt session carries
	// the plan back right away (`reseedForModeSwitch`'s `continuation`). Every other switch leaves
	// the composer alone, and the page is built for exactly that: ChatTextArea clears the draft only
	// when this RPC answers `value: true` (see `chat-textarea-mode-toggle.ts`). Starting a task on
	// any other tap would submit the user's half-typed prompt the moment they reached for the mode
	// switch — and a switch is not a send, so there was no gesture that meant "run this".
	//
	// A switch during a live conversation rebuilds the session for the new mode (`AgentClient.
	// reseedForModeSwitch`, the desktop's `SdkModeCoordinator` counterpart): a session's system prompt, tool
	// preset and plan-mode guard are fixed at start, so without the rebuild the next user message would still
	// run the mode the chip has left. The conversation continues — the resume start reuses the session id and
	// re-seeds its history — and a running turn is aborted first, the same gesture as Cancel.
	router.registerUnary(
		"StateService",
		"togglePlanActModeProto",
		async (message: { mode?: unknown; chatContent?: { message?: string; images?: string[]; files?: string[] } }) => {
			// An unnamed mode means Plan: `PLAN` is the proto3 zero value, so the frame the composer sends when
			// switching *into* Plan carries no `mode` key at all. See `readToggledMode`.
			const mode = readToggledMode(message?.mode);
			if (!mode) {
				throw new Error(`togglePlanActModeProto carried a mode this host cannot use: ${JSON.stringify(message?.mode)}`);
			}
			const previousMode = store.get().mode;

			// The desktop's auto-continue, decided before the switch is spent (`SdkModeCoordinator.
			// performTogglePlanActMode`): a switch into Act over a presented plan is the approval, and
			// the rebuilt session gets the plan back right away instead of waiting for the user to ask
			// for it. The evidence is the transcript's own — the latest completion-shaped row is the
			// plan-mode one, and the turn that closed on it is at rest. Searching for both spellings
			// (rather than just requiring the plan one) is the desktop's guard against an accidental
			// act -> plan -> act round trip continuing work on a stale plan.
			const userText = message?.chatContent?.message?.trim() || undefined;
			const userImages = message?.chatContent?.images?.length ? message.chatContent.images : undefined;
			const userFiles = message?.chatContent?.files?.length ? message.chatContent.files : undefined;
			const hasUserContent = !!(userText || userImages || userFiles);
			const latestAssistantResult = (store.get().clineMessages as HostClineMessage[])
				.slice()
				.reverse()
				.find((row) => row.type === "say" && (row.say === "plan_completion_result" || row.say === "completion_result"));
			const phase = tracker.current();
			const planPresented =
				(phase === "idle" || phase === "completed" || phase === "awaiting_followup") &&
				latestAssistantResult?.say === "plan_completion_result" &&
				latestAssistantResult.partial !== true;
			const autoContinue = mode === "act" && planPresented;

			store.patch({ mode });
			persistUserSettings(store, persistSettings, (text) => logger.warn(`[settings] ${text}`));

			// A same-mode tap is a no-op: there is nothing to rebuild, and rebuilding would abort a
			// running turn for a switch that changes nothing (the desktop returns early the same way). A
			// failed rebuild rolls the setting back — the session still has the old mode's tools, and a
			// toggle that disagrees with them is worse than one that refused.
			let continuationSent = false;
			if (mode !== previousMode && agent?.reseedForModeSwitch) {
				try {
					continuationSent = await agent.reseedForModeSwitch(
						{ from: previousMode, to: mode },
						autoContinue ? { text: userText, images: userImages, files: userFiles } : undefined,
					);
				} catch (error) {
					store.patch({ mode: previousMode });
					persistUserSettings(store, persistSettings, (text) => logger.warn(`[settings] ${text}`));
					logger.warn(
						`[settings] mode switch to ${mode} left the live session on ${previousMode}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
			}

			// `value: true` is the page's "consumed": ChatTextArea clears the draft and its attachments
			// because the auto-continue just sent them. `value: false` is "not consumed": the composer
			// keeps them for the user to send.
			const consumed = continuationSent && hasUserContent;
			if (!consumed && userText) {
				// The draft stays in the composer for the user to send — but a dropped gesture should not be
				// invisible, the way `updateSettings` names keys it has nowhere to put.
				logger.warn(
					`[settings] mode switch left the composer's ${userText.length}-character draft untouched; the user sends it`,
				);
			}
			return { value: consumed };
		},
	);

	// Three asks only the app can satisfy: open a link (twice — markdown and the paste preview use two different
	// doors for the same thing), and put text on the clipboard. Each was unregistered, so every one of them rejected
	// with "No handler for …" and the tap looked ignored. Scheme filtering lives on the Kotlin side, which is where
	// an arbitrary scheme would actually be dangerous; here the only question is whether there is anything to open.
	router.registerUnary("UiService", "openUrl", (message: { value?: string }) => openLink(message?.value, "openUrl"));
	router.registerUnary("WebService", "openInBrowser", (message: { value?: string }) =>
		openLink(message?.value, "openInBrowser"),
	);
	router.registerUnary("FileService", "copyToClipboard", (message: { value?: string }) => {
		const text = message?.value;
		if (text === undefined || text === "") {
			throw new Error("copyToClipboard was given nothing to copy");
		}
		if (!copyToClipboard) {
			throw new Error("This build cannot copy: the app did not supply a clipboard.");
		}
		copyToClipboard(text);
		return {};
	});

	// ...and opening a file the transcript named, which lives on the execution target rather than in the app. Both
	// spellings the reused webview uses are registered; see `services/file-service.ts` for why an unregistered one is
	// worse than one that refuses.
	registerFileService(router, {
		...(openFile ? { openFile } : {}),
		...(openImageData ? { openImageData } : {}),
		workspaceRoot: () => primaryWorkspaceRoot(store.get()),
		log: (message) => logger.warn(`[file] ${message}`),
	});

	// The `@` menu in the chat input. Without this the button opens and every keystroke answers an error, which is
	// how a phone reads as "this feature is missing" even though the workspace it wants to point at is right there.
	// Registered unconditionally — with no target attached it answers why the list is empty, so the method is on the
	// router either way (see test/rpc-surface-parity.test.ts).
	const fileSearch = registerFileSearchService(router, {
		target: workspaceListing?.target ?? (() => null),
		...(workspaceListing?.workspaceRoot ? { workspaceRoot: workspaceListing.workspaceRoot } : {}),
		log: (message) => logger.warn(`[file] ${message}`),
	});

	// ...and the "+" button's file picker. The page reads bytes off Android's storage framework and hands them here,
	// because the agent's tools can only open what is inside the workspace. Registered unconditionally for the same
	// reason as the search above: with no target it answers why nothing was attached.
	registerFileUploadService(router, {
		target: uploads?.target ?? (() => null),
		...(uploads?.workspaceRoot ? { workspaceRoot: uploads.workspaceRoot } : {}),
		log: (message) => logger.warn(`[file] ${message}`),
		// A write into the workspace makes every cached listing stale, and the picker should find the new file on the
		// very next keystroke rather than after its TTL.
		onWritten: () => fileSearch.clearListings(),
	});

	// ...and the chunked spelling of the same delivery, for a pick too large to cross the bridge in one frame: the
	// page pushes slices, they accumulate on the phone's disk through the attachment-stream store, and `endUpload`
	// moves the finished file into the workspace in one command. Registered unconditionally like its sibling — with
	// no target or no stream store it answers why the upload cannot proceed rather than leaving the page waiting.
	registerUploadSessionService(router, {
		streams: uploads?.streams ?? (() => undefined),
		target: uploads?.target ?? (() => null),
		...(uploads?.workspaceRoot ? { workspaceRoot: uploads.workspaceRoot } : {}),
		log: (message) => logger.warn(`[file] ${message}`),
		onWritten: () => fileSearch.clearListings(),
	});

	/** Shared by the two spellings of "open this link", so their error text cannot drift apart. */
	function openLink(value: string | undefined, method: string): Record<string, never> {
		const url = value?.trim();
		if (!url) {
			throw new Error(`${method} was given nothing to open`);
		}
		if (!openExternal) {
			throw new Error("This build cannot open links: the app did not supply a browser.");
		}
		openExternal(url);
		return {};
	}

	// The settings screen's "run commands in the background" switch. There is no VS Code terminal here — commands go
	// through Termux — but the mode is real state the page reads back, and answering `KeyValuePair` is what the
	// desktop returns, so the row cannot drift from what was stored.
	router.registerUnary("UiService", "setTerminalExecutionMode", (message: { value?: boolean }) => {
		const vscodeTerminalExecutionMode = readTerminalExecutionMode(
			message?.value === false ? "vscodeTerminal" : "backgroundExec",
		);
		store.patch({ vscodeTerminalExecutionMode });
		persistUserSettings(store, persistSettings, (text) => logger.warn(`[settings] ${text}`));
		return { key: "terminalExecutionModeSet", value: vscodeTerminalExecutionMode };
	});

	return {
		store,
		events,
		tracker,
		tasks,
		history,
		interactions,
		partialMessages,
		attachAgent: (next) => {
			agent = next;
			// Attaching the agent is the first moment the stored session list is reachable — the core bundle
			// loads after this bridge is built — so re-read it here. Nothing else fills `taskHistory` until
			// the user opens the history screen or a task transitions, and the welcome screen renders its
			// recent-chats preview from that field: without this, a fresh launch showed no recent chats
			// until the user visited the history tab and came back. The refresh publishes a new snapshot,
			// so the preview appears whether the page subscribed before or after the attach; detaching
			// (null) must not re-read, and a failed read is logged, not thrown.
			if (next) {
				refreshHistory();
			}
		},
		currentAgent: () => agent,
		// The adapter announces the session id it adopted from the turn's first envelope — same treatment
		// as a TaskService session change: the screen is a live conversation now, and `currentTaskItem`
		// (which the task header's delete button reads) must follow it while the first reply streams. The
		// id itself is re-derived through the `currentSessionId` closure at refresh time, which resolves
		// to the very id just adopted — the adapter sets it before announcing.
		onSessionIdAdopted: () => onScreenSessionChanged(),
	};
}

function parkStream(router: RpcRouter, service: string, method: string, logger: BridgeLogger, reason: string): void {
	logger.warn(`[host-bridge] ${service}/${method} is parked: ${reason}`);
	router.registerStream(service, method, async (_message, _emit, context) => {
		await untilAborted(context.signal);
	});
}
