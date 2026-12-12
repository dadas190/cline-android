import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import FeatureSettingsSection from "./FeatureSettingsSection"

const mockUpdateSetting = vi.fn()
const mockExtensionState = vi.hoisted(() => ({
	value: {
		enableCheckpointsSetting: true,
		hooksEnabled: false,
		showFeatureTips: false,
		mcpDisplayMode: "rich",
		useAutoCondense: false,
		compactionStrategy: "basic",
		subagentsEnabled: false,
		worktreesEnabled: { user: true, featureFlag: true },
		remoteConfigSettings: {},
		backgroundEditEnabled: false,
	},
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: vi.fn(() => mockExtensionState.value),
}))

vi.mock("@/components/settings/utils/settingsHandlers", () => ({
	updateSetting: (...args: unknown[]) => mockUpdateSetting(...args),
}))

describe("FeatureSettingsSection", () => {
	beforeEach(() => {
		mockUpdateSetting.mockClear()
		mockExtensionState.value = {
			...mockExtensionState.value,
			useAutoCondense: false,
			compactionStrategy: "basic",
		}
	})

	it("renders Hooks feature toggle", () => {
		const { container } = render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		expect(screen.getByText("Hooks")).toBeTruthy()

		const advancedSection = container.querySelector("#advanced-features")
		const agentSection = container.querySelector("#agent-features")

		expect(advancedSection?.querySelector("#hooks-setting-control")).toBeTruthy()
		expect(agentSection?.querySelector("#hooks-setting-control")).toBeNull()
	})

	it("renders Feature Tips toggle in the Editor section", () => {
		const { container } = render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		expect(screen.getByText("Feature Tips")).toBeTruthy()

		const editorSection = container.querySelector("#optional-features")
		const agentSection = container.querySelector("#agent-features")

		expect(editorSection?.querySelector("#show-feature-tips-setting-control")).toBeTruthy()
		expect(agentSection?.querySelector("#show-feature-tips-setting-control")).toBeNull()
	})

	it("renders the Auto Compact Strategy setting in the Agent section", () => {
		const { container } = render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		expect(screen.getByText("Auto Compact Strategy")).toBeTruthy()

		const agentSection = container.querySelector("#agent-features")
		expect(agentSection?.textContent).toContain("Basic")
	})

	it("disables Auto Compact Strategy when Auto Compact is off", () => {
		const { container } = render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		const strategySelect = container.querySelector("#agent-features button[role='combobox']")
		expect(strategySelect).toHaveAttribute("disabled")
	})

	it("calls updateSetting with hooksEnabled when toggled", () => {
		render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		fireEvent.click(screen.getByRole("switch", { name: "Hooks" }))

		expect(mockUpdateSetting).toHaveBeenCalledWith("hooksEnabled", true)
	})

	it("calls updateSetting with showFeatureTips when toggled", () => {
		render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		fireEvent.click(screen.getByRole("switch", { name: "Feature Tips" }))

		expect(mockUpdateSetting).toHaveBeenCalledWith("showFeatureTips", true)
	})

	it("hides the Cloud toggle unless the rollout flag makes it available", () => {
		render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		expect(screen.queryByRole("switch", { name: "Cloud" })).toBeNull()
	})

	it("calls updateSetting with cloudSessionsEnabled when the available Cloud toggle is switched", () => {
		mockExtensionState.value = { ...mockExtensionState.value, cloudSessionsAvailable: true, cloudSessionsEnabled: false }
		render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		fireEvent.click(screen.getByRole("switch", { name: "Cloud" }))

		expect(mockUpdateSetting).toHaveBeenCalledWith("cloudSessionsEnabled", true)
	})
})

describe("FeatureSettingsSection on an Android host", () => {
	// `ClineAndroid` is what the app injects, and nothing else sets it, so this is the whole switch between
	// "a desktop with an editor" and "a phone" — and `isAndroidHost` is what the section gates on.
	const asAndroid = () => {
		;(window as unknown as { ClineAndroid: unknown }).ClineAndroid = { postMessage: vi.fn() }
	}
	const notAndroid = () => {
		delete (window as unknown as { ClineAndroid?: unknown }).ClineAndroid
	}

	beforeEach(() => {
		mockUpdateSetting.mockClear()
		notAndroid()
	})

	afterEach(() => {
		notAndroid()
	})

	it("hides the toggles this host cannot honour", () => {
		asAndroid()
		render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		// None of the three reaches anything here, so a switch that looks live but changes nothing is worse
		// than no switch. `backgroundEditEnabled` has no consumer in the SDK or the host and there is no editor
		// to steal focus from; `hooksEnabled` is wired only by the VS Code session factory; checkpoints are
		// shadow-git restore, and this host keeps no shadow git — `checkpointExistsForMessage` there answers
		// `false` unconditionally.
		expect(screen.queryByText("Background Edit")).toBeNull()
		expect(screen.queryByText("Hooks")).toBeNull()
		expect(screen.queryByText("Checkpoints")).toBeNull()
	})

	it("keeps the toggles that do reach the session on an Android host", () => {
		asAndroid()
		render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		// Hiding three must not take the section or its neighbours with it: auto-condense, feature tips,
		// worktrees and MCP display are all read on this host too.
		expect(screen.getByText("Auto Compact")).toBeInTheDocument()
		expect(screen.getByText("Feature Tips")).toBeInTheDocument()
		expect(screen.getByText("Worktrees")).toBeInTheDocument()
		expect(screen.getByText("MCP Display Mode")).toBeInTheDocument()
	})

	it("leaves all three on a desktop", () => {
		render(<FeatureSettingsSection renderSectionHeader={() => null} />)

		// Gated, not removed: the desktop is where all three mean something.
		expect(screen.getByText("Background Edit")).toBeInTheDocument()
		expect(screen.getByText("Hooks")).toBeInTheDocument()
		expect(screen.getByText("Checkpoints")).toBeInTheDocument()
	})
})
