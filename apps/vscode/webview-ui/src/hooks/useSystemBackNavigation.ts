import { useEffect, useRef, useState } from "react"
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

/** What a single Back press resolves to, once every surface above the chat has been considered. */
export type SystemBackAction = "dismiss" | "new-chat" | "warn" | "exit"

/** How long the second press has to follow the first for it to count as "yes, really exit". */
export const EXIT_CONFIRM_WINDOW_MS = 2000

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
 * Handle one Back request by closing the topmost surface, and report whether that is what happened.
 *
 * `false` means no full-screen surface was open, so the caller decides between leaving the conversation and exiting
 * the app — see `resolveSystemBackAction`.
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
 * Decide what Back means when nothing is layered over the chat.
 *
 * 1. A conversation is on screen → leave it and show a new chat. Back has never meant "close the app" from inside a
 *    task, and killing the process mid-task is the one outcome nobody intends.
 * 2. Already at the base menu → require a second press within `exitWindowMs`. The first only warns: a single stray tap
 *    otherwise discards the app and any task still running in it.
 *
 * Pure and clock-injected so the double-press window is testable; `lastBackAt` is what the caller carries forward.
 */
export function resolveSystemBackAction(
	views: SystemBackViews,
	state: { conversationOpen: boolean; canStartNewChat: boolean; lastBackAt: number | null },
	now: number,
	exitWindowMs: number = EXIT_CONFIRM_WINDOW_MS,
): { action: SystemBackAction; lastBackAt: number | null } {
	if (resolveSystemBackTarget(views)) {
		return { action: "dismiss", lastBackAt: null }
	}
	if (state.conversationOpen && state.canStartNewChat) {
		return { action: "new-chat", lastBackAt: null }
	}
	const previous = state.lastBackAt
	if (previous !== null && now - previous < exitWindowMs) {
		return { action: "exit", lastBackAt: null }
	}
	return { action: "warn", lastBackAt: now }
}

/**
 * The chat's "start a new task" action, handed up by `ChatView` so Back can leave a conversation.
 *
 * It lives in `useMessageHandlers` (which owns error-recovery claims and draft state) where App cannot reach it; rather
 * than lift that, the chat registers it for as long as it is mounted. Module-scoped because the host calls the Back
 * handler synchronously and there is exactly one page per process.
 */
let newChatHandler: (() => void) | undefined

export function setSystemBackNewChatHandler(handler: (() => void) | undefined): void {
	newChatHandler = handler
}

/**
 * Route the Android system Back gesture to whatever is on screen.
 *
 * The webview is a single page whose views are driven by state, so there is no history entry for WebView (or the
 * Activity) to pop: without this, Back fell straight through to "finish the activity" and closed the app. `MainActivity`
 * asks the page first — see `window.__clineHandleSystemBack` — and only exits when this returns false, which happens
 * solely on a second press at the base menu.
 *
 * Registers on every state change (rather than reading a ref) so the handler the host calls always sees the current
 * flags. Returns whether to show the "press back again" hint, which `App` renders.
 */
export function useSystemBackNavigation(): { exitHintVisible: boolean } {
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
		clineMessages,
		turnState,
	} = useExtensionState()

	// The double-press timestamp is a ref, not state: the host calls whatever closure was registered at the last
	// render, so a second press that arrives before React re-renders (a fast double tap, or two key events in one
	// batch) would otherwise still see "no previous press" and warn again instead of exiting.
	const lastBackPress = useRef<number | null>(null)
	const hintTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const [exitHintVisible, setExitHintVisible] = useState(false)

	// A conversation is on screen when there are rows, or when a turn is in flight before its first row lands
	// (the transcript for a just-started task is still empty while the user's prompt shows optimistically).
	const conversationOpen = clineMessages.length > 0 || (turnState !== undefined && turnState.phase !== "idle")

	useEffect(() => {
		if (PLATFORM_CONFIG.type !== PlatformType.STANDALONE) {
			return
		}

		const stopHintTimer = (): void => {
			if (hintTimer.current !== undefined) {
				clearTimeout(hintTimer.current)
				hintTimer.current = undefined
			}
		}

		window.__clineHandleSystemBack = (): boolean => {
			const views: SystemBackViews = {
				showSettings,
				showHistory,
				showMarketplace,
				showMcp,
				showAccount,
				showWorktrees,
			}
			const decision = resolveSystemBackAction(
				views,
				{ conversationOpen, canStartNewChat: newChatHandler !== undefined, lastBackAt: lastBackPress.current },
				Date.now(),
			)
			lastBackPress.current = decision.lastBackAt

			switch (decision.action) {
				case "dismiss":
					stopHintTimer()
					setExitHintVisible(false)
					handleSystemBack(views, {
						settings: hideSettings,
						history: hideHistory,
						marketplace: closeMarketplaceView,
						mcp: closeMcpView,
						account: hideAccount,
						worktrees: hideWorktrees,
					})
					return true
				case "new-chat":
					stopHintTimer()
					setExitHintVisible(false)
					newChatHandler?.()
					return true
				// First press at the base menu: hint, and let a second press inside the window reach the Activity.
				case "warn":
					setExitHintVisible(true)
					stopHintTimer()
					hintTimer.current = setTimeout(() => {
						hintTimer.current = undefined
						setExitHintVisible(false)
					}, EXIT_CONFIRM_WINDOW_MS)
					return true
				case "exit":
					stopHintTimer()
					setExitHintVisible(false)
					return false
			}
		}

		return () => {
			window.__clineHandleSystemBack = undefined
			stopHintTimer()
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
		conversationOpen,
	])

	return { exitHintVisible }
}
