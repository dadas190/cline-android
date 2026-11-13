/**
 * `UiService` handlers: the boot handshake plus the navigation event streams.
 *
 * `initializeWebview` returns `Empty` — it is only a "the webview is alive" signal; the
 * actual data arrives over `StateService.subscribeToState`.
 */

import { untilAborted, type RpcRouter } from "../router";
import { UI_EVENTS, type UiEventBus, type UiEventName } from "../ui-events";

/** Streams that carry `stream Empty`; each maps to one navigation button in the app. */
const EMPTY_STREAM_METHODS: Record<UiEventName, string> = {
	mcpButtonClicked: "subscribeToMcpButtonClicked",
	marketplaceButtonClicked: "subscribeToMarketplaceButtonClicked",
	historyButtonClicked: "subscribeToHistoryButtonClicked",
	chatButtonClicked: "subscribeToChatButtonClicked",
	accountButtonClicked: "subscribeToAccountButtonClicked",
	settingsButtonClicked: "subscribeToSettingsButtonClicked",
	worktreesButtonClicked: "subscribeToWorktreesButtonClicked",
};

export function registerUiService(router: RpcRouter, events: UiEventBus): void {
	router.registerUnary("UiService", "initializeWebview", () => ({}));

	// The host has no announcements to show until there is a release-notes source.
	router.registerUnary("UiService", "onDidShowAnnouncement", () => ({ value: false }));

	router.registerUnary("UiService", "scrollToSettings", (message: { value?: string }) => ({
		key: "scrollToSettings",
		value: message?.value ?? "",
	}));

	for (const name of UI_EVENTS) {
		registerEventStream(router, events, name, EMPTY_STREAM_METHODS[name]);
	}
}

function registerEventStream(router: RpcRouter, events: UiEventBus, name: UiEventName, method: string): void {
	router.registerStream("UiService", method, async (_message, emit, context) => {
		const unsubscribe = events.subscribe(name, () => emit({}));
		try {
			await untilAborted(context.signal);
		} finally {
			unsubscribe();
		}
	});
}
