/**
 * Boot-path service registration.
 *
 * `registerBootServices` installs everything the reused webview needs to paint a usable
 * first screen: the state snapshot stream, the UI event streams, and placeholder
 * ("parked") subscriptions for features whose backend does not exist yet. A parked
 * stream stays open and emits nothing — the webview keeps its own defaults instead of
 * receiving an error frame — and logs once at registration so the gap stays visible.
 */

import { HostStateStore, type HostStateSeed } from "./host-state";
import { untilAborted, type RpcRouter } from "./router";
import { registerStateService } from "./services/state-service";
import { registerUiService } from "./services/ui-service";
import { UiEventBus } from "./ui-events";

export interface BridgeLogger {
	warn(message: string): void;
}

export interface HostBridge {
	store: HostStateStore;
	events: UiEventBus;
}

const consoleLogger: BridgeLogger = {
	warn: (message) => console.warn(message),
};

export function registerBootServices(
	router: RpcRouter,
	seed: HostStateSeed = {},
	logger: BridgeLogger = consoleLogger,
): HostBridge {
	const store = new HostStateStore(seed);
	const events = new UiEventBus();

	registerStateService(router, store);
	registerUiService(router, events);

	// Message streaming belongs to the SDK turn-state adapter; until it lands the webview
	// simply receives no partial messages.
	parkStream(router, "UiService", "subscribeToPartialMessage", logger, "no turn-state adapter yet");
	// No MCP servers are managed by the host yet.
	parkStream(router, "McpService", "subscribeToMcpServers", logger, "no MCP host integration yet");

	return { store, events };
}

function parkStream(router: RpcRouter, service: string, method: string, logger: BridgeLogger, reason: string): void {
	logger.warn(`[host-bridge] ${service}/${method} is parked: ${reason}`);
	router.registerStream(service, method, async (_message, _emit, context) => {
		await untilAborted(context.signal);
	});
}
