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

const DEFAULT_AUTO_APPROVAL_SETTINGS: HostAutoApprovalSettings = {
	version: 1,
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
}


function buildSeed(seed: HostStateSeed): HostExtensionState {
	return {
		version: seed.version ?? "",
		clineMessages: [],
		queuedPrompts: [],
		taskHistory: [],
		shouldShowAnnouncement: false,
		autoApprovalSettings: DEFAULT_AUTO_APPROVAL_SETTINGS,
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
		mcpDisplayMode: "collapsed",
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
		compactionStrategy: "basic",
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
		backgroundEditEnabled: false,
		showFeatureTips: false,
		globalSkillsToggles: {},
		localSkillsToggles: {},
		workspaceRoots: seed.workspaceRoot ? [{ path: seed.workspaceRoot, id: seed.workspaceRoot }] : [],
		primaryRootIndex: 0,
		isMultiRootWorkspace: false,
		multiRootSetting: { user: false, featureFlag: false },
		hooksEnabled: false,
	};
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
