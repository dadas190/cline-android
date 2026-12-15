import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const openFileRelativePath = vi.fn().mockResolvedValue(undefined)
vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: { openFileRelativePath: (request: unknown) => openFileRelativePath(request) },
}))
vi.mock("@shared/proto/cline/common", () => ({
	StringRequest: { create: (x: unknown) => x },
}))

const claimPageGesture = vi.fn()
const switchPageGesture = vi.fn()
vi.mock("@/services/android-native", () => ({
	claimPageGesture: () => claimPageGesture(),
	switchPageGesture: (direction: number) => switchPageGesture(direction),
}))

import { DiffEditRow } from "./DiffEditRow"

const patch = ["------- SEARCH", "old line", "=======", "new line", "+++++++ REPLACE"].join("\n")

describe("DiffEditRow", () => {
	it("opens a local task's file in the editor", () => {
		openFileRelativePath.mockClear()
		render(<DiffEditRow patch={patch} path="src/app.ts" />)

		fireEvent.click(screen.getByText("src/app.ts"))

		expect(openFileRelativePath).toHaveBeenCalledWith({ value: "src/app.ts" })
	})

	it("does not offer to open a file that lives in a cloud sandbox", () => {
		openFileRelativePath.mockClear()
		render(<DiffEditRow canOpenFile={false} patch={patch} path="src/app.ts" />)

		// The path is relative to the sandbox's /workspace; resolving it against the
		// local workspace would open an unrelated file or fail.
		fireEvent.click(screen.getByText("src/app.ts"))

		expect(openFileRelativePath).not.toHaveBeenCalled()
		expect(screen.queryByTitle("Open file in editor")).toBeNull()
	})

	it("claims the gesture, then turns the page only past a deliberate drag beyond the card's edge", () => {
		claimPageGesture.mockClear()
		switchPageGesture.mockClear()
		render(<DiffEditRow patch={patch} path="src/app.ts" />)

		const scroller = document.querySelector<HTMLElement>(".overflow-x-auto")
		expect(scroller).not.toBeNull()
		const touches = (x: number) => [{ clientX: x, clientY: 100 }]

		// The finger landing on the card is the app's cue that this gesture is the card's.
		fireEvent.touchStart(scroller as HTMLElement, { touches: touches(200) })
		expect(claimPageGesture).toHaveBeenCalled()

		// jsdom has no layout, so the scroller reports zero width and every position is "at the edge":
		// the escape needs its deliberate distance, and no less. A 40px move pans and stops there.
		fireEvent.touchMove(scroller as HTMLElement, { touches: touches(160) })
		expect(switchPageGesture).not.toHaveBeenCalled()

		// The next move carries the gesture 80px past the edge in total — enough to ask for the next
		// page: the finger travelled left, which uncovers the lines to the right.
		fireEvent.touchMove(scroller as HTMLElement, { touches: touches(80) })
		expect(switchPageGesture).toHaveBeenCalledTimes(1)
		expect(switchPageGesture).toHaveBeenCalledWith(1)

		// Latched once per gesture: the page is already turning under the finger, and a second ask
		// would turn it twice.
		fireEvent.touchMove(scroller as HTMLElement, { touches: touches(0) })
		expect(switchPageGesture).toHaveBeenCalledTimes(1)
	})
})
