/**
 * `UiService` handlers: the boot handshake plus the event streams the page opens at startup — the navigation
 * buttons, and the two that carry a payload (`addToInput`, `showWebview`).
 *
 * `initializeWebview` returns `Empty` — it is only a "the webview is alive" signal; the
 * actual data arrives over `StateService.subscribeToState`.
 */

import { untilAborted, type RpcRouter } from "../router";
import {
	UI_EVENTS,
	type UiEventBus,
	type UiEventName,
	type UiValueEventName,
	type UiValueEventPayload,
} from "../ui-events";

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

	// Two more streams the page opens on every boot, which carry something rather than just "it happened".
	// Neither had a handler, so each launch logged "No streaming handler for UiService/…" twice and the webview
	// treated the feature as dead. Registering them costs nothing and gives the app somewhere to push to:
	// `bridge.events.emit("addToInput", text)` fills the composer, `emit("showWebview", preserveFocus)` raises it.
	registerValueStream(router, events, "addToInput", "subscribeToAddToInput", (payload) => ({
		value: typeof payload === "string" ? payload : "",
	}));
	registerValueStream(router, events, "showWebview", "subscribeToShowWebview", (payload) => ({
		preserveEditorFocus: Boolean(payload),
	}));
}

/** The same shape as `registerEventStream`, for the channels whose frames carry a payload. */
function registerValueStream(
	router: RpcRouter,
	events: UiEventBus,
	name: UiValueEventName,
	method: string,
	toFrame: (payload: UiValueEventPayload | undefined) => Record<string, unknown>,
): void {
	router.registerStream("UiService", method, async (_message, emit, context) => {
		const unsubscribe = events.subscribe(name, (payload) => emit(toFrame(payload)));
		try {
			await untilAborted(context.signal);
		} finally {
			unsubscribe();
		}
	});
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
