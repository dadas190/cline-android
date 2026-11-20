import { act, render, renderHook } from "@testing-library/react"
import type { MutableRefObject } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useScrollBehavior } from "./useScrollBehavior"

const commandMessage = {
	ts: 1,
	type: "ask",
	ask: "command",
	text: "echo hi",
}

describe("useScrollBehavior", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("scrolls to bottom after command output layout has been quiet for 500ms", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [], {}, vi.fn()))
		const scrollTo = vi.fn()
		act(() => {
			vi.runOnlyPendingTimers()
		})
		;(result.current.virtuosoRef as MutableRefObject<{ scrollTo: typeof scrollTo } | null>).current = { scrollTo }

		act(() => {
			result.current.handleLastRowContentChange()
		})

		expect(scrollTo).not.toHaveBeenCalled()

		act(() => {
			vi.advanceTimersByTime(499)
		})
		expect(scrollTo).not.toHaveBeenCalled()

		act(() => {
			vi.advanceTimersByTime(1)
		})
		expect(scrollTo).toHaveBeenCalledWith({
			top: Number.MAX_SAFE_INTEGER,
			behavior: "smooth",
		})
	})

	it("resets the 500ms wait when another command output change arrives", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [], {}, vi.fn()))
		const scrollTo = vi.fn()
		act(() => {
			vi.runOnlyPendingTimers()
		})
		;(result.current.virtuosoRef as MutableRefObject<{ scrollTo: typeof scrollTo } | null>).current = { scrollTo }

		act(() => {
			result.current.handleLastRowContentChange()
			scrollTo.mockClear()
			vi.advanceTimersByTime(400)
			result.current.handleLastRowContentChange()
			scrollTo.mockClear()
			vi.advanceTimersByTime(499)
		})
		expect(scrollTo).not.toHaveBeenCalled()

		act(() => {
			vi.advanceTimersByTime(1)
		})
		expect(scrollTo).toHaveBeenCalledWith({
			top: Number.MAX_SAFE_INTEGER,
			behavior: "smooth",
		})
	})

	it("does not re-pin command output changes after auto-scroll is disabled", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [], {}, vi.fn()))
		const scrollTo = vi.fn()
		;(result.current.virtuosoRef as MutableRefObject<{ scrollTo: typeof scrollTo } | null>).current = { scrollTo }

		act(() => {
			result.current.disableAutoScrollRef.current = true
			result.current.handleLastRowContentChange()
			vi.runAllTimers()
		})

		expect(scrollTo).not.toHaveBeenCalled()
	})

	it("disables auto-scroll when a user expands a row", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [commandMessage as any], {}, vi.fn()))

		act(() => {
			result.current.toggleRowExpansion(commandMessage.ts)
		})

		expect(result.current.disableAutoScrollRef.current).toBe(true)
	})

	it("keeps auto-scroll enabled when command output expands programmatically", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [commandMessage as any], {}, vi.fn()))

		act(() => {
			result.current.toggleRowExpansion(commandMessage.ts, { preserveAutoScroll: true })
		})

		expect(result.current.disableAutoScrollRef.current).toBe(false)
	})

	// --- reading backwards on a touchscreen -------------------------------------------------
	// The hook owns its container ref, so the only way to reach what it listens for is to render it
	// in the markup ChatView/MessagesArea give it: a container holding virtuoso's scroller, which is
	// the element that actually scrolls.

	function renderWithScroller() {
		let behavior!: ReturnType<typeof useScrollBehavior>
		const Harness = () => {
			const scrollBehavior = useScrollBehavior([], [], [], {}, vi.fn())
			behavior = scrollBehavior
			return (
				<div ref={scrollBehavior.scrollContainerRef}>
					<div data-virtuoso-scroller="true" />
				</div>
			)
		}
		render(<Harness />)
		const scroller = document.querySelector('[data-virtuoso-scroller="true"]') as HTMLElement

		// jsdom computes no layout, so its `scrollTop` setter always lands back on 0. Give the
		// scroller a scroll position the tests can move; the hook read 0 at mount, which is where
		// this starts too.
		let scrollTop = 0
		Object.defineProperty(scroller, "scrollTop", {
			configurable: true,
			get: () => scrollTop,
			set: (value: number) => {
				scrollTop = value
			},
		})

		return {
			behavior,
			/** A finger touching the list — the event a touchscreen produces and a wheel does not. */
			touch: () => scroller.dispatchEvent(new Event("touchstart")),
			/** Move the scroll position and report it, as a browser would during a drag. */
			scrollTo: (position: number) => {
				scroller.scrollTop = position
				scroller.dispatchEvent(new Event("scroll"))
			},
		}
	}

	it("stops following the stream when the reader drags up to older messages", () => {
		const { behavior, touch, scrollTo } = renderWithScroller()

		act(() => {
			scrollTo(500) // pinned at the bottom of a long transcript
			touch()
			scrollTo(400) // dragged up to read what came before
		})

		expect(behavior.disableAutoScrollRef.current).toBe(true)
	})

	it("stops following the stream on a touchmove alone", () => {
		const { behavior, scrollTo } = renderWithScroller()
		const scroller = document.querySelector('[data-virtuoso-scroller="true"]') as HTMLElement

		act(() => {
			scrollTo(500)
			scroller.dispatchEvent(new Event("touchmove"))
			scrollTo(400)
		})

		expect(behavior.disableAutoScrollRef.current).toBe(true)
	})

	it("leaves following on when the reader moves down", () => {
		const { behavior, touch, scrollTo } = renderWithScroller()

		act(() => {
			scrollTo(400)
			touch()
			scrollTo(500)
		})

		expect(behavior.disableAutoScrollRef.current).toBe(false)
	})

	it("does not blame the reader for an upward move they did not cause", () => {
		const { behavior, scrollTo } = renderWithScroller()

		act(() => {
			scrollTo(500)
			// A row above collapses and the browser clamps scrollTop down. No gesture behind it, so
			// this must not read as "the user is reading backwards".
			scrollTo(420)
		})

		expect(behavior.disableAutoScrollRef.current).toBe(false)
	})

	it("attributes an upward move only to a recent interaction", () => {
		const { behavior, touch, scrollTo } = renderWithScroller()

		act(() => {
			scrollTo(500)
			touch()
			vi.advanceTimersByTime(1_001)
			scrollTo(420)
		})

		expect(behavior.disableAutoScrollRef.current).toBe(false)
	})

	it("still honors a wheel scroll up on desktop", () => {
		const { behavior } = renderWithScroller()
		const scroller = document.querySelector('[data-virtuoso-scroller="true"]') as HTMLElement

		act(() => {
			scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }))
		})

		expect(behavior.disableAutoScrollRef.current).toBe(true)
	})
})
