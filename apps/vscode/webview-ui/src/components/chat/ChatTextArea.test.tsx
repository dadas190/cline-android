import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import ChatTextArea from "./ChatTextArea"

const mocks = vi.hoisted(() => ({
	supportsImages: true as boolean | undefined,
	selectedProvider: "anthropic",
	navigateToSettingsModelPicker: vi.fn(),
	cloudState: {} as Record<string, unknown>,
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		mode: "act",
		apiConfiguration: {},
		platform: "darwin",
		localWorkflowToggles: {},
		globalWorkflowToggles: {},
		remoteWorkflowToggles: {},
		remoteConfigSettings: undefined,
		navigateToSettingsModelPicker: mocks.navigateToSettingsModelPicker,
		mcpServers: [],
		...mocks.cloudState,
	}),
}))

vi.mock("@/context/PlatformContext", () => ({
	usePlatform: () => ({ togglePlanActKeys: "Meta+Shift+a" }),
}))

vi.mock("@/hooks/useNormalizedApiConfiguration", () => ({
	useNormalizedApiConfiguration: () => ({
		selectedProvider: mocks.selectedProvider,
		selectedModelId: "text-only-model",
		selectedModelInfo: { supportsImages: mocks.supportsImages },
	}),
}))

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: {
		searchCommits: vi.fn(async () => ({ commits: [] })),
		searchFiles: vi.fn(async () => ({ results: [] })),
		getRelativePaths: vi.fn(async () => ({ paths: [] })),
		openImage: vi.fn(async () => ({})),
		openFile: vi.fn(async () => ({})),
	},
	StateServiceClient: {
		togglePlanActModeProto: vi.fn(async () => ({})),
	},
}))

vi.mock("../cline-rules/ClineRulesToggleModal", () => ({ default: () => <div data-testid="rules-toggle" /> }))
vi.mock("./ServersToggleModal", () => ({ default: () => <div data-testid="mcp-toggle" /> }))

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo="

function renderTextArea(selectedImages: string[] = [], onSend = vi.fn()) {
	const setSelectedImages = vi.fn()
	render(
		<ChatTextArea
			activeQuote={null}
			inputValue=""
			onSelectFilesAndImages={vi.fn()}
			onSend={onSend}
			placeholderText="Type a message"
			selectedFiles={[]}
			selectedImages={selectedImages}
			sendingDisabled={false}
			setInputValue={vi.fn()}
			setSelectedFiles={vi.fn()}
			setSelectedImages={setSelectedImages}
			shouldDisableFilesAndImages={false}
		/>,
	)
	return { textarea: screen.getByPlaceholderText("Type a message"), setSelectedImages, onSend }
}

function pasteImage(target: HTMLElement) {
	const file = new File(["png"], "screenshot.png", { type: "image/png" })
	return fireEvent.paste(target, {
		clipboardData: {
			items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
			getData: () => "",
		},
	})
}

describe("ChatTextArea model label", () => {
	beforeEach(() => {
		mocks.cloudState = {}
		mocks.selectedProvider = "anthropic"
		mocks.navigateToSettingsModelPicker.mockReset()
	})

	it("opens Local Models when the model runs on Ollama or LM Studio", () => {
		mocks.selectedProvider = "lmstudio"
		renderTextArea()
		fireEvent.click(screen.getByTitle("Open Local Models"))
		expect(mocks.navigateToSettingsModelPicker).toHaveBeenCalledWith({ targetSection: "local-models" })
	})

	it("shows the local provider, model, and local-only controls for a local task", () => {
		const { textarea } = renderTextArea()
		expect(screen.getByTitle("Open API Settings")).toHaveTextContent("anthropic:text-only-model")
		expect(screen.getByTestId("context-button")).toBeInTheDocument()
		expect(screen.getByTestId("mcp-toggle")).toBeInTheDocument()
		expect(screen.getByTestId("rules-toggle")).toBeInTheDocument()
		expect(screen.getByText(/Type @ for context/)).toBeInTheDocument()
		fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } })
		expect(screen.getByText("Problems")).toBeInTheDocument()
	})

	it.each([
		["a new task targets Cloud", { cloudSessionsEnabled: true, cloudTaskTarget: { target: "cloud" } }],
		["a cloud task is shown", { currentCloudTask: { sessionId: "ses-1", status: "running" } }],
	])("shows the cloud model and hides local-only controls when %s", (_case, cloudState) => {
		mocks.cloudState = { ...cloudState, cloudModelId: "anthropic/claude-sonnet-4.5" }
		const { textarea } = renderTextArea()
		expect(screen.getByTitle("Open API Settings")).toHaveTextContent("cline:anthropic/claude-sonnet-4.5")
		expect(screen.queryByTestId("mode-switch")).not.toBeInTheDocument()
		expect(screen.queryByTestId("context-button")).not.toBeInTheDocument()
		expect(screen.queryByTestId("mcp-toggle")).not.toBeInTheDocument()
		expect(screen.queryByTestId("rules-toggle")).not.toBeInTheDocument()
		expect(screen.getByTestId("files-button")).toBeInTheDocument()
		expect(screen.queryByText(/Type @ for context/)).not.toBeInTheDocument()
		fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } })
		expect(screen.queryByText("Problems")).not.toBeInTheDocument()
	})
})

describe("ChatTextArea image attachments vs. model capability", () => {
	beforeEach(() => {
		mocks.supportsImages = true
		mocks.cloudState = {}
		mocks.navigateToSettingsModelPicker.mockReset()
	})

	it("renders before optional cloud state has hydrated", () => {
		renderTextArea()

		expect(screen.getByPlaceholderText("Type a message")).toBeInTheDocument()
		expect(screen.getByTestId("mode-switch")).toBeInTheDocument()
	})

	it("still takes the image attach path on paste for a text-only model, without a refusal message", () => {
		mocks.supportsImages = false
		const { textarea } = renderTextArea()

		const notCanceled = pasteImage(textarea)

		expect(notCanceled).toBe(false) // preventDefault: the paste was handled as an image, not as text
		expect(screen.queryByText(/ignored/)).not.toBeInTheDocument()
	})

	it("badges attached images and offers a model switch when the model is text-only", () => {
		mocks.supportsImages = false
		renderTextArea([PNG_DATA_URL, PNG_DATA_URL])

		const notice = screen.getByTestId("images-unsupported-notice")
		expect(notice).toHaveTextContent("text-only-model doesn't support images, so the 2 attached images will be ignored.")
		expect(screen.getAllByTestId("image-unsupported-badge")).toHaveLength(2)

		// A native button, so keyboard users get Enter/Space activation without extra handlers.
		const chooseModel = screen.getByRole("button", { name: "Choose an image-capable model" })
		expect(chooseModel.tagName).toBe("BUTTON")
		fireEvent.click(chooseModel)
		expect(mocks.navigateToSettingsModelPicker).toHaveBeenCalledWith({ targetSection: "api-config" })
	})

	it("uses singular wording for one image", () => {
		mocks.supportsImages = false
		renderTextArea([PNG_DATA_URL])

		expect(screen.getByTestId("images-unsupported-notice")).toHaveTextContent("the attached image will be ignored")
		expect(screen.getByTestId("images-unsupported-notice")).toHaveTextContent("or remove it.")
	})

	it("shows nothing extra when the model supports images", () => {
		renderTextArea([PNG_DATA_URL])

		expect(screen.queryByTestId("images-unsupported-notice")).not.toBeInTheDocument()
		expect(screen.queryByTestId("image-unsupported-badge")).not.toBeInTheDocument()
	})

	it("fails open when the model's image support is unknown", () => {
		mocks.supportsImages = undefined
		renderTextArea([PNG_DATA_URL])

		expect(screen.queryByTestId("images-unsupported-notice")).not.toBeInTheDocument()
	})

	it("shows nothing for a text-only model while no images are attached", () => {
		mocks.supportsImages = false
		renderTextArea()

		expect(screen.queryByTestId("images-unsupported-notice")).not.toBeInTheDocument()
	})
})

describe("ChatTextArea Enter key", () => {
	beforeEach(() => {
		mocks.supportsImages = true
		mocks.cloudState = {}
		// `ClineAndroid` is what the app injects, and nothing else sets it, so this is the whole switch
		// between "a keyboard with a Shift" and "a phone".
		delete (window as unknown as { ClineAndroid?: unknown }).ClineAndroid
	})

	it("sends on Enter where there is a keyboard to hold Shift with", () => {
		const { textarea, onSend } = renderTextArea()

		// `false` is the event being cancelled, which is what stops the textarea inserting its own line.
		expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(false)
		expect(onSend).toHaveBeenCalledTimes(1)
	})

	it("leaves Enter to insert a new line on an Android host", () => {
		;(window as unknown as { ClineAndroid: unknown }).ClineAndroid = { postMessage: vi.fn() }
		const { textarea, onSend } = renderTextArea()

		// Not cancelled: the default action is what puts the new line in, and a soft keyboard's return key
		// has no Shift to send with, so sending here is what made multi-line prompts go out half-written.
		expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(true)
		expect(onSend).not.toHaveBeenCalled()
	})

	it("still sends on Ctrl+Enter from a hardware keyboard paired with the phone", () => {
		;(window as unknown as { ClineAndroid: unknown }).ClineAndroid = { postMessage: vi.fn() }
		const { textarea, onSend } = renderTextArea()

		expect(fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true })).toBe(false)
		expect(onSend).toHaveBeenCalledTimes(1)
	})

	it("still makes a new line on Android while the composer is disabled", () => {
		;(window as unknown as { ClineAndroid: unknown }).ClineAndroid = { postMessage: vi.fn() }
		const onSend = vi.fn()
		const setSelectedImages = vi.fn()
		render(
			<ChatTextArea
				activeQuote={null}
				inputValue=""
				onSelectFilesAndImages={vi.fn()}
				onSend={onSend}
				placeholderText="Type a message"
				selectedFiles={[]}
				selectedImages={[]}
				sendingDisabled
				setInputValue={vi.fn()}
				setSelectedFiles={vi.fn()}
				setSelectedImages={setSelectedImages}
				shouldDisableFilesAndImages={false}
			/>,
		)

		// A turn is streaming, so the send button is out of action — Enter has to stay the new-line key
		// here too, or the next message cannot be typed at all while the agent works.
		expect(fireEvent.keyDown(screen.getByPlaceholderText("Type a message"), { key: "Enter" })).toBe(true)
		expect(onSend).not.toHaveBeenCalled()
	})

	it("does not send on a plain Enter while the composer is disabled", () => {
		const onSend = vi.fn()
		const setSelectedImages = vi.fn()
		render(
			<ChatTextArea
				activeQuote={null}
				inputValue=""
				onSelectFilesAndImages={vi.fn()}
				onSend={onSend}
				placeholderText="Type a message"
				selectedFiles={[]}
				selectedImages={[]}
				sendingDisabled
				setInputValue={vi.fn()}
				setSelectedFiles={vi.fn()}
				setSelectedImages={setSelectedImages}
				shouldDisableFilesAndImages={false}
			/>,
		)

		expect(fireEvent.keyDown(screen.getByPlaceholderText("Type a message"), { key: "Enter" })).toBe(false)
		expect(onSend).not.toHaveBeenCalled()
	})
})
