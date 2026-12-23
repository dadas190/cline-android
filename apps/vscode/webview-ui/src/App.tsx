import type { Boolean, EmptyRequest } from "@shared/proto/cline/common"
import { useCallback, useEffect } from "react"
import AccountView from "./components/account/AccountView"
import ChatView from "./components/chat/ChatView"
import { AttachmentOpenProgressBar } from "./components/common/AttachmentOpenProgressBar"
import { attachmentOpenProgress } from "./components/common/attachmentOpenProgress"
import { SystemBackExitHint } from "./components/common/SystemBackExitHint"
import HistoryView from "./components/history/HistoryView"
import MarketplaceView from "./components/marketplace/MarketplaceView"
import McpView from "./components/mcp/configuration/McpConfigurationView"
import { openClinePassSubscriptionIfPending } from "./components/onboarding/clinePassSubscribe"
import OnboardingView from "./components/onboarding/OnboardingView"
import ProviderSetupView from "./components/onboarding/ProviderSetupView"
import SettingsView from "./components/settings/SettingsView"
import WorkspaceTrustView from "./components/welcome/WorkspaceTrustView"
import WorktreesView from "./components/worktrees/WorktreesView"
import { useClineAuth } from "./context/ClineAuthContext"
import { useExtensionState } from "./context/ExtensionStateContext"
import { useClineProviderCapabilities } from "./hooks/useClineProviderCapabilities"
import { useSystemBackNavigation } from "./hooks/useSystemBackNavigation"
import { Providers } from "./Providers"
import { subscribeTransferProgress } from "./services/android-native"
import { UiServiceClient } from "./services/grpc-client"

const AppContent = () => {
	const {
		didHydrateState,
		showWelcome,
		untrustedWorkspacePath,
		shouldShowAnnouncement,
		showMarketplace,
		showMcp,
		mcpTab,
		showSettings,
		settingsNavigationRequest,
		showHistory,
		showAccount,
		showWorktrees,
		showAnnouncement,
		setShowAnnouncement,
		setShouldShowAnnouncement,
		closeMcpView,
		navigateToHistory,
		hideSettings,
		hideHistory,
		hideAccount,
		hideWorktrees,
		closeMarketplaceView,
		hideAnnouncement,
	} = useExtensionState()
	const { canSignUp } = useClineProviderCapabilities()

	const { clineUser, organizations, activeOrganization, accountSwitch, accountSwitchError } = useClineAuth()

	// Android has no browser history to pop, so Back only works if the page decides what it means. No-op on
	// every other host.
	const { exitHintVisible } = useSystemBackNavigation()

	const showUpdateAnnouncementModal = useCallback(() => {
		setShowAnnouncement(true)
		UiServiceClient.onDidShowAnnouncement({} as EmptyRequest)
			.then((response: Boolean) => {
				setShouldShowAnnouncement(response.value)
			})
			.catch((error) => {
				console.error("Failed to acknowledge announcement:", error)
			})
	}, [setShouldShowAnnouncement, setShowAnnouncement])

	useEffect(() => {
		if (!didHydrateState || showWelcome || !shouldShowAnnouncement || showAnnouncement) {
			return
		}
		showUpdateAnnouncementModal()
	}, [didHydrateState, showWelcome, shouldShowAnnouncement, showAnnouncement, showUpdateAnnouncementModal])

	// Open the ClinePass subscription page once auth completes. Lives here (not in OnboardingView)
	// because handleAuthCallback unmounts onboarding before the clineUser update arrives.
	useEffect(() => {
		if (clineUser?.uid) {
			openClinePassSubscriptionIfPending(clineUser.appBaseUrl)
		}
	}, [clineUser?.uid, clineUser?.appBaseUrl])

	// The app's transfer-progress frames are also the tapped-file bar's feed: a named frame is one tap's
	// hand-off, and the store turns those into the single bar. Subscribing here is what also installs the
	// window listener the whole rail rides on, so the bar lives or dies with the page that shows it.
	useEffect(() => {
		return subscribeTransferProgress((bytesSent, totalBytes, fileName) => {
			attachmentOpenProgress.apply({ bytesSent, totalBytes, fileName })
		})
	}, [])

	if (!didHydrateState) {
		return null
	}

	if (showWelcome) {
		return canSignUp ? <OnboardingView /> : <ProviderSetupView />
	}

	if (untrustedWorkspacePath) {
		return <WorkspaceTrustView path={untrustedWorkspacePath} />
	}

	return (
		<div className="flex h-screen w-full flex-col">
			{(accountSwitch || accountSwitchError) && !showAccount && (
				<div className="z-50 bg-editor-background p-2 text-xs" role="status">
					{accountSwitch
						? accountSwitch.slow
							? "Account switch is still pending. You can navigate while it finishes."
							: "Switching account…"
						: `Could not confirm account switch: ${accountSwitchError}`}
				</div>
			)}
			{showSettings && <SettingsView navigationRequest={settingsNavigationRequest} onDone={hideSettings} />}
			{showHistory && <HistoryView onDone={hideHistory} />}
			{showMarketplace && <MarketplaceView initialType={mcpTab ? "mcp" : undefined} onDone={closeMarketplaceView} />}
			{showMcp && <McpView initialTab={mcpTab} onDone={closeMcpView} />}
			{showAccount && (
				<AccountView
					activeOrganization={activeOrganization}
					clineUser={clineUser}
					onDone={hideAccount}
					organizations={organizations}
				/>
			)}
			{showWorktrees && <WorktreesView onDone={hideWorktrees} />}
			{/* Do not conditionally load ChatView, it's expensive and there's state we don't want to lose (user input, disableInput, askResponse promise, etc.) */}
			<ChatView
				hideAnnouncement={hideAnnouncement}
				isHidden={showSettings || showHistory || showMarketplace || showMcp || showAccount || showWorktrees}
				showAnnouncement={showAnnouncement}
				showHistoryView={navigateToHistory}
			/>

			{/* Shown when Back has nothing left to dismiss and the host has no workspace screen to open instead; see
			    useSystemBackNavigation. On Android, Back from here goes to the workspace picker instead. */}
			<SystemBackExitHint visible={exitHintVisible} />

			{/* The bar a tapped file streams behind: named progress frames draw it, the done frame takes it down. */}
			<AttachmentOpenProgressBar />
		</div>
	)
}

const App = () => {
	return (
		<Providers>
			<AppContent />
		</Providers>
	)
}

export default App
