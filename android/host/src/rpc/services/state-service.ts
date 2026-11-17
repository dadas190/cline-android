/**
 * `StateService` handlers — the channel the webview renders from.
 *
 * Shapes verified against proto/cline/state.proto and the extension's own handler
 * (`src/core/controller/state/subscribeToState.ts`): a `State` message is `{ stateJson }`,
 * the snapshot goes out immediately on subscribe, and the stream stays open.
 */

import type { HostAutoApprovalSettings, HostStateStore } from "../host-state";
import { untilAborted, type RpcRouter } from "../router";

export function registerStateService(
	router: RpcRouter,
	store: HostStateStore,
	persistWelcomeCompleted?: (completed: boolean) => void,
	/**
	 * Persists auto-approval settings so a permission the user granted survives the app being killed. Optional
	 * like `persistWelcomeCompleted`: without it the toggle still works for this session and is forgotten after.
	 */
	persistAutoApprovalSettings?: (settings: HostAutoApprovalSettings) => void,
): void {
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
		const completed = Boolean(message?.value);
		store.patch({ welcomeViewCompleted: completed });
		// Patching the store alone means the next launch forgets it and re-opens onboarding over a configured
		// app, so write through. A failed write must not fail the RPC: the webview has already moved on to the
		// chat screen, and an error frame there reads worse than a welcome flow that repeats.
		if (persistWelcomeCompleted) {
			try {
				persistWelcomeCompleted(completed);
			} catch (error) {
				console.warn(`[state] could not persist welcomeViewCompleted=${completed}: ${String(error)}`);
			}
		}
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
}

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
