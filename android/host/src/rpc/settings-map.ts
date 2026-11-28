/**
 * `StateService/updateSettings` — the request behind almost every toggle in the settings screens.
 *
 * The desktop handler (`apps/vscode/src/core/controller/state/updateSettings.ts`) is a chain of ~25
 * `if (request.x !== undefined)` blocks, each writing one global-state key. Here the same mapping is a
 * table, because two things about it are mechanical and want to be checked rather than read:
 *
 * - **Only keys the request actually carries may be applied.** proto3 optional fields are omitted when
 *   unset, and the webview sends one or two per save; applying `undefined` would blank everything else.
 * - **The values arrive in wire shape, not TS shape.** Enums come through as either the protobufjs name
 *   (`"ACT"`) or the number (`1`) depending on how the frame was encoded, and `worktreesEnabled` is a
 *   boolean on the wire but `{ user, featureFlag }` in state. Each entry coerces its own kind.
 *
 * Keys the request carries that this host has nowhere to put are returned as `ignored` so the caller can
 * log them — a silently dropped setting is how the auto-approval version-gate bug hid.
 */

import { PERSISTED_STATE_KEYS, type HostExtensionState, type HostMode, type HostUserSettings } from "./host-state";

/** The subset of `UpdateSettingsRequest` this host understands, in the JSON shape the webview sends. */
export interface UpdateSettingsRequestShape {
	telemetrySetting?: string;
	preferredLanguage?: string;
	planActSeparateModelsSetting?: boolean;
	enableCheckpointsSetting?: boolean;
	mcpResponsesCollapsed?: boolean;
	mcpDisplayMode?: string | number;
	mode?: string | number;
	shellIntegrationTimeout?: number | string;
	terminalReuseEnabled?: boolean;
	vscodeTerminalExecutionMode?: string;
	hooksEnabled?: boolean;
	worktreesEnabled?: boolean;
	cloudSessionsEnabled?: boolean;
	subagentsEnabled?: boolean;
	useAutoCondense?: boolean;
	webSearchEnabled?: boolean;
	compactionStrategy?: string;
	browserSettings?: Partial<HostExtensionState["browserSettings"]>;
	defaultTerminalProfile?: string;
	backgroundEditEnabled?: boolean;
	optOutOfRemoteConfig?: boolean;
	showFeatureTips?: boolean;
	multiRootEnabled?: boolean;
	/** Handled by the caller: saving provider config goes through the provider store, not the state bag. */
	apiConfiguration?: unknown;
}

export interface SettingsUpdate {
	/** Fields to merge into `HostExtensionState`. */
	patch: Record<string, unknown>;
	/** Request keys with no home on this host, for the log line. */
	ignored: string[];
}

const boolean = (value: unknown): unknown => (typeof value === "boolean" ? value : undefined);
const string = (value: unknown): unknown => (typeof value === "string" && value.length > 0 ? value : undefined);
const number = (value: unknown): unknown => {
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
};

/** `PlanActMode.PLAN`/"PLAN"/0/"plan" all mean "plan"; anything else is not a mode we can accept. */
export function readMode(value: unknown): HostMode | undefined {
	const key = typeof value === "number" ? ["plan", "act"][value] : String(value ?? "").toLowerCase();
	return key === "plan" || key === "act" ? key : undefined;
}

/**
 * The mode a `togglePlanActModeProto` request asks for, where an absent field means Plan.
 *
 * `PLAN` is the proto3 zero value of `PlanActMode`, and protobufjs leaves default-valued fields out when it turns a
 * message into JSON — so the frame the composer sends when switching *into* Plan carries no `mode` key at all. Only a
 * device shows this: a hand-written test object can spell `{ mode: 0 }`, so every unit test passed while tapping
 * "Plan" on a phone answered an error frame nobody displayed. The other caller (`MarkdownBlock`'s "Act Mode" link)
 * always names ACT, so an unnamed toggle request can only mean Plan — which is also what the desktop's `fromJSON`
 * decode of the same frame yields. A mode that *is* named and cannot be read still comes back undefined, so a
 * malformed request stays loud rather than silently moving the composer.
 */
export function readToggledMode(value: unknown): HostMode | undefined {
	return value === undefined ? "plan" : readMode(value);
}

/** `McpDisplayMode` as the webview's string spelling (`rich` | `plain` | `markdown`). */
function readMcpDisplayMode(value: unknown): string | undefined {
	const key = typeof value === "number" ? ["rich", "plain", "markdown"][value] : String(value ?? "").toLowerCase();
	return key === "rich" || key === "plain" || key === "markdown" ? key : undefined;
}

function readCompactionStrategy(value: unknown): string | undefined {
	return value === "basic" || value === "agentic" ? value : undefined;
}

/** `TelemetrySettingEnum` (`UNSET`/`ENABLED`/`DISABLED`, or 0/1/2) as the state's lowercase spelling. */
export function readTelemetrySetting(value: unknown): string | undefined {
	const key = typeof value === "number" ? ["unset", "enabled", "disabled"][value] : String(value ?? "").toLowerCase();
	return key === "unset" || key === "enabled" || key === "disabled" ? key : undefined;
}

/**
 * The terminal execution mode, in the two-value spelling the desktop uses: `"backgroundExec"`, or
 * `"vscodeTerminal"` for everything else it bothers to name. Mirrors `updateSettings.ts`, which normalizes rather
 * than validating — a request naming any other mode means "not background", not "reject".
 */
export function readTerminalExecutionMode(value: unknown): string | undefined {
	if (typeof value !== "string" || value === "") {
		return undefined;
	}
	return value === "backgroundExec" ? "backgroundExec" : "vscodeTerminal";
}

/** One entry per request key the host can honor; the coerced value lands under the same key. */
const FIELDS: Record<string, { read(value: unknown): unknown }> = {
	telemetrySetting: { read: readTelemetrySetting },
	preferredLanguage: { read: string },
	planActSeparateModelsSetting: { read: boolean },
	enableCheckpointsSetting: { read: boolean },
	mcpResponsesCollapsed: { read: boolean },
	mcpDisplayMode: { read: readMcpDisplayMode },
	mode: { read: readMode },
	shellIntegrationTimeout: { read: number },
	terminalReuseEnabled: { read: boolean },
	vscodeTerminalExecutionMode: { read: readTerminalExecutionMode },
	hooksEnabled: { read: boolean },
	cloudSessionsEnabled: { read: boolean },
	subagentsEnabled: { read: boolean },
	useAutoCondense: { read: boolean },
	webSearchEnabled: { read: boolean },
	compactionStrategy: { read: readCompactionStrategy },
	defaultTerminalProfile: { read: string },
	backgroundEditEnabled: { read: boolean },
	optOutOfRemoteConfig: { read: boolean },
	showFeatureTips: { read: boolean },
};
export function applyUpdateSettingsRequest(
	state: HostExtensionState,
	request: UpdateSettingsRequestShape | undefined,
): SettingsUpdate {
	const patch: Record<string, unknown> = {};
	const ignored: string[] = [];
	if (!request || typeof request !== "object") {
		return { patch, ignored };
	}

	for (const [key, field] of Object.entries(FIELDS)) {
		const raw = (request as Record<string, unknown>)[key];
		if (raw === undefined) {
			continue;
		}
		const value = field.read(raw);
		if (value === undefined) {
			ignored.push(`${key}=${JSON.stringify(raw)}`);
			continue;
		}
		patch[key] = value;
	}

	// The shapes that are not a straight copy: booleans the state keeps in a wrapper, and a nested object
	// that merges rather than replaces (the webview often sends only `disableToolUse`, or only the viewport).
	if (typeof request.worktreesEnabled === "boolean") {
		patch.worktreesEnabled = { ...state.worktreesEnabled, user: request.worktreesEnabled };
	}
	if (request.browserSettings && typeof request.browserSettings === "object") {
		patch.browserSettings = mergeBrowserSettings(state.browserSettings, request.browserSettings);
	}
	// Multi-root has no phone equivalent; recording the choice still keeps the toggle from snapping back,
	// which is exactly what a dropped write looks like on screen.
	if (typeof request.multiRootEnabled === "boolean") {
		patch.multiRootSetting = { ...state.multiRootSetting, user: request.multiRootEnabled };
	}

	return { patch, ignored };
}

function mergeBrowserSettings(
	current: HostExtensionState["browserSettings"],
	patch: Partial<HostExtensionState["browserSettings"]>,
): HostExtensionState["browserSettings"] {
	const next = { ...current, viewport: { ...current.viewport } };
	if (typeof patch.disableToolUse === "boolean") {
		next.disableToolUse = patch.disableToolUse;
	}
	if (typeof patch.remoteBrowserEnabled === "boolean") {
		next.remoteBrowserEnabled = patch.remoteBrowserEnabled;
	}
	if (typeof patch.remoteBrowserHost === "string") {
		next.remoteBrowserHost = patch.remoteBrowserHost;
	}
	if (typeof patch.chromeExecutablePath === "string") {
		next.chromeExecutablePath = patch.chromeExecutablePath;
	}
	if (typeof patch.customArgs === "string") {
		next.customArgs = patch.customArgs;
	}
	const viewport = patch.viewport as { width?: unknown; height?: unknown } | undefined;
	if (viewport && typeof viewport === "object") {
		const width = Number(viewport.width);
		const height = Number(viewport.height);
		if (Number.isFinite(width) && width > 0) {
			next.viewport.width = width;
		}
		if (Number.isFinite(height) && height > 0) {
			next.viewport.height = height;
		}
	}
	return next;
}
/**
 * The user-editable slice of state, in the shape `settings.json` holds and the seed reads back.
 *
 * Derived from live state rather than accumulated per-write, so the file is always a complete picture: a
 * settings file you can read and edit by hand beats a diff of every toggle that was ever flipped.
 */
/**
 * Persist the preference slice without ever failing the caller.
 *
 * Both `StateService/updateSettings` and the Plan/Act toggle need this, and the rule is the same for both:
 * the change is already live in the store, so a write that fails must not turn into an error frame on a
 * toggle the user can see working. What it must do is say so — a preference silently lost across a restart
 * is otherwise indistinguishable from one the host never applied.
 */
export function persistUserSettings(
	store: { get(): HostExtensionState },
	persist: ((settings: HostUserSettings) => void) | undefined,
	log: (message: string) => void,
): void {
	if (!persist) {
		return;
	}
	try {
		persist(userSettingsOf(store.get()));
	} catch (error) {
		log(`could not persist settings: ${String(error)}`);
	}
}

export function userSettingsOf(state: HostExtensionState): HostUserSettings {
	const settings: Record<string, unknown> = {};
	for (const key of PERSISTED_STATE_KEYS) {
		const value = (state as Record<string, unknown>)[key];
		if (value !== undefined) {
			settings[key] = value;
		}
	}
	return settings;
}

