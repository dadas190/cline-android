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
	/** Version string shown in settings; the app passes BuildConfig versionName. */
	version?: string;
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
 * message, so serializing once per change and sharing the string across subscribers is
 * both cheaper and identical to what the extension does.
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
	private readonly listeners = new Set<StateListener>();

	constructor(seed: HostStateSeed = {}) {
		this.state = buildSeed(seed);
	}

	/** A deep copy, so callers cannot mutate stored state through a returned reference. */
	get(): HostExtensionState {
		return structuredClone(this.state);
	}

	/** The exact string subscribers receive. */
	snapshotJson(): string {
		return JSON.stringify(this.get());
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
		if (Array.isArray(next.clineMessages)) {
			next.clineMessages = (next.clineMessages as Array<Record<string, unknown>>).map((row) =>
				row && typeof row === "object" && row.epoch === undefined ? { ...row, epoch: next.epoch } : row,
			);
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

	subscribe(listener: StateListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notify(): void {
		if (this.listeners.size === 0) {
			return;
		}
		const snapshot = this.snapshotJson();
		for (const listener of this.listeners) {
			listener(snapshot);
		}
	}
}
