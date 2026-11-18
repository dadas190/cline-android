import { describe, expect, it, vi } from "vitest"
import {
	EXIT_CONFIRM_WINDOW_MS,
	handleSystemBack,
	resolveSystemBackAction,
	resolveSystemBackTarget,
	type SystemBackViews,
} from "./useSystemBackNavigation"

// The hook reads the whole extension state; these tests are about which surface Back closes, and nothing in
// that answer needs the real context (or its gRPC clients) loaded.
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => ({}) }))

const closed: string[] = []
const closers = {
	settings: () => closed.push("settings"),
	history: () => closed.push("history"),
	marketplace: () => closed.push("marketplace"),
	mcp: () => closed.push("mcp"),
	account: () => closed.push("account"),
	worktrees: () => closed.push("worktrees"),
}

const nothingOpen: SystemBackViews = {
	showSettings: false,
	showHistory: false,
	showMarketplace: false,
	showMcp: false,
	showAccount: false,
	showWorktrees: false,
}

describe("resolveSystemBackTarget", () => {
	it("names nothing when only the chat screen is up", () => {
		expect(resolveSystemBackTarget(nothingOpen)).toBeNull()
	})

	it("names the open surface", () => {
		expect(resolveSystemBackTarget({ ...nothingOpen, showSettings: true })).toBe("settings")
		expect(resolveSystemBackTarget({ ...nothingOpen, showHistory: true })).toBe("history")
	})

	// Overlap is not something the app creates today (`navigateTo…` closes the others), so this pins the rule the
	// order encodes rather than a case a user can reach: of two open surfaces, the one `App.tsx` renders last is
	// the one on screen, and that is what Back closes.
	it("closes the surface rendered last when several are open", () => {
		expect(resolveSystemBackTarget({ ...nothingOpen, showSettings: true, showHistory: true })).toBe("history")
		expect(resolveSystemBackTarget({ ...nothingOpen, showSettings: true, showAccount: true })).toBe("account")
		expect(resolveSystemBackTarget({ ...nothingOpen, showMcp: true, showWorktrees: true })).toBe("worktrees")
	})
})

describe("handleSystemBack", () => {
	it("closes the open surface and reports that it handled the press", () => {
		closed.length = 0

		expect(handleSystemBack({ ...nothingOpen, showSettings: true }, closers)).toBe(true)
		expect(closed).toEqual(["settings"])
	})

	it("reports it handled nothing on the chat screen, and closes nothing", () => {
		closed.length = 0

		expect(handleSystemBack(nothingOpen, closers)).toBe(false)
		expect(closed).toEqual([])
	})
})

describe("resolveSystemBackAction", () => {
	// `canChooseWorkspace` is false here because these are the tests for a host with no workspace screen of its own; the
	// Android chain gets its own cases below.
	const base = {
		conversationOpen: false,
		canStartNewChat: true,
		canChooseWorkspace: false,
		lastBackAt: null as number | null,
	}

	it("prefers dismissing an open surface over leaving the conversation", () => {
		const decision = resolveSystemBackAction(
			{ ...nothingOpen, showSettings: true },
			{ ...base, conversationOpen: true },
			1_000,
		)

		expect(decision.action).toBe("dismiss")
	})

	it("leaves a conversation for a new chat rather than exiting the app", () => {
		const decision = resolveSystemBackAction(nothingOpen, { ...base, conversationOpen: true }, 1_000)

		expect(decision.action).toBe("new-chat")
		expect(decision.lastBackAt).toBeNull()
	})

	// Android's chain is one level longer: a full-screen view, the chat, the base screen, then the host's workspace
	// chooser, and only that screen ends the app. These pin the chooser in its place between the two.
	it("hands the base screen to the host's workspace chooser", () => {
		const decision = resolveSystemBackAction(nothingOpen, { ...base, canChooseWorkspace: true }, 10_000)

		expect(decision.action).toBe("workspace")
		expect(decision.lastBackAt).toBeNull()
	})

	it("leaves the conversation before it asks the host for its workspace screen", () => {
		const decision = resolveSystemBackAction(
			nothingOpen,
			{ ...base, conversationOpen: true, canChooseWorkspace: true },
			10_000,
		)

		expect(decision.action).toBe("new-chat")
	})

	it("dismisses an open view before it asks the host for its workspace screen", () => {
		const decision = resolveSystemBackAction(
			{ ...nothingOpen, showHistory: true },
			{ ...base, canChooseWorkspace: true },
			10_000,
		)

		expect(decision.action).toBe("dismiss")
	})

	it("warns on the first press at the base menu and exits only on the second", () => {
		const first = resolveSystemBackAction(nothingOpen, base, 10_000)
		expect(first.action).toBe("warn")
		expect(first.lastBackAt).toBe(10_000)

		const second = resolveSystemBackAction(nothingOpen, { ...base, lastBackAt: first.lastBackAt }, 11_500)
		expect(second.action).toBe("exit")
		expect(second.lastBackAt).toBeNull()
	})

	it("starts the window over when a press lands after it has expired", () => {
		const atBoundary = resolveSystemBackAction(nothingOpen, { ...base, lastBackAt: 10_000 }, 10_000 + EXIT_CONFIRM_WINDOW_MS)

		expect(atBoundary.action).toBe("warn")
		expect(atBoundary.lastBackAt).toBe(10_000 + EXIT_CONFIRM_WINDOW_MS)
	})

	it("still requires two presses when the chat cannot start a new task", () => {
		// Before ChatView registers its handler — or after it unmounts — there is no conversation to leave, so the
		// double-press rule is all that stands between a stray tap and an exited app.
		expect(resolveSystemBackAction(nothingOpen, { ...base, canStartNewChat: false }, 5_000).action).toBe("warn")

		const second = resolveSystemBackAction(
			nothingOpen,
			{ conversationOpen: true, canStartNewChat: false, lastBackAt: 5_000 },
			5_500,
		)
		expect(second.action).toBe("exit")
	})
})
