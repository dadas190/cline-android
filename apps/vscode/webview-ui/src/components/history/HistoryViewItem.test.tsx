import type { HistoryItem } from "@shared/HistoryItem"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TaskServiceClient } from "@/services/grpc-client"
import HistoryViewItem from "./HistoryViewItem"

vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: {
		exportTaskWithId: vi.fn(),
		showTaskWithId: vi.fn(),
	},
}))

vi.mock("@/hooks/useUsageCostVisibility", () => ({
	useUsageCostVisibility: () => () => true,
}))

type ShowTaskResult = Awaited<ReturnType<typeof TaskServiceClient.showTaskWithId>>

/**
 * Tapping a history row used to be fire-and-forget: on a remote conversation the host copies the
 * session from the execution target first, so a large transcript left the list sitting with no
 * feedback for seconds — which reads as a dead button. These pin the spinner that replaced it,
 * and that it never appears for an open that settles quickly or outlives one that fails.
 */
describe("HistoryViewItem", () => {
	const item: HistoryItem = {
		id: "task-1",
		ts: Date.now(),
		task: "Write a very long report",
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		isFavorited: false,
		isLegacy: false,
		executionTarget: "remote",
	}

	const renderItem = () =>
		render(
			<HistoryViewItem
				handleDeleteHistoryItem={vi.fn()}
				handleHistorySelect={vi.fn()}
				index={0}
				item={item}
				pendingFavoriteToggles={{}}
				selectedItems={[]}
				toggleFavorite={vi.fn()}
			/>,
		)

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("shows a spinner on the row while a slow open is in flight, and clears it when the open settles", async () => {
		let settleOpen: (() => void) | undefined
		vi.mocked(TaskServiceClient.showTaskWithId).mockImplementation(
			() =>
				new Promise<ShowTaskResult>((resolve) => {
					settleOpen = () => resolve({} as ShowTaskResult)
				}),
		)

		renderItem()
		await userEvent.click(screen.getByText("Write a very long report"))

		expect(TaskServiceClient.showTaskWithId).toHaveBeenCalledTimes(1)
		// Inside the delay threshold: no spinner yet, so a fast open never flashes one.
		expect(screen.queryByTestId("opening-task-spinner")).not.toBeInTheDocument()

		await waitFor(() => expect(screen.getByTestId("opening-task-spinner")).toBeInTheDocument(), { timeout: 2000 })

		await act(async () => settleOpen?.())
		await waitFor(() => expect(screen.queryByTestId("opening-task-spinner")).not.toBeInTheDocument())
	})

	it("never flashes a spinner for an open that settles quickly", async () => {
		vi.mocked(TaskServiceClient.showTaskWithId).mockResolvedValue({} as ShowTaskResult)

		renderItem()
		await userEvent.click(screen.getByText("Write a very long report"))
		await waitFor(() => expect(TaskServiceClient.showTaskWithId).toHaveBeenCalledTimes(1))

		// Wait past the spinner delay; nothing should have appeared in the meantime.
		await new Promise((resolve) => setTimeout(resolve, 400))
		expect(screen.queryByTestId("opening-task-spinner")).not.toBeInTheDocument()
	})

	it("clears the spinner when the open fails, so the row can be tapped again", async () => {
		let rejectOpen: ((error: Error) => void) | undefined
		vi.mocked(TaskServiceClient.showTaskWithId).mockImplementation(
			() =>
				new Promise<ShowTaskResult>((_resolve, reject) => {
					rejectOpen = reject
				}),
		)

		renderItem()
		const row = screen.getByText("Write a very long report")
		await userEvent.click(row)
		await waitFor(() => expect(screen.getByTestId("opening-task-spinner")).toBeInTheDocument(), { timeout: 2000 })

		await act(async () => rejectOpen?.(new Error("Could not copy the session from the execution target")))
		await waitFor(() => expect(screen.queryByTestId("opening-task-spinner")).not.toBeInTheDocument())

		vi.mocked(TaskServiceClient.showTaskWithId).mockResolvedValue({} as ShowTaskResult)
		await userEvent.click(row)
		expect(TaskServiceClient.showTaskWithId).toHaveBeenCalledTimes(2)
	})

	it("ignores a second tap while an open is in flight", async () => {
		vi.mocked(TaskServiceClient.showTaskWithId).mockImplementation(() => new Promise<ShowTaskResult>(() => {}))

		renderItem()
		const row = screen.getByText("Write a very long report")
		await userEvent.click(row)
		await userEvent.click(row)
		expect(TaskServiceClient.showTaskWithId).toHaveBeenCalledTimes(1)
	})
})
