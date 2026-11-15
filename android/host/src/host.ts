/**
 * Composition root for the Android host.
 *
 * This is what the Javet/Kotlin layer calls: it wires the RPC router to a transport, boots
 * the webview-facing services, and optionally attaches the SDK-backed agent. Everything
 * below stays free of Android APIs — the transport is an interface, so the whole host runs
 * (and is tested) on plain JS.
 */

import type { AgentClient } from "./agent/agent-client";
import { isHostInbound, type HostInbound, type HostOutbound } from "./protocol";
import { registerBootServices, type BridgeLogger, type HostBridge, type ProviderSettingsWriter } from "./rpc/boot-services";
import { RpcRouter } from "./rpc/router";
import type { HostStateSeed } from "./rpc/host-state";

export interface HostTransport {
	/** Deliver one frame to the webview. Receives a serializable object; JSON is Kotlin's job. */
	postFrame(frame: HostOutbound): void;
	/** Receive messages from the webview. Strings are parsed as JSON before dispatch. */
	onMessage(handler: (raw: unknown) => void): () => void;
}

export interface AndroidHost {
	router: RpcRouter;
	bridge: HostBridge;
	/** Dispatch a message that did not arrive through the transport (tests, native callers). */
	handle(inbound: HostInbound): Promise<void>;
	dispose(): Promise<void>;
}

export function createAndroidHost(options: {
	transport: HostTransport;
	seed?: HostStateSeed;
	logger?: BridgeLogger;
	/** SDK-backed agent; omit until ClineCore is wired and task RPCs will fail loudly. */
	agent?: AgentClient;
	/**
	 * Persists provider settings saved from the webview's settings screen. Omit it and those RPCs answer with an
	 * error frame — better than accepting a save that goes nowhere.
	 */
	providerSettings?: ProviderSettingsWriter;
}): AndroidHost {
	const router = new RpcRouter((frame) => options.transport.postFrame(frame));
	const bridge = registerBootServices(
		router,
		options.seed ?? {},
		options.logger ?? defaultLogger,
		options.providerSettings,
	);
	if (options.agent) {
		bridge.attachAgent(options.agent);
	}

	const stopListening = options.transport.onMessage((raw) => {
		const message = typeof raw === "string" ? parseJson(raw) : raw;
		if (!isHostInbound(message)) {
			options.logger?.warn("[host-bridge] Ignoring a message that is not a grpc_request or grpc_request_cancel");
			return;
		}
		void router.handle(message);
	});

	return {
		router,
		bridge,
		handle: (inbound) => router.handle(inbound),
		dispose: async () => {
			stopListening();
			router.cancelAll();
			const agent = bridge.currentAgent();
			bridge.attachAgent(null);
			await agent?.dispose?.();
		},
	};
}

const defaultLogger: BridgeLogger = {
	warn: (message) => console.warn(message),
};

function parseJson(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}
