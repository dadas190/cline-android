import type { HistoryItem } from "@shared/HistoryItem"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TaskServiceClient } from "@/services/grpc-client"
import HistoryPreview from "./HistoryPreview"

vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: { showTaskWithId: vi.fn() },
}))

vi.mock("@/hooks/useUsageCostVisibility", () => ({
	useUsageCostVisibility: () => () => true,
}))

vi.mock("@/hooks/useResolvedCloudStatuses", () => ({
	useResolvedCloudStatuses: () => new Map<string, string>(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		taskHistory: [
			{
				id: "task-1",
				ts: Date.now(),
				task: "Write a very long report",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				executionTarget: "remote",
			} as HistoryItem,
		],
	}),
}))

type ShowTaskResult = Awaited<ReturnType<typeof TaskServiceClient.showTaskWithId>>

/** The welcome screen's "Recent" list opens tasks through the same RPC, so it gets the same wait. */
describe("HistoryPreview", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("shows a spinner on the recent-task row while a remote open is in flight, then clears it", async () => {
		let settleOpen: (() => void) | undefined
		vi.mocked(TaskServiceClient.showTaskWithId).mockImplementation(
			() =>
				new Promise<ShowTaskResult>((resolve) => {
					settleOpen = () => resolve({} as ShowTaskResult)
				}),
		)

		render(<HistoryPreview showHistoryView={vi.fn()} />)
		await userEvent.click(screen.getByText("Write a very long report"))

		await waitFor(() => expect(screen.getByTestId("opening-task-spinner")).toBeInTheDocument(), { timeout: 2000 })

		await act(async () => settleOpen?.())
		await waitFor(() => expect(screen.queryByTestId("opening-task-spinner")).not.toBeInTheDocument())
	})
})
