import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import McpToolRow from "./McpToolRow"

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		autoApprovalSettings: { actions: { useMcp: true } },
		setMcpServers: vi.fn(),
	}),
}))

vi.mock("@/services/grpc-client", () => ({
	McpServiceClient: { toggleToolAutoApprove: vi.fn() },
}))

const tool = {
	name: "execute_blender_code",
	description: "Run Python in the user's live Blender (bpy, bmesh, mathutils).",
	autoApprove: false,
}

describe("McpToolRow", () => {
	it("shows the tool description by default, for the settings page", () => {
		render(<McpToolRow tool={tool} />)

		expect(screen.getByText(tool.description)).toBeInTheDocument()
	})

	it("hides the tool description for compact chat rows", () => {
		render(<McpToolRow showDescription={false} tool={tool} />)

		expect(screen.queryByText(tool.description)).not.toBeInTheDocument()
		expect(screen.getByText(tool.name)).toBeInTheDocument()
	})
})
