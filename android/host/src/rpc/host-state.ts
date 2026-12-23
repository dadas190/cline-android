/**
 * Host-side extension state.
 *
 * The webview applies each snapshot with `setState({ ...stateData })` — a wholesale
 * replace, not a merge (see ExtensionStateContext.tsx). A snapshot that omits a field
 * therefore erases whatever the UI had for it, so this store always produces a
 * *complete* ExtensionState: defaults first, then host overrides, then patches.
 */

export type HostMode = "plan" | "act";

/** Mirrors `AutoApprovalSettings` from the extension's shared types. */
export interface HostAutoApprovalSettings {
	version: number;
	enabled: boolean;
	favorites: string[];
	maxRequests: number;
	actions: {
		readFiles: boolean;
		readFilesExternally?: boolean;
		editFiles: boolean;
		editFilesExternally?: boolean;
		executeSafeCommands?: boolean;
		executeAllCommands?: boolean;
		useBrowser: boolean;
		useMcp: boolean;
	};
	enableNotifications: boolean;
}

/** Mirrors `BrowserSettings`. */
export interface HostBrowserSettings {
	viewport: { width: number; height: number };
	remoteBrowserHost?: string;
	remoteBrowserEnabled?: boolean;
	chromeExecutablePath?: string;
	disableToolUse?: boolean;
	customArgs?: string;
}

/** The state shape posted to the webview. Field names must match `ExtensionState`. */
export interface HostExtensionState {
	version: string;
	/**
	 * The Android release tag at HEAD (e.g. `17-dec-26-85`), shown under the version on the About
	 * page. Always present — empty when the build carried no tag — because the webview seeds the key
	 * and a snapshot missing it would read as `undefined` on first paint.
	 */
	androidBuildTag: string;
	/**
	 * Provider settings as the webview's settings screens read them: the flat `ApiHandlerOptions` keys
	 * (`apiProvider`, `apiKey`, `openAiBaseUrl`, `actModeApiProvider`, `actModeApiModelId`, …). Absent when the
	 * device has no usable `provider.json`; the host fills it at boot and after every settings save so the panel
	 * shows what is actually configured rather than an empty form.
	 */
	apiConfiguration?: Record<string, unknown>;
	clineMessages: unknown[];
	queuedPrompts: unknown[];
	taskHistory: unknown[];
	shouldShowAnnouncement: boolean;
	autoApprovalSettings: HostAutoApprovalSettings;
	browserSettings: HostBrowserSettings;
	preferredLanguage: string;
	mode: HostMode;
	platform: string;
	hostName?: string;
	environment?: "production" | "staging" | "local" | "selfHosted";
	telemetrySetting: string;
	distinctId: string;
	planActSeparateModelsSetting: boolean;
	enableCheckpointsSetting: boolean;
	mcpDisplayMode: string;
	globalClineRulesToggles: Record<string, boolean>;
	localClineRulesToggles: Record<string, boolean>;
	localCursorRulesToggles: Record<string, boolean>;
	localWindsurfRulesToggles: Record<string, boolean>;
	localAgentsRulesToggles: Record<string, boolean>;
	localWorkflowToggles: Record<string, boolean>;
	globalWorkflowToggles: Record<string, boolean>;
	shellIntegrationTimeout: number;
	terminalReuseEnabled: boolean;
	vscodeTerminalExecutionMode: string;
	defaultTerminalProfile: string;
	isNewUser: boolean;
	welcomeViewCompleted: boolean;
	mcpResponsesCollapsed: boolean;
	useAutoCondense: boolean;
	compactionStrategy: string;
	webSearchEnabled: boolean;
	subagentsEnabled: boolean;
	worktreesEnabled: { user: boolean; featureFlag: boolean };
	cloudSessionsAvailable: boolean;
	cloudSessionsEnabled: boolean;
	favoritedModelIds: string[];
	lastDismissedInfoBannerVersion: number;
	lastDismissedModelBannerVersion: number;
	lastDismissedCliBannerVersion: number;
	optOutOfRemoteConfig: boolean;
	remoteConfigAvailable: boolean;
	remoteConfigSettings: Record<string, unknown>;
	/**
	 * The Cline provider wind-down stage — `{ stage: "paused" | "warning" | "removed", announcement? }`
	 * or undefined — published from the core bundle's flags port, the same field the extension
	 * publishes from `getStateToPostToWebview.ts`. The webview derives every retirement UI from it via
	 * `clineProviderCapabilities` (`useClineProviderCapabilities`), so it is forwarded verbatim; the
	 * host itself treats it as opaque data and interprets it only through the flags port's `checkGate`.
	 * Absent when no flags port is attached — a bundle older than the feature, or a build with no
	 * PostHog key baked in — which is full functionality.
	 */
	clineProviderStage?: unknown;
	backgroundCommandRunning: boolean;
	foregroundCommandRunning: boolean;
	backgroundEditEnabled: boolean;
	showFeatureTips: boolean;
	globalSkillsToggles: Record<string, boolean>;
	localSkillsToggles: Record<string, boolean>;
	workspaceRoots: Array<{ path: string; id?: string }>;
	primaryRootIndex: number;
	isMultiRootWorkspace: boolean;
	multiRootSetting: { user: boolean; featureFlag: boolean };
	hooksEnabled: boolean;
	/** Stamped by the store on every snapshot; the webview drops stale versions. */
	stateVersion?: number;
	epoch?: number;
	[key: string]: unknown;
}

/**
 * The state keys that are the user's preferences, and so survive a restart.
 *
 * Lives next to `HostExtensionState` rather than in the settings mapper because the type below derives from
 * it: adding a setting means adding it here once, and both the file it persists to and the seed that reads
 * it back follow. Excluded on purpose are the transcript/runtime fields (`clineMessages`, `turnState`,
 * `backgroundCommandRunning`, …) and the availability flags the host computes for itself
 * (`cloudSessionsAvailable`, `remoteConfigAvailable`) — a hand-editable file must not be able to fake those.
 */
export const PERSISTED_STATE_KEYS = [
	"mode",
	"preferredLanguage",
	"telemetrySetting",
	"planActSeparateModelsSetting",
	"enableCheckpointsSetting",
	"mcpResponsesCollapsed",
	"mcpDisplayMode",
	"shellIntegrationTimeout",
	"terminalReuseEnabled",
	"vscodeTerminalExecutionMode",
	"defaultTerminalProfile",
	"hooksEnabled",
	"worktreesEnabled",
	"cloudSessionsEnabled",
	"subagentsEnabled",
	"useAutoCondense",
	"webSearchEnabled",
	"compactionStrategy",
	"browserSettings",
	"backgroundEditEnabled",
	"optOutOfRemoteConfig",
	"showFeatureTips",
	"multiRootSetting",
	"favoritedModelIds",
	"lastDismissedInfoBannerVersion",
	"lastDismissedModelBannerVersion",
	"lastDismissedCliBannerVersion",
] as const;

/** What `settings.json` holds: the preference slice of state, all of it optional. */
export type HostUserSettings = Partial<Pick<HostExtensionState, (typeof PERSISTED_STATE_KEYS)[number]>>;

/**
 * Keep only the known preference keys off a restored file.
 *
 * The file is 0600 and app-owned, but it is still plain JSON someone can edit or an older build can leave
 * behind, and spreading it wholesale into state would let it overwrite the transcript, `turnState`, or the
 * availability flags the host computes for itself. Values are taken as they came — each consumer already
 * validates its own kind in `settings-map.ts`.
 */
export function sanitizeUserSettings(restored: unknown): HostUserSettings {
	const settings: Record<string, unknown> = {};
	if (!restored || typeof restored !== "object") {
		return settings;
	}
	for (const key of PERSISTED_STATE_KEYS) {
		const value = (restored as Record<string, unknown>)[key];
		if (value !== undefined) {
			settings[key] = value;
		}
	}
	return settings;
}

/**
 * What this host ships with — deliberately stricter than the desktop (see `AutoApprovalSettings.ts` in
 * `apps/vscode/src/shared`, where nearly everything is on). On a phone, nothing edits files or runs commands
 * until the user turns those capabilities on.
 *
 * `version` is 2 rather than 1 because of how the webview decides whether to believe a snapshot: it keeps its
 * own bundled defaults at version 1 and adopts incoming settings only when `incomingVersion > currentVersion`
 * (`ExtensionStateContext.tsx:442`). At version 1 these settings lost every one of those comparisons, so the
 * AutoApproveBar rendered the desktop's permissive defaults — "Read, Edit, Web Fetch, MCP" — while this host
 * held `editFiles: false` and prompted for every edit. The bar advertised a permission the host did not have.
 * Starting above 1 makes the first snapshot win; later user toggles arrive with higher versions still.
 */
const DEFAULT_AUTO_APPROVAL_SETTINGS: HostAutoApprovalSettings = {
	version: 2,
	enabled: true,
	favorites: [],
	maxRequests: 20,
	actions: {
		readFiles: true,
		readFilesExternally: false,
		editFiles: false,
		editFilesExternally: false,
		// Deliberately stricter than the VS Code host: on a phone nothing edits files or
		// runs commands until the user turns those capabilities on in settings.
		executeSafeCommands: false,
		executeAllCommands: false,
		useBrowser: false,
		useMcp: false,
	},
	enableNotifications: true,
};

const DEFAULT_BROWSER_SETTINGS: HostBrowserSettings = {
	viewport: { width: 900, height: 600 },
	remoteBrowserEnabled: false,
	remoteBrowserHost: "http://localhost:9222",
	chromeExecutablePath: "",
	disableToolUse: true,
	customArgs: "",
};

export interface HostStateSeed {
	/**
	 * Version string shown in settings. The app passes the extension version — the same number VS
	 * Code's About page shows, baked from `apps/vscode/package.json` at build time — falling back to
	 * the APK's versionName.
	 */
	version?: string;
	/**
	 * The Android release tag at HEAD (e.g. `17-dec-26-85`), baked by gradle at build time and shown
	 * under the version on the About page. Empty when the build carried no tag.
	 */
	androidBuildTag?: string;
	/** `process.platform`-style id; the app passes "android". */
	platform?: string;
	hostName?: string;
	/** Absolute workspace root on the execution target. */
	workspaceRoot?: string;
	mode?: HostMode;
	/**
	 * The provider the device is configured with, in the flat `ApiHandlerOptions` shape the webview's settings
	 * screens read (`apiProvider`, `apiKey`, `openAiBaseUrl`, …). Optional because a device with no `provider.json`
	 * genuinely has nothing to show; without it the API settings panel opens blank and the user cannot tell
	 * "unset" from "the host never told me".
	 */
	apiConfiguration?: Record<string, unknown>;
	/**
	 * Whether this device is past the welcome flow — because a usable provider is configured, or because the
	 * user finished onboarding and that was persisted. The webview opens onboarding whenever the snapshot says
	 * false (`ExtensionStateContext` sets `showWelcome` straight from it), so seeding it false made every launch
	 * put "Getting started" over a working, configured app.
	 */
	welcomeViewCompleted?: boolean;
	/**
	 * Auto-approval settings restored from disk, as the user last left them.
	 *
	 * The desktop keeps these in global state; without a file behind them here, a permission granted on the
	 * bar evaporates when the app is killed and the next launch prompts for everything again — which reads to
	 * the user exactly like the toggle being ignored. Every field is optional because what comes off disk may
	 * have been written by an older build: it is merged over the shipped defaults, never replaces them.
	 */
	autoApprovalSettings?: {
		version?: number;
		enableNotifications?: boolean;
		actions?: Partial<HostAutoApprovalSettings["actions"]>;
	};
	/**
	 * The user's other preferences, restored from `settings.json`.
	 *
	 * Same reasoning as `autoApprovalSettings`: the desktop keeps these in global state, and a phone that
	 * forgets them every launch looks like it is ignoring the settings screen. Filtered through
	 * `sanitizeUserSettings` so a stray key in the file cannot reach the transcript or the availability flags.
	 */
	settings?: HostUserSettings;
}

/** Restored settings over shipped defaults, field by field so a partial file cannot blank the rest. */
function mergeAutoApprovalSettings(
	restored: HostStateSeed["autoApprovalSettings"],
): HostAutoApprovalSettings {
	if (!restored) {
		return DEFAULT_AUTO_APPROVAL_SETTINGS;
	}
	return {
		...DEFAULT_AUTO_APPROVAL_SETTINGS,
		...restored,
		// A stored file with no version would land at 0 and lose the webview's adoption comparison forever.
		version: restored.version ?? DEFAULT_AUTO_APPROVAL_SETTINGS.version,
		actions: { ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions, ...(restored.actions ?? {}) },
	};
}

function buildSeed(seed: HostStateSeed): HostExtensionState {
	// Shipped defaults first, then what the user last chose. Restored settings win over the `seed.mode`
	// convenience too: the file is the newer statement of intent.
	const restored = sanitizeUserSettings(seed.settings);
	return {
		version: seed.version ?? "",
		androidBuildTag: seed.androidBuildTag ?? "",
		clineMessages: [],
		queuedPrompts: [],
		taskHistory: [],
		shouldShowAnnouncement: false,
		autoApprovalSettings: mergeAutoApprovalSettings(seed.autoApprovalSettings),
		browserSettings: DEFAULT_BROWSER_SETTINGS,
		preferredLanguage: "English",
		mode: seed.mode ?? "act",
		...(seed.apiConfiguration ? { apiConfiguration: seed.apiConfiguration } : {}),
		platform: seed.platform ?? "unknown",
		hostName: seed.hostName ?? "Cline for Android",
		environment: "production",
		telemetrySetting: "unset",
		distinctId: "",
		planActSeparateModelsSetting: false,
		enableCheckpointsSetting: false,
		mcpDisplayMode: "rich",
		globalClineRulesToggles: {},
		localClineRulesToggles: {},
		localCursorRulesToggles: {},
		localWindsurfRulesToggles: {},
		localAgentsRulesToggles: {},
		localWorkflowToggles: {},
		globalWorkflowToggles: {},
		shellIntegrationTimeout: 4000,
		terminalReuseEnabled: true,
		vscodeTerminalExecutionMode: "backgroundExec",
		defaultTerminalProfile: "default",
		// Both halves of "has this device been set up": `welcomeViewCompleted` is what makes the webview skip
		// onboarding, `isNewUser` is its mirror for anything that only wants to know whether to onboard.
		isNewUser: !seed.welcomeViewCompleted,
		welcomeViewCompleted: seed.welcomeViewCompleted ?? false,
		mcpResponsesCollapsed: false,
		useAutoCondense: true,
		// Agentic, matching what the SDK and the desktop both default to (`readCompactionStrategyGlobally()`
		// falls back to "agentic", and `createContextCompactionPrepareTurn` treats a missing strategy as
		// agentic), so an untouched device shows "Agentic" in the settings panel exactly as the desktop does.
		// Basic is the lossy deterministic fold — tool results and everything but the three newest assistant
		// answers are dropped — and a long session that keeps compacting with it forgets its own work and
		// repeats it. It stays one explicit choice away: `javet-entry.ts` maps only the exact value "basic".
		compactionStrategy: "agentic",
		webSearchEnabled: false,
		subagentsEnabled: false,
		worktreesEnabled: { user: false, featureFlag: false },
		cloudSessionsAvailable: false,
		cloudSessionsEnabled: false,
		favoritedModelIds: [],
		lastDismissedInfoBannerVersion: 0,
		lastDismissedModelBannerVersion: 0,
		lastDismissedCliBannerVersion: 0,
		optOutOfRemoteConfig: true,
		remoteConfigAvailable: false,
		remoteConfigSettings: {},
		backgroundCommandRunning: false,
		foregroundCommandRunning: false,
		// Inline diffs on by default — the one place this flag is read is `ChatRow.tsx`, which swaps the plain code
		// accordion for `DiffEditRow` on edit/create rows. Nothing here executes on it: no tool, no approval rule,
		// no SDK path (`grep backgroundEditEnabled sdk/packages/*/src` is empty), so unlike the auto-approval
		// defaults this is a rendering preference and the safe direction is the informative one. Reviewing a change
		// as a diff rather than a blob of SEARCH/REPLACE text matters most on a phone, where the whole point of the
		// approval card is deciding from what fits on screen. Users can still turn it off — it is in
		// `PERSISTED_STATE_KEYS`, so the choice survives a restart.
		backgroundEditEnabled: true,
		showFeatureTips: false,
		globalSkillsToggles: {},
		localSkillsToggles: {},
		workspaceRoots: seed.workspaceRoot ? [{ path: seed.workspaceRoot, id: seed.workspaceRoot }] : [],
		primaryRootIndex: 0,
		isMultiRootWorkspace: false,
		multiRootSetting: { user: false, featureFlag: false },
		hooksEnabled: false,
		...restored,
	};
}

/**
 * The workspace path rows and file RPCs should treat as home: the primary root, falling back to the only one.
 *
 * Both sides of that need to agree. A tool row shortens `/data/.../proj/src/a.ts` to `src/a.ts` against this path,
 * and tapping it sends `src/a.ts` back to `FileService/openFileRelativePath`, which has to resolve it the same way —
 * two different notions of "the workspace" would make every tap miss the file. Empty when no execution target was
 * configured, in which case callers show absolute paths and refuse to open anything.
 */
export function primaryWorkspaceRoot(state: Pick<HostExtensionState, "workspaceRoots" | "primaryRootIndex">): string {
	const roots = state.workspaceRoots ?? [];
	if (roots.length === 0) {
		return "";
	}
	const primary = roots[state.primaryRootIndex ?? 0];
	return (primary ?? roots[0])?.path ?? "";
}

export type StateListener = (snapshotJson: string) => void;

/**
 * Holds the host state and notifies subscribers with a serialized snapshot.
 *
 * `subscribeToState` carries JSON (`State.state_json`) rather than a structured proto
 * message, so the snapshot is serialized per change — but it is no longer serialized *whole*.
 * The transcript (`clineMessages`) is the one field that grows without bound with the length of
 * the conversation, and re-serializing all of it on every patch is what killed long chats on
 * device: see [SnapshotEmitter] for the arithmetic and why a per-subscriber delta is safe to send.
 * Every other field still ships complete on every snapshot — `ExtensionStateContext` applies those
 * with a wholesale `setState`, where an omitted field erases what the UI had (see the file header).
 */
export class HostStateStore {
	private state: HostExtensionState;
	private version = 0;
	/**
	 * The transcript fence, owned by the store so rows and snapshots can never disagree about it.
	 *
	 * The webview merges same-epoch transcripts and never truncates them (a snapshot that happens to be
	 * missing a message must not erase one the stream already delivered), which means the only way to
	 * replace a conversation is to raise the fence. With this pinned at 1 — as it was while the adapter
	 * stamped every row itself — `clineMessages: []` was a no-op on screen and a cleared task kept
	 * showing its old transcript.
	 */
	private transcriptEpoch = 1;
	/**
	 * One emitter per subscriber, each holding that page's own transcript baseline. What a
	 * notification carries is per-subscriber now (the delta), so the set holds the emitters rather
	 * than delivery closures over one shared string.
	 */
	private readonly emitters = new Set<SnapshotEmitter>();

	constructor(seed: HostStateSeed = {}) {
		this.state = buildSeed(seed);
	}

	/** A deep copy, so callers cannot mutate stored state through a returned reference. */
	get(): HostExtensionState {
		return structuredClone(this.state);
	}

	/**
	 * The entire state as one JSON string — transcript included, every row.
	 *
	 * Only the two places that legitimately need all of it go through here: the snapshot a new
	 * subscriber is seeded with (its page starts empty) and `StateService/getLatestState`.
	 * Steady-state notifications are [SnapshotEmitter]'s, which diff the transcript per subscriber.
	 *
	 * No `structuredClone` first, as this used to do: stringifying reads the state and mutates
	 * nothing, so the deep copy duplicated the whole conversation on every call for no protection —
	 * and the transcript is the biggest thing in the state, so in a long chat that copy was a heap
	 * spike on its own, before a single byte crossed the bridge.
	 */
	snapshotJson(): string {
		return JSON.stringify(this.state);
	}

	/** The fence current rows must carry. Producers stamp with this rather than inventing one. */
	getTranscriptEpoch(): number {
		return this.transcriptEpoch;
	}

	/** Shallow-merge top-level fields, bump `stateVersion`, and notify. Returns the version. */
	patch(changes: Partial<HostExtensionState>): number {
		const next: HostExtensionState = { ...this.state, ...changes };
		this.version += 1;
		next.stateVersion = this.version;
		next.epoch = next.epoch ?? this.transcriptEpoch;
		// An unstamped row reads as epoch 0 to the webview's reducer and is dropped as stale, so partial
		// rows and approval prompts (which mint their own rows without a fence) would never render.
		// Stamping here means a producer cannot forget to.
		//
		// The array is rebuilt only when a row actually lacks the fence. Mapping unconditionally handed
		// out a new array on every patch — including a `turnState`-only one that never touched the
		// transcript — and reference identity is what [SnapshotEmitter] uses to skip a transcript it has
		// already sent, so the unconditional rebuild would defeat the delta on the most common patch of
		// a turn. Rows that already carry an epoch keep their identity either way, so nothing downstream
		// can tell the difference.
		if (Array.isArray(next.clineMessages)) {
			const rows = next.clineMessages as Array<Record<string, unknown>>;
			if (rows.some((row) => row && typeof row === "object" && row.epoch === undefined)) {
				next.clineMessages = rows.map((row) =>
					row && typeof row === "object" && row.epoch === undefined ? { ...row, epoch: next.epoch } : row,
				);
			}
		}
		this.state = next;
		this.notify();
		return this.version;
	}

	/**
	 * Replace the transcript instead of merging into it: raise the fence, then publish.
	 *
	 * Call this whenever the conversation on screen is meant to change wholesale — a cleared task, a new
	 * task — because at the same epoch the webview only ever adds rows.
	 */
	beginTranscript(changes: Partial<HostExtensionState> = {}): number {
		this.transcriptEpoch += 1;
		return this.patch({ ...changes, epoch: this.transcriptEpoch });
	}

	/**
	 * Register a subscriber. Each one gets its own [SnapshotEmitter]: a snapshot per patch whose
	 * `clineMessages` carries only the rows *that* subscriber has not seen yet, diffed against what
	 * its page was seeded with. The baseline is seeded from the current state here, which is what
	 * makes the registration-time full emit of `subscribeToState` (see `state-service.ts`) and the
	 * first notification after it agree — the page is handed the whole transcript once, on
	 * registration, and only deltas from then on.
	 */
	subscribe(listener: StateListener): () => void {
		const emitter = new SnapshotEmitter(this.state, this.transcriptEpoch, listener);
		this.emitters.add(emitter);
		return () => {
			this.emitters.delete(emitter);
		};
	}

	private notify(): void {
		if (this.emitters.size === 0) {
			return;
		}
		// A copy of the set: a listener may unsubscribe from inside its own delivery (a failed
		// webview bridge tearing its stream down mid-notify), and mutating a Set while iterating it
		// is how a snapshot goes to a subscriber that has already left.
		for (const emitter of [...this.emitters]) {
			emitter.deliver(this.state);
		}
	}

	/**
	 * Re-emit the whole snapshot — transcript included — to every current subscriber, whatever their
	 * deltas. The repair half of the delta protocol: `MainActivity` stops delivering frames to a
	 * hidden page and queues them, and the queue evicts when it fills ([EarlyFrameQueue]'s bounds) —
	 * with deltas, an evicted frame is a row change nothing would resend, so the page would keep a
	 * stale tool row or a missing paragraph for the rest of the conversation. On resume, after
	 * anything at all was dropped, the app asks for this instead: one whole snapshot, arriving after
	 * the replayed queue, converges the page on what the store holds (the reducer merges by `ts`
	 * and never truncates).
	 *
	 * The repair frame consumes a fresh `stateVersion` on the way out. The page's reducer ignores a
	 * snapshot at or below the version it has already applied (`applyStateSnapshot`'s gate), and a
	 * resume emits this **before** replaying the queued frames — so every replayed frame is older
	 * than what the repair just applied and the gates short-circuit them to the identical state
	 * object (zero re-renders) instead of outvoting the repair. Consuming a number here is safe, and
	 * the next `patch` continues from it, keeping versions monotonic, because `stateVersion` is a
	 * fence token and nothing else — the reducer gate and the replica copy are its only consumers.
	 */
	resyncFullTranscript(): void {
		if (this.emitters.size === 0) {
			return;
		}
		this.version += 1;
		this.state = { ...this.state, stateVersion: this.version };
		for (const emitter of [...this.emitters]) {
			emitter.resync(this.state);
		}
	}
}

/** The `ts` a transcript row is identified by, or undefined when it does not carry one. */
const transcriptRowTs = (row: unknown): number | undefined => {
	const ts = (row as { ts?: unknown } | null | undefined)?.ts;
	return typeof ts === "number" && Number.isFinite(ts) ? ts : undefined;
};

/**
 * The row's JSON minus `seq` — the diff's notion of "the same row".
 *
 * `seq` is a freshness stamp, not content: `display-mapping`'s `emit` re-stamps every row on every
 * projection pass, from the adapter's shared monotonic counter (the one partials and closers draw
 * from, so a row that ships always outranks any partial for the same `ts`). Comparing it made every
 * row look changed on every pass: the 12-16 device log carried 83 wholesale-sized ~11 MB "deltas" in
 * seven minutes on a 5,400-row conversation — one per agent event, each a Java-heap spike and a full
 * JSON parse on the page, which is the lag a long chat actually felt after the crash fix.
 *
 * Dropping it is safe because the reducer only reads `seq` to choose between copies of the same
 * `ts` (higher wins, `messageReducer.applyMessage`): a row whose content did not change needs no
 * fresher copy on the page, and its older `seq` there cannot block one — the next copy that has to
 * win is a content change, and that row ships carrying the counter's latest value.
 */
const rowContentKey = (row: unknown): string => {
	if (row !== null && typeof row === "object" && (row as { seq?: unknown }).seq !== undefined) {
		const { seq: _seq, ...content } = row as Record<string, unknown>;
		return JSON.stringify(content);
	}
	return JSON.stringify(row);
};

/**
 * One subscriber's share of the state notifications: a full-state snapshot whose transcript is
 * the delta *this* subscriber has not seen yet.
 *
 * Why the transcript is diffed at all — the crash this answers. A long chat's `clineMessages` runs
 * to tens of megabytes (every tool row, every pasted file, every screenshot's base64), and every
 * patch used to re-serialize all of it — a `turnState` flip, a settings toggle, one finished
 * paragraph — into a single `stateJson` string. That string crosses Javet into a Java `String`
 * (copy one), gets `JSONObject.quote`d into the `evaluateJavascript` literal (copy two) and is
 * concatenated into the script (copy three): a 25 MB conversation became a ~75-100 MB spike in the
 * app heap per notification, several times per turn, against a 256 MB growth limit. The device did
 * what a heap that full does — GC thrashed, frames were skipped, and the process died of
 * `OutOfMemoryError` in `MainActivity.deliverFrame` (logcat of 12-16: four crashes in an hour,
 * 21-47 MB failed allocations each, heap pinned at 236/256 MB with every collection freeing
 * kilobytes).
 *
 * Why a delta is safe — the webview's own contract (`messageReducer.ts`, `ExtensionStateContext`):
 * within one epoch the replica merges rows by `ts` (higher `seq` wins) and *never truncates*, so a
 * snapshot missing rows the page already has changes nothing on screen; only a newer epoch replaces
 * the transcript wholesale (`resetTo`), which is exactly when this emitter sends all of it. The
 * store bumps `stateVersion` on every patch, so each delta still passes the reducer's version gate.
 *
 * The three paths, in the order they fire:
 *  - a patch that did not touch `clineMessages` (same array reference — `turnState`, `mode`,
 *    settings): an empty transcript delta. This is the common case mid-turn, and the frame is now
 *    the size of the rest of the state, not of the conversation.
 *  - a patch that did (a new row, a tool row completing, a retag): rows are serialized and compared
 *    against what this subscriber last saw; only changed or new rows ship. A row with no `ts` has
 *    no identity to diff against, so it ships every time rather than risk being merged away. The
 *    comparison drops `seq` ([rowContentKey]): the projection re-stamps it on every row every pass,
 *    and counting it as content turned every transcript patch into a whole-transcript frame.
 *  - an epoch raised by `beginTranscript` (new task, history load, clear): the full transcript —
 *    the page is about to `resetTo` with it, and a delta there would reset the replica to only the
 *    changed rows. The baseline is rebuilt from those rows.
 *
 * The baseline (`shippedByTs`) holds one content-keyed copy per row (`seq` excluded) — about one
 * transcript's worth of strings, in the V8 heap. That is native memory and was never the thing
 * dying; the Java heap is. It is cleared on every wholesale emission, so it cannot grow across
 * conversations.
 */
class SnapshotEmitter {
	private readonly shippedByTs = new Map<number, string>();
	private shippedRows: unknown[] | null = null;
	private lastEpoch: number;

	constructor(
		seed: HostExtensionState,
		seedEpoch: number,
		private readonly listener: StateListener,
	) {
		// Seeded with what the subscriber is about to be handed in full: `subscribeToState` emits a
		// `snapshotJson()` the moment a subscriber registers, so the baseline starts at exactly what
		// that page has, and the first notification after it diffs against it. Before any patch has
		// run, `state.epoch` is unset and the store's fence is the epoch the page will see stamped.
		this.lastEpoch = seed.epoch ?? seedEpoch;
		this.shippedRows = Array.isArray(seed.clineMessages) ? seed.clineMessages : null;
		if (Array.isArray(seed.clineMessages)) {
			this.track(seed.clineMessages);
		}
	}

	/** One notification: the whole state, with this subscriber's transcript delta in place of the rows it has. */
	readonly deliver = (state: HostExtensionState): void => {
		const rows = Array.isArray(state.clineMessages) ? state.clineMessages : [];
		const epoch = state.epoch ?? this.lastEpoch;
		this.emit(state, rows, epoch !== this.lastEpoch);
		this.lastEpoch = epoch;
	};

	/**
	 * The repair path ([HostStateStore.resyncFullTranscript]): a whole snapshot regardless of what
	 * this subscriber's baseline says. The baseline is rebuilt from the rows it carried, so the next
	 * notification diffs against the state the page was just converged onto.
	 */
	readonly resync = (state: HostExtensionState): void => {
		this.emit(state, Array.isArray(state.clineMessages) ? state.clineMessages : [], true);
	};

	private emit(state: HostExtensionState, rows: unknown[], wholesale: boolean): void {
		let messageRows: unknown[];
		if (wholesale) {
			// The fence moved, or the page missed frames: it replaces or repairs its replica with
			// whatever this snapshot carries, so it has to carry all of it. Baseline rebuilt from the
			// same rows.
			messageRows = rows;
			this.shippedByTs.clear();
			this.track(rows);
		} else if (this.shippedRows !== rows) {
			const changed: unknown[] = [];
			for (const row of rows) {
				// Compared without `seq`: the projection re-stamps it on every pass, and it is
				// freshness, not content — see [rowContentKey].
				const serialized = rowContentKey(row);
				const ts = transcriptRowTs(row);
				if (ts === undefined || this.shippedByTs.get(ts) !== serialized) {
					changed.push(row);
				}
				if (ts !== undefined) {
					this.shippedByTs.set(ts, serialized);
				}
			}
			messageRows = changed;
		} else {
			// The very array the subscriber last saw: the patch moved something else. An empty delta —
			// the page keeps every row it has (the reducer never truncates), and the frame costs the
			// conversation nothing.
			messageRows = [];
		}
		this.shippedRows = rows;
		this.listener(JSON.stringify({ ...state, clineMessages: messageRows }));
	}

	private track(rows: unknown[]): void {
		for (const row of rows) {
			const ts = transcriptRowTs(row);
			if (ts !== undefined) {
				this.shippedByTs.set(ts, rowContentKey(row));
			}
		}
	}
}
