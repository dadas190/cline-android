import platformConfigs from "./platform-configs.json"

export interface PlatformConfig {
	type: PlatformType
	messageEncoding: MessageEncoding
	showNavbar: boolean
	postMessage: PostMessageFunction
	encodeMessage: MessageEncoder
	decodeMessage: MessageDecoder
	togglePlanActKeys: string
	supportsTerminalMentions: boolean
	supportsThirdPartyNotices: boolean
}

export enum PlatformType {
	VSCODE = 0,
	STANDALONE = 1,
}

function stringToPlatformType(name: string): PlatformType {
	const mapping: Record<string, PlatformType> = {
		vscode: PlatformType.VSCODE,
		standalone: PlatformType.STANDALONE,
	}
	if (name in mapping) {
		return mapping[name]
	}
	console.error("Unknown platform:", name)
	// Default to VSCode for unknown types
	return PlatformType.VSCODE
}

// Internal type for JSON structure (not exported)
type PlatformConfigJson = {
	messageEncoding: "none" | "json"
	showNavbar: boolean
	postMessageHandler: "vscode" | "standalone"
	togglePlanActKeys: string
	supportsTerminalMentions: boolean
	supportsThirdPartyNotices: boolean
}

type PlatformConfigs = Record<string, PlatformConfigJson>

// Global type declarations for postMessage and vscode API
declare global {
	interface Window {
		// This is the post message handler injected by JetBrains.
		// !! Do not change the name of the handler without updating it on
		// the JetBrains side as well. !!
		standalonePostMessage?: (message: string) => void
		/**
		 * Injected by Android's `MainActivity`: carries this page's gRPC frames to the host runtime. Its presence is also
		 * how the page knows it runs under an Android host that owns screens of its own — see
		 * `hooks/useSystemBackNavigation.ts`, which offers Back the workspace chooser only when this exists.
		 */
		ClineAndroid?: { postMessage(message: string): void }
		/**
		 * The page's answer to a hardware/gesture Back press, asked by hosts that have no history to pop —
		 * currently Android's `MainActivity`. See `SystemBackAnswer` for the three replies. Registered in
		 * `hooks/useSystemBackNavigation.ts`.
		 */
		__clineHandleSystemBack?: () => SystemBackAnswer
	}
	function acquireVsCodeApi(): any
}

/**
 * What one Back press did, reported to the host that asked.
 *
 *  - `"handled"`: the page closed something — a full-screen view, or a conversation returning to the base screen.
 *  - `"workspace"`: the base screen was already up, so the next level out belongs to the host: show the workspace
 *    chooser. Android's `MainActivity` answers by launching `WorkspaceSelectorActivity`.
 *  - `"exit"`: nothing left for the page to dismiss and no host screen to ask for — do what Back means by default
 *    (leave the app). Reached on hosts without a chooser, after the "press back again" warning.
 */
export type SystemBackAnswer = "handled" | "workspace" | "exit"

// Initialize the vscode API if available
const vsCodeApi = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null

// Expose the VSCode API for debug harness access
if (vsCodeApi && typeof window !== "undefined") {
	;(window as any).__clineVsCodeApi = vsCodeApi
}

// Implementations for post message handling
const postMessageStrategies: Record<string, PostMessageFunction> = {
	vscode: (message: any) => {
		if (vsCodeApi) {
			vsCodeApi.postMessage(message)
		} else {
			console.log("postMessage fallback: ", message)
		}
	},
	standalone: (message: any) => {
		if (!window.standalonePostMessage) {
			console.error("Standalone postMessage not found.")
			return
		}
		const json = JSON.stringify(message)
		console.log("Standalone postMessage: " + json.slice(0, 200))
		window.standalonePostMessage(json)
	},
}

// Implementations for message encoding
const messageEncoders: Record<string, MessageEncoder> = {
	none: <T>(message: T, _encoder: (_: T) => unknown) => message,
	json: <T>(message: T, encoder: (_: T) => unknown) => encoder(message),
}

// Implementations for message decoding
const messageDecoders: Record<string, MessageDecoder> = {
	none: <T>(message: any, _decoder: (_: { [key: string]: any }) => T) => message,
	json: <T>(message: any, decoder: (_: { [key: string]: any }) => T) => decoder(message),
}

// Local declaration of the platform compile-time constant
declare const __PLATFORM__: string

// Get the specific platform config at compile time
const configs = platformConfigs as PlatformConfigs
const selectedConfig = configs[__PLATFORM__]
console.log("[PLATFORM_CONFIG] Build platform:", __PLATFORM__)

// Build the platform config with injected functions
// Callers should use this in the situations where the react component is not available.
export const PLATFORM_CONFIG: PlatformConfig = {
	type: stringToPlatformType(__PLATFORM__),
	messageEncoding: selectedConfig.messageEncoding,
	showNavbar: selectedConfig.showNavbar,
	postMessage: postMessageStrategies[selectedConfig.postMessageHandler],
	encodeMessage: messageEncoders[selectedConfig.messageEncoding],
	decodeMessage: messageDecoders[selectedConfig.messageEncoding],
	togglePlanActKeys: selectedConfig.togglePlanActKeys,
	supportsTerminalMentions: selectedConfig.supportsTerminalMentions,
	supportsThirdPartyNotices: selectedConfig.supportsThirdPartyNotices,
}

/**
 * True when this page is running under the Android app's host.
 *
 * `PLATFORM_CONFIG.type` cannot answer this: the Android build reuses the `standalone` platform, which
 * is not Android's alone, and `__PLATFORM__` is fixed at build time. The bridge object is what
 * `MainActivity` injects and nothing else does, so it is the only runtime answer — the same test
 * `useSystemBackNavigation` makes before offering Back a workspace chooser.
 *
 * Anything that has to behave differently on a phone asks here: a soft keyboard has no Shift and its
 * return key means "new line", which is what the composer would otherwise read as "send".
 */
export function isAndroidHost(): boolean {
	return typeof window !== "undefined" && window.ClineAndroid !== undefined
}

type MessageEncoding = "none" | "json"

// Function types for platform-specific behaviors
type PostMessageFunction = (message: any) => void
type MessageEncoder = <T>(message: T, encoder: (_: T) => unknown) => any
type MessageDecoder = <T>(message: any, decoder: (_: { [key: string]: any }) => T) => T
