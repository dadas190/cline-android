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
import type { HostProviderListing } from "./rpc/services/models-service";
import { RpcRouter } from "./rpc/router";
import type { HostAutoApprovalSettings, HostStateSeed } from "./rpc/host-state";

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
	/**
	 * Persists that the user finished the welcome flow, so the next launch does not open it again. Omit it and the
	 * flag lives only in memory — the app then re-onboards on every start.
	 */
	persistWelcomeCompleted?: (completed: boolean) => void;
	/**
	 * Persists auto-approval settings changed on the AutoApproveBar, so a permission granted in one session is
	 * still granted after the app restarts. Omit it and the toggle lives only in memory.
	 */
	persistAutoApprovalSettings?: (settings: HostAutoApprovalSettings) => void;
	/**
	 * The SDK's provider registry (core bundle), which is what fills the settings screen's provider picker. Omit it and
	 * that picker has nothing to offer, so no provider can be chosen from the device.
	 */
	providerListings?: () => Promise<readonly HostProviderListing[]>;
}): AndroidHost {
	const router = new RpcRouter((frame) => options.transport.postFrame(frame));
	const bridge = registerBootServices(router, options.seed ?? {}, options.logger ?? defaultLogger, {
		...(options.providerSettings ? { providerSettings: options.providerSettings } : {}),
		...(options.persistWelcomeCompleted ? { persistWelcomeCompleted: options.persistWelcomeCompleted } : {}),
		...(options.persistAutoApprovalSettings
			? { persistAutoApprovalSettings: options.persistAutoApprovalSettings }
			: {}),
		...(options.providerListings ? { providerListings: options.providerListings } : {}),
	});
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
