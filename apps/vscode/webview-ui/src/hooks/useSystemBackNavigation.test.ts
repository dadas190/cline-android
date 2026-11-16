import { describe, expect, it, vi } from "vitest"
import { handleSystemBack, resolveSystemBackTarget, type SystemBackViews } from "./useSystemBackNavigation"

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
