/**
 * `StateService` handlers — the channel the webview renders from.
 *
 * Shapes verified against proto/cline/state.proto and the extension's own handler
 * (`src/core/controller/state/subscribeToState.ts`): a `State` message is `{ stateJson }`,
 * the snapshot goes out immediately on subscribe, and the stream stays open.
 */

import type { HostAutoApprovalSettings, HostStateStore, HostUserSettings } from "../host-state";
import {
	applyUpdateSettingsRequest,
	persistUserSettings,
	readTelemetrySetting,
	type UpdateSettingsRequestShape,
} from "../settings-map";
import { untilAborted, type RpcRouter } from "../router";

export interface StateServiceDeps {
	store: HostStateStore;
	/**
	 * Persists that the user finished the welcome flow, so the next launch does not open it again. Omit it and the
	 * flag lives only in memory — the app then re-onboards on every start.
	 */
	persistWelcomeCompleted?: (completed: boolean) => void;
	/**
	 * Persists auto-approval settings changed on the AutoApproveBar, so a permission the user granted survives the
	 * app being killed. Optional like `persistWelcomeCompleted`: without it the toggle still works for this session
	 * and is forgotten after.
	 */
	persistAutoApprovalSettings?: (settings: HostAutoApprovalSettings) => void;
	/**
	 * Persists the preference slice (`userSettingsOf`) after any write that changes it — the settings screen's
	 * toggles, a mode switch, a dismissed banner, a favorited model. This is the host's stand-in for global state.
	 */
	persistSettings?: (settings: HostUserSettings) => void;
	/**
	 * Saves provider config when `updateSettings` carries it. Provider config belongs to the provider store, not
	 * the settings bag, and only the boot layer that owns `provider.json` can write it — so this comes in from
	 * `boot-services.ts` rather than being reimplemented here.
	 */
	saveApiConfiguration?: (payload: unknown) => Promise<unknown>;
	log?: (message: string) => void;
}

/**
 * End (or restart) the welcome flow: patch the live snapshot, then write it down.
 *
 * Two things reach for this. `StateService/setWelcomeViewCompleted` is the page saying it is done; a Cline sign-in
 * that succeeds while onboarding is open is the host saying so, which is what the desktop does in
 * `SdkAuthService.markWelcomeViewCompleted`. Both need both halves: patching the store alone means the next launch
 * re-opens onboarding over a configured app, and writing the file alone leaves the page sitting on "Almost there!"
 * until the app restarts — the snapshot is the only thing that moves `showWelcome` (`ExtensionStateContext`).
 *
 * A failed write must not fail its caller: the user has already moved on, and an error frame reads worse than a
 * welcome flow that repeats.
 */
export function applyWelcomeViewCompleted(
	store: HostStateStore,
	completed: boolean,
	persistWelcomeCompleted?: (completed: boolean) => void,
	log: (message: string) => void = () => {},
): void {
	store.patch({ welcomeViewCompleted: completed });
	if (!persistWelcomeCompleted) {
		return;
	}
	try {
		persistWelcomeCompleted(completed);
	} catch (error) {
		log(`could not persist welcomeViewCompleted=${completed}: ${String(error)}`);
	}
}

export function registerStateService(router: RpcRouter, deps: StateServiceDeps): void {
	const {
		store,
		persistWelcomeCompleted,
		persistAutoApprovalSettings,
		persistSettings,
		saveApiConfiguration,
		log = () => {},
	} = deps;

	const persistPreferences = (): void => persistUserSettings(store, persistSettings, log);

	router.registerStream("StateService", "subscribeToState", async (_message, emit, context) => {
		const unsubscribe = store.subscribe((stateJson) => emit({ stateJson }));
		try {
			emit({ stateJson: store.snapshotJson() });
			await untilAborted(context.signal);
		} finally {
			unsubscribe();
		}
	});

	router.registerUnary("StateService", "getLatestState", () => ({ stateJson: store.snapshotJson() }));

	// Terminal profiles are a VS Code concept; the host always runs through Termux.
	router.registerUnary("StateService", "getAvailableTerminalProfiles", () => ({ profiles: [] }));

	router.registerUnary("StateService", "setWelcomeViewCompleted", (message: { value?: boolean }) => {
		applyWelcomeViewCompleted(store, Boolean(message?.value), persistWelcomeCompleted, (m) =>
			console.warn(`[state] ${m}`),
		);
		return {};
	});

	// The AutoApproveBar's toggles land here. `version` is what the webview bumps on every change, and it is
	// also what the webview compares against before believing a snapshot back (see the note on
	// `DEFAULT_AUTO_APPROVAL_SETTINGS`), so echo the incoming one rather than inventing a different number.
	router.registerUnary("StateService", "updateAutoApprovalSettings", (message: AutoApprovalSettingsRequestShape) => {
		const current = store.get().autoApprovalSettings;
		const next: HostAutoApprovalSettings = {
			...current,
			version: message?.version ?? current.version + 1,
			enableNotifications: message?.enableNotifications ?? current.enableNotifications,
			actions: mergeActions(current.actions, message?.actions),
		};
		store.patch({ autoApprovalSettings: next });
		// Same rule as the welcome flag: a failed write must not fail the RPC. The toggle is live in this
		// session either way; only its survival past a restart depends on the file.
		if (persistAutoApprovalSettings) {
			try {
				persistAutoApprovalSettings(next);
			} catch (error) {
				console.warn(`[state] could not persist autoApprovalSettings: ${String(error)}`);
			}
		}
		return {};
	});

	// Every toggle in the settings screens lands here — `settings-map.ts` has why it is a table and what it
	// refuses to apply. `apiConfiguration` is split off first: provider config belongs to the provider store,
	// and a credential save that fails should fail the RPC rather than half-apply a settings write.
	router.registerUnary("StateService", "updateSettings", async (message: UpdateSettingsRequestShape) => {
		if (message?.apiConfiguration !== undefined) {
			if (!saveApiConfiguration) {
				throw new Error("This host has no provider settings store; cannot save API configuration.");
			}
			await saveApiConfiguration(message.apiConfiguration);
		}
		const { patch, ignored } = applyUpdateSettingsRequest(store.get(), message);
		if (ignored.length > 0) {
			// A dropped setting is otherwise invisible: the toggle moves, the RPC answers Empty, and the value
			// snaps back on the next snapshot. Say which key went nowhere and why.
			log(`updateSettings carried keys this host has nowhere to put: ${ignored.join(", ")}`);
		}
		if (Object.keys(patch).length > 0) {
			store.patch(patch);
			persistPreferences();
		}
		return {};
	});

	// The star in the model picker. `favoritedModelIds` rides out in the snapshot so the row repaints from the
	// patch; the write is what makes it survive a restart.
	router.registerUnary("StateService", "toggleFavoriteModel", (message: { value?: string }) => {
		const modelId = message?.value;
		if (!modelId) {
			throw new Error("toggleFavoriteModel requires a model id");
		}
		const current = store.get().favoritedModelIds ?? [];
		const favoritedModelIds = current.includes(modelId)
			? current.filter((id) => id !== modelId)
			: [...current, modelId];
		store.patch({ favoritedModelIds });
		persistPreferences();
		return {};
	});

	// Banner dismissal. The webview decides whether to show a banner from the `lastDismissed*Version` fields of
	// the snapshot, so without these the same banner returns on every launch however often it is closed.
	for (const [method, key] of BANNER_VERSION_KEYS) {
		router.registerUnary("StateService", method, (message: { value?: number | string }) => {
			const version = Number(message?.value ?? 0);
			if (!Number.isFinite(version)) {
				throw new Error(`${method} requires a version number`);
			}
			store.patch({ [key]: version });
			persistPreferences();
			return {};
		});
	}

	// Banners come from a service this host does not run (`banners` is never in the snapshot), so there is nothing
	// to dismiss. Answering Empty keeps the control from erroring over a banner that was never shown.
	router.registerUnary("StateService", "dismissBanner", () => ({}));

	// Older, single-purpose siblings of `updateSettings`. The settings UI still calls these directly in places, and
	// each writes a field this host already carries, so there is no reason for them to fail.
	router.registerUnary("StateService", "updateTerminalReuseEnabled", (message: { value?: boolean }) => {
		if (typeof message?.value !== "boolean") {
			throw new Error("updateTerminalReuseEnabled needs a boolean");
		}
		store.patch({ terminalReuseEnabled: message.value });
		persistPreferences();
		return {};
	});

	router.registerUnary("StateService", "updateTelemetrySetting", (message: { setting?: unknown }) => {
		const telemetrySetting = readTelemetrySetting(message?.setting);
		if (!telemetrySetting) {
			throw new Error(`updateTelemetrySetting carried a setting this host cannot read: ${JSON.stringify(message?.setting)}`);
		}
		store.patch({ telemetrySetting });
		persistPreferences();
		return {};
	});

	// Analytics with nowhere to go, and a flush with nothing pending: the host writes its state through synchronously,
	// so acknowledging both keeps the settings UI from erroring over plumbing this platform does not have.
	router.registerUnary("StateService", "trackBannerEvent", () => ({}));
	router.registerUnary("StateService", "flushPendingState", () => ({}));
}

/** `updateSettings`' banner bookkeeping: one RPC per banner kind, one state field each. */
const BANNER_VERSION_KEYS: ReadonlyArray<readonly [string, string]> = [
	["updateInfoBannerVersion", "lastDismissedInfoBannerVersion"],
	["updateModelBannerVersion", "lastDismissedModelBannerVersion"],
	["updateCliBannerVersion", "lastDismissedCliBannerVersion"],
];

/** `AutoApprovalSettingsRequest` as JSON: flat fields, camelCase (proto3 optional => omit if absent). */
interface AutoApprovalSettingsRequestShape {
	version?: number;
	enableNotifications?: boolean;
	actions?: Partial<HostAutoApprovalSettings["actions"]>;
}

/** Only overwrite the flags the request actually carries. */
function mergeActions(
	current: HostAutoApprovalSettings["actions"],
	patch: AutoApprovalSettingsRequestShape["actions"],
): HostAutoApprovalSettings["actions"] {
	if (!patch) {
		return current;
	}
	const next = { ...current };
	for (const flag of ACTION_FLAGS) {
		const value = patch[flag];
		if (typeof value === "boolean") {
			next[flag] = value;
		}
	}
	return next;
}

const ACTION_FLAGS = ["readFiles", "editFiles", "useBrowser", "useMcp", "executeSafeCommands"] as const;
