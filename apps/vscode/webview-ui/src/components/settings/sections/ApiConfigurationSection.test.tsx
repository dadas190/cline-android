/**
 * The "Use different models for Plan and Act modes" checkbox.
 *
 * Regression cover for the Android bug where the box could not be unchecked. The FAST toolkit's
 * checkbox re-emits `change` whenever its `checked` property changes — including the write a React
 * re-render performs when the sync RPC's state broadcast re-renders this section while the setting
 * still holds its old value. Acting on that echo re-sent `true` after the user's `false`, and the
 * box snapped back checked. A native-input mock cannot produce that echo, so these tests replay the
 * exact event FAST emits for a programmatic prop write.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChangeEventHandler, ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import ApiConfigurationSection from "./ApiConfigurationSection"

interface CheckboxProps {
	checked?: boolean
	children?: ReactNode
	onChange?: ChangeEventHandler<HTMLInputElement> | ((event: { target: { checked: boolean } }) => Promise<void>)
}

const mocks = vi.hoisted(() => ({
	handleFieldsChange: vi.fn(),
	syncModeConfigurations: vi.fn(),
	updateSettings: vi.fn(),
	useExtensionState: vi.fn(),
	state: {} as Record<string, unknown>,
	/** The latest `onChange` the checkbox was rendered with, so a test can replay FAST's events. */
	checkboxOnChange: undefined as CheckboxProps["onChange"] | undefined,
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: mocks.useExtensionState,
}))

vi.mock("@/context/ClineAuthContext", () => ({
	useClineAuth: () => ({ activeOrganization: undefined }),
}))

vi.mock("@/hooks/useClinePassPromo", () => ({
	useClinePassPromo: () => ({ isClinePassEnabled: false, openSubscribePage: vi.fn() }),
}))

vi.mock("@/services/grpc-client", () => ({
	StateServiceClient: { updateSettings: mocks.updateSettings },
	CloudServiceClient: { refreshClinePassSubscription: vi.fn(), setCloudModel: vi.fn() },
}))

vi.mock("../../cloud/TaskTargetPanel", () => ({
	TargetButton: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))

vi.mock("../../mcp/configuration/McpConfigurationView", () => ({
	TabButton: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
		<button onClick={onClick} type="button">
			{children}
		</button>
	),
}))

vi.mock("../ApiOptions", () => ({
	default: () => <div data-testid="api-options" />,
}))

vi.mock("../ClineModelPicker", () => ({
	default: () => <div />,
}))

vi.mock("../Section", () => ({
	default: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}))

vi.mock("../utils/providerUtils", () => ({
	syncModeConfigurations: mocks.syncModeConfigurations,
}))

vi.mock("../utils/useApiConfigurationHandlers", () => ({
	useApiConfigurationHandlers: () => ({
		handleFieldChange: vi.fn(),
		handleFieldsChange: mocks.handleFieldsChange,
		handleModeFieldChange: vi.fn(),
		handleModeFieldsChange: vi.fn(),
	}),
}))

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeCheckbox: (props: CheckboxProps) => {
		// Capture the handler: the echo under test is an event a native input would never produce,
		// so the test replays it directly instead of routing through DOM event plumbing.
		mocks.checkboxOnChange = props.onChange
		return (
			<label>
				<input checked={props.checked ?? false} onChange={props.onChange} type="checkbox" />
				{props.children}
			</label>
		)
	},
}))

describe("ApiConfigurationSection separate-models checkbox", () => {
	const renderSection = () => render(<ApiConfigurationSection />)

	/** Replay the event FAST emits for a programmatic `checked` write (the re-render echo). */
	const emitChange = async (checked: boolean) => {
		const handler = mocks.checkboxOnChange
		expect(handler).toBeDefined()
		await act(async () => {
			await (handler as (event: { target: { checked: boolean } }) => Promise<void>)({ target: { checked } })
		})
	}

	beforeEach(() => {
		vi.clearAllMocks()
		mocks.checkboxOnChange = undefined
		mocks.state = {
			planActSeparateModelsSetting: true,
			mode: "act",
			apiConfiguration: { apiProvider: "openai-compatible", actModeApiProvider: "openai-compatible" },
			cloudSessionsEnabled: false,
			currentCloudTask: undefined,
			clineMessages: [],
			cloudTaskTarget: undefined,
		}
		mocks.useExtensionState.mockImplementation(() => mocks.state)
		mocks.updateSettings.mockResolvedValue({})
		mocks.syncModeConfigurations.mockResolvedValue(undefined)
		mocks.handleFieldsChange.mockResolvedValue(undefined)
	})

	it("unchecking syncs the mode configurations and saves the setting", async () => {
		renderSection()
		const checkbox = screen.getByRole("checkbox")

		await act(async () => {
			fireEvent.click(checkbox)
		})

		await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1))
		expect(mocks.syncModeConfigurations).toHaveBeenCalledTimes(1)
		expect(mocks.updateSettings.mock.calls[0][0].planActSeparateModelsSetting).toBe(false)
	})

	it("checking saves the setting without syncing", async () => {
		mocks.state.planActSeparateModelsSetting = false
		renderSection()
		const checkbox = screen.getByRole("checkbox")

		await act(async () => {
			fireEvent.click(checkbox)
		})

		await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1))
		expect(mocks.syncModeConfigurations).not.toHaveBeenCalled()
		expect(mocks.updateSettings.mock.calls[0][0].planActSeparateModelsSetting).toBe(true)
	})

	it("ignores a change event that only echoes the current setting", async () => {
		renderSection()

		// State is `true`; the wrapper wrote `true` back into the element. That is not a click.
		await emitChange(true)

		expect(mocks.updateSettings).not.toHaveBeenCalled()
		expect(mocks.syncModeConfigurations).not.toHaveBeenCalled()
	})

	it("an echo racing the uncheck cannot re-check the setting", async () => {
		// The uncheck's sync RPC makes the host broadcast state, which re-renders this section while
		// the handler is still in flight. The wrapper then writes the (still old) `checked` prop back
		// and FAST emits `change` for that programmatic write — the echo that made the box unstick.
		let releaseSync: (() => void) | undefined
		mocks.syncModeConfigurations.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					releaseSync = resolve
				}),
		)

		renderSection()
		const checkbox = screen.getByRole("checkbox")

		// The user unchecks: the handler starts and waits on the sync.
		fireEvent.click(checkbox)
		await waitFor(() => expect(mocks.syncModeConfigurations).toHaveBeenCalledTimes(1))

		// The echo lands while the handler is still waiting.
		await emitChange(true)
		expect(mocks.updateSettings).not.toHaveBeenCalled()

		// The handler's sync completes; the user's choice saves — exactly once, and never `true`.
		await act(async () => {
			releaseSync?.()
		})
		await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1))
		expect(mocks.updateSettings.mock.calls[0][0].planActSeparateModelsSetting).toBe(false)
	})

	it("a failing sync does not block the toggle", async () => {
		mocks.syncModeConfigurations.mockRejectedValue(new Error("host refused"))
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

		renderSection()
		const checkbox = screen.getByRole("checkbox")

		await act(async () => {
			fireEvent.click(checkbox)
		})

		// The setting is the user's intent; a config-unification failure must not eat it.
		await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1))
		expect(mocks.updateSettings.mock.calls[0][0].planActSeparateModelsSetting).toBe(false)
		consoleError.mockRestore()
	})
})
