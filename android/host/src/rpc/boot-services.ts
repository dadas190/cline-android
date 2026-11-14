/**
 * Boot-path service registration.
 *
 * `registerBootServices` installs everything the reused webview needs to paint a usable
 * first screen: the state snapshot stream, the UI event streams, and placeholder
 * ("parked") subscriptions for features whose backend does not exist yet. A parked
 * stream stays open and emits nothing — the webview keeps its own defaults instead of
 * receiving an error frame — and logs once at registration so the gap stays visible.
 */

import { TurnTracker } from "../agent/turn-tracker";
import { AskCoordinator } from "../agent/approvals";
import type { AgentClient } from "../agent/agent-client";
import { HostStateStore, type HostStateSeed } from "./host-state";
import { untilAborted, type RpcRouter } from "./router";
import { registerStateService } from "./services/state-service";
import { registerTaskService } from "./services/task-service";
import { registerUiService } from "./services/ui-service";
import { UiEventBus } from "./ui-events";

export interface BridgeLogger {
	warn(message: string): void;
}

export interface HostBridge {
	store: HostStateStore;
	events: UiEventBus;
	tracker: TurnTracker;
	tasks: ReturnType<typeof registerTaskService>;
	/**
	 * Pending approval/question prompts. Pass `bridge.interactions.requestToolApproval` (and
	 * `.askQuestion`) into `ClineCore`'s capabilities so tool gating renders in the webview;
	 * `TaskService.askResponse` settles them.
	 */
	interactions: AskCoordinator;
	/**
	 * Installs the SDK-backed agent. Until then, task RPCs answer with a clear
	 * "no agent client attached" error instead of pretending a task started.
	 */
	attachAgent(agent: AgentClient | null): void;
	/** The currently attached agent, for lifecycle owners that must dispose it. */
	currentAgent(): AgentClient | null;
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
	const tracker = new TurnTracker(store);
	const interactions = new AskCoordinator({
		store,
		tracker,
		log: (message) => logger.warn(`[approvals] ${message}`),
	});
	let agent: AgentClient | null = null;

	registerStateService(router, store);
	registerUiService(router, events);
	const tasks = registerTaskService(router, {
		store,
		tracker,
		getAgent: () => agent,
		interactions,
	});

	// Streaming text/reasoning rides on state snapshots (`PartialStream` patches `clineMessages`),
	// so the separate partial-message channel the desktop host uses stays unused here.
	parkStream(router, "UiService", "subscribeToPartialMessage", logger, "streaming is delivered through state snapshots");
	// No MCP servers are managed by the host yet.
	parkStream(router, "McpService", "subscribeToMcpServers", logger, "no MCP host integration yet");

	return {
		store,
		events,
		tracker,
		tasks,
		interactions,
		attachAgent: (next) => {
			agent = next;
		},
		currentAgent: () => agent,
	};
}

function parkStream(router: RpcRouter, service: string, method: string, logger: BridgeLogger, reason: string): void {
	logger.warn(`[host-bridge] ${service}/${method} is parked: ${reason}`);
	router.registerStream(service, method, async (_message, _emit, context) => {
		await untilAborted(context.signal);
	});
}
