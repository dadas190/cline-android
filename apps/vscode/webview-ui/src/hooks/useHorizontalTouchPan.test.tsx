import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const claimPageGesture = vi.fn()
const releasePageClaim = vi.fn()
vi.mock("@/services/android-native", () => ({
	claimPageGesture: () => claimPageGesture(),
	releasePageClaim: () => releasePageClaim(),
}))

import { useHorizontalPanDelegate, useHorizontalTouchPan } from "./useHorizontalTouchPan"

function DirectPan() {
	const pan = useHorizontalTouchPan<HTMLDivElement>()
	return (
		<div
			data-testid="scroller"
			onTouchCancel={pan.onTouchEnd}
			onTouchEnd={pan.onTouchEnd}
			onTouchMove={pan.onTouchMove}
			onTouchStart={pan.onTouchStart}
			ref={pan.containerRef}
		/>
	)
}

function DelegatedPan() {
	const pan = useHorizontalPanDelegate()
	return (
		<div
			data-testid="block"
			onTouchCancel={pan.onTouchEnd}
			onTouchEnd={pan.onTouchEnd}
			onTouchMove={pan.onTouchMove}
			onTouchStart={pan.onTouchStart}>
			<p data-testid="text">plain prose</p>
			<pre data-testid="code">{"const x = 1"}</pre>
		</div>
	)
}

const touches = (x: number, y = 100) => [{ clientX: x, clientY: y }]

describe("useHorizontalTouchPan", () => {
	it("claims the gesture and pans the element by the finger's own delta", () => {
		claimPageGesture.mockClear()
		releasePageClaim.mockClear()
		render(<DirectPan />)
		const scroller = screen.getByTestId("scroller")

		fireEvent.touchStart(scroller, { touches: touches(200) })
		expect(claimPageGesture).toHaveBeenCalled()

		fireEvent.touchMove(scroller, { touches: touches(160) })
		expect(scroller.scrollLeft).toBe(40)
	})

	it("gives the gesture back only past a deliberate drag beyond the element's edge, and only once", () => {
		claimPageGesture.mockClear()
		releasePageClaim.mockClear()
		render(<DirectPan />)
		const scroller = screen.getByTestId("scroller")

		// jsdom has no layout, so the scroller reports zero width and every position is "at the edge":
		// the handover needs its deliberate distance, and no less.
		fireEvent.touchStart(scroller, { touches: touches(200) })
		fireEvent.touchMove(scroller, { touches: touches(160) })
		expect(releasePageClaim).not.toHaveBeenCalled()

		fireEvent.touchMove(scroller, { touches: touches(80) })
		expect(releasePageClaim).toHaveBeenCalledTimes(1)

		fireEvent.touchMove(scroller, { touches: touches(0) })
		expect(releasePageClaim).toHaveBeenCalledTimes(1)
	})

	it("does not accumulate past the edge on vertical-dominant moves", () => {
		claimPageGesture.mockClear()
		releasePageClaim.mockClear()
		render(<DirectPan />)
		const scroller = screen.getByTestId("scroller")

		fireEvent.touchStart(scroller, { touches: touches(200) })
		// A little horizontal travel at the edge, then a long vertical drag: whatever is behind the
		// content is scrolling, and the gesture must not be given back for it.
		fireEvent.touchMove(scroller, { touches: touches(160) })
		for (let step = 1; step <= 10; step++) {
			fireEvent.touchMove(scroller, { touches: touches(160, 100 + step * 20) })
		}
		expect(releasePageClaim).not.toHaveBeenCalled()
	})
})

describe("useHorizontalPanDelegate", () => {
	it("pan the code block under the finger, and claim nothing over plain prose", () => {
		claimPageGesture.mockClear()
		releasePageClaim.mockClear()
		render(<DelegatedPan />)
		const code = screen.getByTestId("code")
		const text = screen.getByTestId("text")

		// Over plain text the gesture is nobody's to claim: a flick over prose still belongs to the pager.
		fireEvent.touchStart(text, { touches: touches(200) })
		expect(claimPageGesture).not.toHaveBeenCalled()
		fireEvent.touchMove(text, { touches: touches(100) })
		expect(releasePageClaim).not.toHaveBeenCalled()

		// Over the code block the delegate resolves the pre, claims it, and pans it by the finger.
		fireEvent.touchStart(code, { touches: touches(200) })
		expect(claimPageGesture).toHaveBeenCalled()
		fireEvent.touchMove(code, { touches: touches(160) })
		expect(code.scrollLeft).toBe(40)
	})
})
