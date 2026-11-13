/**
 * `StateService` handlers — the channel the webview renders from.
 *
 * Shapes verified against proto/cline/state.proto and the extension's own handler
 * (`src/core/controller/state/subscribeToState.ts`): a `State` message is `{ stateJson }`,
 * the snapshot goes out immediately on subscribe, and the stream stays open.
 */

import type { HostAutoApprovalSettings, HostStateStore } from "../host-state";
import { untilAborted, type RpcRouter } from "../router";

export function registerStateService(router: RpcRouter, store: HostStateStore): void {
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
		store.patch({ welcomeViewCompleted: Boolean(message?.value) });
		return {};
	});

	router.registerUnary("StateService", "updateAutoApprovalSettings", (message: AutoApprovalSettingsRequestShape) => {
		const current = store.get().autoApprovalSettings;
		store.patch({
			autoApprovalSettings: {
				...current,
				version: message?.version ?? current.version + 1,
				enableNotifications: message?.enableNotifications ?? current.enableNotifications,
				actions: mergeActions(current.actions, message?.actions),
			},
		});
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
