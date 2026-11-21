/**
 * The Customize screen's two platform shapes, checked where they are decided rather than on a device.
 *
 * A phone gets the MCP catalog — it is one HTTP GET, and installing an entry is a settings-file write this host already
 * does — and nothing else from it: skills install with `npx -g` into a directory no Termux turn reads, plugins bring a
 * process model this runtime does not run. So the phone shows one tab, must fetch the catalog anyway, and must not offer
 * "Edit Configuration" (`openMcpSettings` there can only answer with a path and an adb hint). Desktop keeps both.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import MarketplaceView from "./MarketplaceView"

const mocks = vi.hoisted(() => ({
	standalone: false,
	catalog: vi.fn(),
	localEntries: vi.fn(),
	installedEntries: vi.fn(),
	openMcpSettings: vi.fn(),
}))

vi.mock("@/config/platform.config", async () => {
	const actual = await vi.importActual<Record<string, unknown>>("@/config/platform.config")
	const platformTypes = actual.PlatformType as Record<string, string>
	return {
		...actual,
		// A getter, so one test run can cover both platforms without re-mocking the module between files.
		PLATFORM_CONFIG: {
			get type() {
				return mocks.standalone ? platformTypes.STANDALONE : platformTypes.VSCODE
			},
		},
	}
})

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		remoteConfigSettings: {},
		environment: "production",
		mcpServers: [],
		setMcpServers: vi.fn(),
		navigateToSettings: vi.fn(),
	}),
}))

vi.mock("@/services/grpc-client", () => ({
	MarketplaceServiceClient: {
		getMarketplaceCatalog: mocks.catalog,
		listMarketplaceLocalInstalledEntries: mocks.localEntries,
		listMarketplaceInstalledEntries: mocks.installedEntries,
	},
	McpServiceClient: { openMcpSettings: mocks.openMcpSettings },
}))

vi.mock("../mcp/configuration/tabs/add-server/AddRemoteServerForm", () => ({
	default: () => <div>Add Server Form</div>,
}))

beforeEach(() => {
	mocks.standalone = false
	mocks.catalog.mockReset().mockResolvedValue({ entries: [] })
	mocks.localEntries.mockReset().mockResolvedValue({ entries: [] })
	mocks.installedEntries.mockReset().mockResolvedValue({ installedKeys: [] })
	mocks.openMcpSettings.mockReset()
})

afterEach(() => cleanup())

describe("the phone's Customize screen", () => {
	it("fetches the catalog, which is what makes browsing work here at all", async () => {
		mocks.standalone = true
		render(<MarketplaceView onDone={vi.fn()} />)

		await waitFor(() => expect(mocks.catalog).toHaveBeenCalledTimes(1))
		expect(mocks.localEntries).toHaveBeenCalledTimes(1)
	})

	it("offers MCP and Skills but no Plugins, and opens on MCP", async () => {
		mocks.standalone = true
		render(<MarketplaceView onDone={vi.fn()} />)
		await waitFor(() => expect(mocks.catalog).toHaveBeenCalled())

		const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent ?? "")
		expect(tabs.some((label) => label.includes("MCP"))).toBe(true)
		// A skill is a download this host does itself, so the tab it installs from is here too.
		expect(tabs.filter((label) => label.includes("Skills"))).toHaveLength(1)
		expect(tabs.filter((label) => label.includes("Plugin"))).toHaveLength(0)
		// It opens on MCP because that is the screen the phone reaches this from — Skills is a tap away, not a surprise.
		expect(screen.getByRole("tab", { name: /MCP/ })).toHaveAttribute("aria-selected", "true")
	})

	it("lists a skill row so that it can be installed here", async () => {
		mocks.standalone = true
		mocks.catalog.mockResolvedValue({
			entries: [
				{
					id: "pdf-tools",
					type: "skill",
					name: "PDF Tools",
					tagline: "Read and write PDFs",
					tags: [],
					sourceUrl: "https://github.com/cline/skills",
				},
			],
		})
		render(<MarketplaceView onDone={vi.fn()} />)
		await waitFor(() => expect(screen.getByRole("tab", { name: /Skills/ })).toBeInTheDocument())

		fireEvent.click(screen.getByRole("tab", { name: /Skills/ }))
		fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }))
		// Not filtered out on the way through: the host downloads this row, so the page has to show it.
		await waitFor(() => expect(screen.getAllByText("PDF Tools").length).toBeGreaterThan(0))
	})

	it("adds a server through one button, whatever its transport", async () => {
		mocks.standalone = true
		render(<MarketplaceView onDone={vi.fn()} />)

		// Wait for the panel itself rather than the request: the section shows a progress ring until both calls settle, and
		// asserting absence against that empty shell would pass for the wrong reason. Text, not role — `VSCodeButton` is a
		// custom element whose shadow root never upgrades in jsdom, so its accessible name does not exist here.
		await waitFor(() => expect(screen.getByText("Add MCP Server")).toBeInTheDocument())
		// The pair this replaces: one button per transport, which read as two kinds of server to understand.
		expect(screen.queryByText("Add Remote Server")).not.toBeInTheDocument()
		expect(screen.queryByText("Add Local Server")).not.toBeInTheDocument()
	})

	it("offers no route to a settings file there is no editor to open", async () => {
		mocks.standalone = true
		render(<MarketplaceView onDone={vi.fn()} />)
		await waitFor(() => expect(screen.getByText("Add MCP Server")).toBeInTheDocument())

		expect(screen.queryByText("Edit Configuration")).not.toBeInTheDocument()
	})
})

describe("the desktop's Customize screen", () => {
	it("keeps the settings-file route next to the same add button", async () => {
		render(<MarketplaceView initialType="mcp" onDone={vi.fn()} />)
		await waitFor(() => expect(screen.getByText("Add MCP Server")).toBeInTheDocument())

		expect(screen.getByText("Edit Configuration")).toBeInTheDocument()
	})

	it("still lists skills, which this host can install", async () => {
		render(<MarketplaceView onDone={vi.fn()} />)
		await waitFor(() => expect(mocks.catalog).toHaveBeenCalled())

		expect(screen.getByRole("tab", { name: /Skills/ })).toBeInTheDocument()
	})
})
