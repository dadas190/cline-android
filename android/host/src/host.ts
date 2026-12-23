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
import {
	registerBootServices,
	type BootServiceHooks,
	type BridgeLogger,
	type HostBridge,
	type ProviderSettingsWriter,
} from "./rpc/boot-services";
import type { HostProviderListing } from "./rpc/services/models-service";
import type { ClineAccountBridge } from "./rpc/services/account-service";
import { RpcRouter } from "./rpc/router";
import type { HostAutoApprovalSettings, HostStateSeed, HostUserSettings } from "./rpc/host-state";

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
	 * Persists the preference slice behind the settings screens — every toggle, the Plan/Act choice, dismissed
	 * banners, favorited models. This is what the desktop keeps in global state; without it those writes are
	 * forgotten at app kill and the next launch shows defaults, which reads to a user as the settings screen
	 * being ignored. Omit it and they live only in memory.
	 */
	persistSettings?: (settings: HostUserSettings) => void;
	/**
	 * Opens a URL in the platform's browser. The host runtime has no browser of its own, and the reused webview
	 * asks for this from onboarding's action cards, a file path in a tool row, and the account card. Omit it and
	 * those RPCs answer that this build cannot open links — which is what a host without one should say.
	 */
	openExternal?: (url: string) => void;
	/** Puts text on the platform clipboard: the copy button on a response or a code block. */
	copyToClipboard?: (text: string) => void;
	/**
	 * Shows a file the transcript named — a filename tapped in a diff header, or a read card's path. The path is
	 * absolute on the execution target, where the file lives, so this is not something the app can do with a Uri of
	 * its own; today the wiring streams the bytes off the target into a copy on the phone and opens that. Omit it and
	 * both RPCs say this build cannot open files, which beats a tap that fails inside the page.
	 */
	openFile?: (absolutePath: string) => void | Promise<void>;
	/**
	 * Hands one image's base64 payload and MIME type to the phone, see `rpc/services/file-service.ts`. Omit it and
	 * an image tap says this build cannot open images, which beats a tap that fails inside the page.
	 */
	openImageData?: (fileName: string, mime: string, base64: string) => Promise<void>;
	/**
	 * The SDK's provider registry (core bundle), which is what fills the settings screen's provider picker. Omit it and
	 * that picker has nothing to offer, so no provider can be chosen from the device.
	 */
	providerListings?: () => Promise<readonly HostProviderListing[]>;
	/**
	 * Cline account sign-in: the WorkOS device-code halves plus the credential store, which live in the core bundle.
	 * `AccountService/accountLoginClicked` and the auth-status stream run on this; omit it and signing in answers
	 * that this build cannot, leaving the webview signed out (see `rpc/services/account-service.ts`).
	 */
	clineAccount?: ClineAccountBridge;
	/**
	 * A provider's model list, from the SDK catalog in the core bundle. This is what every picker on the reused page
	 * reads; omit it and `resolveProviderModels` answers "no catalog", which a dropdown tolerates and ClinePass's card
	 * grid does not (see `rpc/services/models-service.ts`).
	 */
	providerModels?: BootServiceHooks["providerModels"];
	/** Cline's curated recommended / free / ClinePass lists, for the featured cards on those panels. */
	clineRecommendedModels?: BootServiceHooks["clineRecommendedModels"];
	/** Stored credentials the SDK holds for a provider — the Cline account token behind `cline` / `cline-pass`. */
	storedProviderAuth?: BootServiceHooks["storedProviderAuth"];
	/**
	 * The execution target behind the chat input's `@` menu (see `rpc/services/file-search.ts`). Read lazily, because
	 * the router is built before a workspace exists; omit it and the menu answers that there is nowhere to look rather
	 * than showing an empty project.
	 */
	workspaceListing?: BootServiceHooks["workspaceListing"];
	/**
	 * Where a file picked outside the workspace (the `+` button's picker) gets written — see
	 * `rpc/services/file-upload.ts`. Omit it and attaching a file answers that this build cannot.
	 */
	uploads?: BootServiceHooks["uploads"];
	/**
	 * Every turn-phase transition. Forwarded straight to the boot services' `TurnTracker`, which is where every phase
	 * is decided; this host's only use for it is Android's keep-alive (a foreground service plus a wake lock, so a
	 * minimized app keeps making progress). Omit it and turns behave exactly as they always did.
	 */
	onTurnState?: BootServiceHooks["onTurnState"];
	/**
	 * The execution target's own Cline install, as a session source (see `agent/remote-sessions.ts`): the history
	 * list merges its sessions in, opening one copies it to this device, and a settled turn mirrors this device's
	 * copy back. Read lazily like `workspaceListing`; omit it and history is this phone's alone.
	 */
	remoteSessions?: BootServiceHooks["remoteSessions"];
	/**
	 * The Cline provider wind-down port; forwarded to the boot services so a sign-in re-polls the
	 * flags for the account, the way the extension does. Omit and the boot-time stage stands until
	 * the next launch.
	 */
	clineProviderFlags?: BootServiceHooks["clineProviderFlags"];
}): AndroidHost {
	const router = new RpcRouter((frame) => options.transport.postFrame(frame));
	const bridge = registerBootServices(router, options.seed ?? {}, options.logger ?? defaultLogger, {
		...(options.providerSettings ? { providerSettings: options.providerSettings } : {}),
		...(options.persistWelcomeCompleted ? { persistWelcomeCompleted: options.persistWelcomeCompleted } : {}),
		...(options.persistAutoApprovalSettings
			? { persistAutoApprovalSettings: options.persistAutoApprovalSettings }
			: {}),
		...(options.persistSettings ? { persistSettings: options.persistSettings } : {}),
		...(options.openExternal ? { openExternal: options.openExternal } : {}),
		...(options.copyToClipboard ? { copyToClipboard: options.copyToClipboard } : {}),
		...(options.openFile ? { openFile: options.openFile } : {}),
		...(options.openImageData ? { openImageData: options.openImageData } : {}),
		...(options.providerListings ? { providerListings: options.providerListings } : {}),
		...(options.clineAccount ? { clineAccount: options.clineAccount } : {}),
		...(options.providerModels ? { providerModels: options.providerModels } : {}),
		...(options.clineRecommendedModels ? { clineRecommendedModels: options.clineRecommendedModels } : {}),
		...(options.storedProviderAuth ? { storedProviderAuth: options.storedProviderAuth } : {}),
		...(options.workspaceListing ? { workspaceListing: options.workspaceListing } : {}),
		...(options.uploads ? { uploads: options.uploads } : {}),
		...(options.onTurnState ? { onTurnState: options.onTurnState } : {}),
		...(options.remoteSessions ? { remoteSessions: options.remoteSessions } : {}),
		...(options.clineProviderFlags ? { clineProviderFlags: options.clineProviderFlags } : {}),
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
