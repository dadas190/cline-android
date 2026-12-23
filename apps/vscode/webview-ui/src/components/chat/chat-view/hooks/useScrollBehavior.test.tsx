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

	it("turns auto-scroll off on a scroll-up key in the list and back on with End", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [], {}, vi.fn()))
		const container = document.createElement("div")
		document.body.appendChild(container)
		;(result.current.scrollContainerRef as MutableRefObject<HTMLDivElement | null>).current = container

		document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
		container.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }))
		expect(result.current.disableAutoScrollRef.current).toBe(false)

		container.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }))
		expect(result.current.disableAutoScrollRef.current).toBe(true)

		container.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }))
		expect(result.current.disableAutoScrollRef.current).toBe(false)

		container.remove()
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

	// --- the scroller is not the element that existed at mount -------------------------------
	// `MessagesArea` (which owns the container ref) only renders once a conversation exists, and it
	// keys Virtuoso on `task.ts`, so the scrolling element appears after mount and is replaced when
	// another conversation opens. Listeners bound to whatever was there at mount hear nothing after
	// that, which is how "couldn't scroll up, it auto-scrolled down" reached us: reopening the app
	// and opening a chat left every bottom-pinning path unopposed for the rest of the page's life.

	/** Give an element a scroll position jsdom can move (it computes no layout, so the setter sticks at 0). */
	function makeScrollable(el: HTMLElement, initial = 0): void {
		let scrollTop = initial
		Object.defineProperty(el, "scrollTop", {
			configurable: true,
			get: () => scrollTop,
			set: (value: number) => {
				scrollTop = value
			},
		})
	}

	function renderConversationLess() {
		let behavior!: ReturnType<typeof useScrollBehavior>
		const Harness = () => {
			const scrollBehavior = useScrollBehavior([], [], [], {}, vi.fn())
			behavior = scrollBehavior
			return <div ref={scrollBehavior.scrollContainerRef} />
		}
		const { rerender, unmount: teardown } = render(<Harness />)
		return {
			behavior,
			rerender: () => rerender(<Harness />),
			unmount: teardown,
			/** Attach a virtuoso scroller to the container, as opening a conversation does. */
			attachScroller: (position = 500): HTMLElement => {
				const scroller = document.createElement("div")
				scroller.setAttribute("data-virtuoso-scroller", "true")
				makeScrollable(scroller, position)
				document.querySelector("[data-virtuoso-scroller]")?.remove()
				behavior.scrollContainerRef.current?.appendChild(scroller)
				return scroller
			},
		}
	}

	it("notices an upward drag on a scroller that mounted after this hook", () => {
		const { behavior, attachScroller } = renderConversationLess()
		const scroller = attachScroller(500)

		act(() => {
			scroller.dispatchEvent(new Event("touchstart"))
			scroller.scrollTop = 400
			scroller.dispatchEvent(new Event("scroll"))
		})

		expect(behavior.disableAutoScrollRef.current).toBe(true)
	})

	it("notices an upward drag after the list remounts for another conversation", () => {
		const { behavior, attachScroller } = renderConversationLess()
		const first = attachScroller(500)

		act(() => {
			first.dispatchEvent(new Event("touchstart"))
			first.scrollTop = 400
			first.dispatchEvent(new Event("scroll"))
		})
		expect(behavior.disableAutoScrollRef.current).toBe(true)

		// Opening a stored conversation swaps the element (Virtuoso is keyed on the task row). The
		// reader's opt-out belongs to the transcript they were reading, so start from following...
		act(() => {
			behavior.disableAutoScrollRef.current = false
		})
		const second = attachScroller(900)

		act(() => {
			second.dispatchEvent(new Event("touchstart"))
			second.scrollTop = 700
			second.dispatchEvent(new Event("scroll"))
		})

		expect(behavior.disableAutoScrollRef.current).toBe(true)
	})

	it("does not read a remounted list's position as the reader scrolling up", () => {
		const { behavior, attachScroller } = renderConversationLess()
		const first = attachScroller(500)

		// The intent window is open from a touch on the old element...
		act(() => {
			first.dispatchEvent(new Event("touchstart"))
		})
		// ...and the list is then replaced further up the transcript (opening a stored conversation,
		// or virtuoso clamping after a re-measure). That drop belongs to the new element, not to the
		// reader, so it must not opt them out of following.
		const second = attachScroller(100)

		act(() => {
			second.dispatchEvent(new Event("scroll"))
		})

		expect(behavior.disableAutoScrollRef.current).toBe(false)
	})

	it("ignores touches outside the messages list", () => {
		const { behavior, attachScroller } = renderConversationLess()
		const scroller = attachScroller(500)
		const composer = document.createElement("div")
		document.body.appendChild(composer)

		act(() => {
			composer.dispatchEvent(new Event("touchstart", { bubbles: true }))
			scroller.scrollTop = 400
			scroller.dispatchEvent(new Event("scroll"))
		})

		expect(behavior.disableAutoScrollRef.current).toBe(false)
	})

	it("stops tracking once the chat unmounts", () => {
		const { behavior, attachScroller, unmount } = renderConversationLess()
		const scroller = attachScroller(500)
		unmount()

		act(() => {
			scroller.dispatchEvent(new Event("touchstart"))
			scroller.scrollTop = 300
			scroller.dispatchEvent(new Event("scroll"))
		})

		expect(behavior.disableAutoScrollRef.current).toBe(false)
	})
})
