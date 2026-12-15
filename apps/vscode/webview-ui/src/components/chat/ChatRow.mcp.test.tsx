import { render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import ChatRow from "./ChatRow"

const mocks = vi.hoisted(() => ({
	mcpServers: [] as unknown[],
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		backgroundEditEnabled: false,
		mcpServers: mocks.mcpServers,
		vscodeTerminalExecutionMode: "local",
		clineMessages: [],
		showFeatureTips: false,
		enableCheckpointsSetting: false,
		currentCloudTask: null,
		autoApprovalSettings: { actions: { useMcp: true } },
		setMcpServers: vi.fn(),
	}),
}))

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: {},
	UiServiceClient: {},
	McpServiceClient: {},
}))

const blenderToolDescription = "Run Python in the user's live Blender (bpy, bmesh, mathutils). Whatever it prints is returned."

const mcpToolUseMessage = {
	ts: 1,
	type: "ask" as const,
	ask: "use_mcp_server" as const,
	text: JSON.stringify({
		type: "use_mcp_tool",
		serverName: "Blender",
		toolName: "execute_blender_code",
		arguments: '{"code":"import bpy"}',
	}),
}

describe("ChatRow use_mcp_server row", () => {
	it("shows the tool name and arguments without the tool's full description", async () => {
		mocks.mcpServers = [
			{
				name: "Blender",
				tools: [{ name: "execute_blender_code", description: blenderToolDescription, autoApprove: false }],
			},
		]

		const { container } = render(
			<ChatRow
				isExpanded={false}
				isLast={false}
				message={mcpToolUseMessage}
				onHeightChange={vi.fn()}
				onLastRowContentChange={vi.fn()}
				onToggleExpand={vi.fn()}
			/>,
		)

		expect(screen.getByText("execute_blender_code")).toBeInTheDocument()
		expect(screen.getByText("Arguments")).toBeInTheDocument()
		// The code block fills its source in an effect (useRemark), so wait for it.
		await waitFor(() => expect(container.textContent).toContain('{"code":"import bpy"}'))
		expect(screen.queryByText(blenderToolDescription)).not.toBeInTheDocument()
	})
})
