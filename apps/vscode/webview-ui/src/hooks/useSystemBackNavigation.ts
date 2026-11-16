import { useEffect } from "react"
import { PLATFORM_CONFIG, PlatformType } from "@/config/platform.config"
import { useExtensionState } from "@/context/ExtensionStateContext"

/** The full-screen surfaces that sit on top of the chat screen. */
export type SystemBackViews = {
	showSettings: boolean
	showHistory: boolean
	showMarketplace: boolean
	showMcp: boolean
	showAccount: boolean
	showWorktrees: boolean
}

export type SystemBackTarget = "settings" | "history" | "marketplace" | "mcp" | "account" | "worktrees"

/**
 * Dismiss order, topmost surface first.
 *
 * Only one of these is open at a time — every `navigateTo…` in `ExtensionStateContext` closes the others — so the
 * order below only decides what happens if that ever stops holding. It is the reverse of the order `App.tsx`
 * renders them in (settings, history, marketplace, mcp, account, worktrees): each is a positioned full-screen
 * container, so a later sibling paints over an earlier one, and walking backwards closes what the user can see.
 */
const BACK_TARGETS: Array<{ key: keyof SystemBackViews; target: SystemBackTarget }> = [
	{ key: "showWorktrees", target: "worktrees" },
	{ key: "showAccount", target: "account" },
	{ key: "showMcp", target: "mcp" },
	{ key: "showMarketplace", target: "marketplace" },
	{ key: "showHistory", target: "history" },
	{ key: "showSettings", target: "settings" },
]

/** Which surface the Back gesture should dismiss, or null when only the chat screen is up. */
export function resolveSystemBackTarget(views: SystemBackViews): SystemBackTarget | null {
	for (const { key, target } of BACK_TARGETS) {
		if (views[key]) {
			return target
		}
	}
	return null
}

/**
 * Handle one Back request: close the topmost surface and report whether that is what happened.
 *
 * `false` means there was nothing to dismiss, so the host should do whatever Back normally means — on Android,
 * leaving the app. Returning it rather than calling `finish()` itself keeps the chat screen (which owns no
 * dismissable state) as the one place where Back exits.
 */
export function handleSystemBack(views: SystemBackViews, close: Record<SystemBackTarget, () => void>): boolean {
	const target = resolveSystemBackTarget(views)
	if (!target) {
		return false
	}
	close[target]()
	return true
}

/**
 * Route the Android system Back gesture to the view on screen.
 *
 * The webview is a single page whose views are driven by state, so there is no history entry for WebView (or
 * the Activity) to pop: without this, Back from Settings fell straight through to "finish the activity" and
 * closed the app. `MainActivity` asks the page first — see `window.__clineHandleSystemBack` — and only exits
 * when this returns false.
 *
 * Registering on every state change (rather than reading a ref) keeps the closure honest: the handler the host
 * calls always sees the current view flags.
 */
export function useSystemBackNavigation(): void {
	const {
		showSettings,
		showHistory,
		showMarketplace,
		showMcp,
		showAccount,
		showWorktrees,
		hideSettings,
		hideHistory,
		closeMarketplaceView,
		closeMcpView,
		hideAccount,
		hideWorktrees,
	} = useExtensionState()

	useEffect(() => {
		if (PLATFORM_CONFIG.type !== PlatformType.STANDALONE) {
			return
		}
		window.__clineHandleSystemBack = () =>
			handleSystemBack(
				{ showSettings, showHistory, showMarketplace, showMcp, showAccount, showWorktrees },
				{
					settings: hideSettings,
					history: hideHistory,
					marketplace: closeMarketplaceView,
					mcp: closeMcpView,
					account: hideAccount,
					worktrees: hideWorktrees,
				},
			)
		return () => {
			window.__clineHandleSystemBack = undefined
		}
	}, [
		showSettings,
		showHistory,
		showMarketplace,
		showMcp,
		showAccount,
		showWorktrees,
		hideSettings,
		hideHistory,
		closeMarketplaceView,
		closeMcpView,
		hideAccount,
		hideWorktrees,
	])
}
