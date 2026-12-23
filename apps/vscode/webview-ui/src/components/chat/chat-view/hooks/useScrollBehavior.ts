import { ClineMessage } from "@shared/ExtensionMessage"
import debounce from "debounce"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useEvent } from "react-use"
import { ListRange, VirtuosoHandle } from "react-virtuoso"
import { ScrollBehavior } from "../types/chatTypes"

// Height of the sticky user message header (padding + content)
const STICKY_HEADER_HEIGHT = 32

/**
 * How far the scroll position has to move up before it counts as someone reading backwards.
 * Sub-pixel rounding (fractional device pixel ratios, virtuoso's own adjustments) lands inside this
 * band, so a resting list never reads as an upward drag.
 */
const UPWARD_SCROLL_EPSILON = 2

/**
 * How long after the last touch / wheel / press on the scroller an upward scroll is still
 * attributed to that interaction. A fling keeps firing scroll events after the finger lifts, but
 * the first upward movement lands during the drag itself; this window only has to cover the gap
 * between `touchstart` and the scroll it produces, plus a scrollbar drag where the pointer holds
 * still while the list moves.
 */
const USER_SCROLL_INTENT_WINDOW_MS = 1_000

/**
 * The element that actually scrolls. Virtuoso owns its own scroller and puts the className we pass
 * on a child of it, so both spellings are checked before falling back to the container.
 */
function findScrollableElement(container: HTMLElement): HTMLElement {
	const virtuosoScroller = container.querySelector('[data-virtuoso-scroller="true"]') as HTMLElement | null
	if (virtuosoScroller) {
		return virtuosoScroller
	}
	const scrollable = container.querySelector(".scrollable") as HTMLElement | null
	return scrollable ?? container
}

/**
 * Custom hook for managing scroll behavior
 * Handles auto-scrolling, manual scrolling, and scroll-to-message functionality
 */
export function useScrollBehavior(
	messages: ClineMessage[],
	visibleMessages: ClineMessage[],
	groupedMessages: (ClineMessage | ClineMessage[])[],
	expandedRows: Record<number, boolean>,
	setExpandedRows: React.Dispatch<React.SetStateAction<Record<number, boolean>>>,
): ScrollBehavior & {
	isAtBottom: boolean
	setIsAtBottom: React.Dispatch<React.SetStateAction<boolean>>
	pendingScrollToMessage: number | null
	setPendingScrollToMessage: React.Dispatch<React.SetStateAction<number | null>>
	scrolledPastUserMessage: ClineMessage | null
	handleRangeChanged: (range: ListRange) => void
} {
	// Refs
	const virtuosoRef = useRef<VirtuosoHandle>(null)
	const scrollContainerRef = useRef<HTMLDivElement>(null)
	const disableAutoScrollRef = useRef(false)
	const layoutSettleScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

	// State
	const [isAtBottom, setIsAtBottom] = useState(false)
	const [pendingScrollToMessage, setPendingScrollToMessage] = useState<number | null>(null)
	const [scrolledPastUserMessage, setScrolledPastUserMessage] = useState<ClineMessage | null>(null)

	// Find all user feedback messages
	const userFeedbackMessages = useMemo(() => {
		return visibleMessages.filter((msg) => msg.say === "user_feedback")
	}, [visibleMessages])

	// Track scroll position to detect which user message has been scrolled past
	// Shows the most recent user message that's above the current viewport
	const checkScrolledPastUserMessage = useCallback(() => {
		const scrollContainer = scrollContainerRef.current
		if (!scrollContainer || userFeedbackMessages.length === 0) {
			setScrolledPastUserMessage(null)
			return
		}

		const containerRect = scrollContainer.getBoundingClientRect()

		// Find the most recent (last in order) user message that's been scrolled past
		// We iterate from the end to find the latest one that's above the viewport
		let mostRecentScrolledPast: ClineMessage | null = null

		// Track if we've found any visible message element in the DOM
		// This helps us determine if missing elements are above or below viewport
		let foundAnyVisibleElement = false

		for (let i = userFeedbackMessages.length - 1; i >= 0; i--) {
			const msg = userFeedbackMessages[i]
			const messageElement = scrollContainer.querySelector(`[data-message-ts="${msg.ts}"]`) as HTMLElement

			if (messageElement) {
				foundAnyVisibleElement = true
				const messageRect = messageElement.getBoundingClientRect()
				// Message is scrolled past if its bottom edge is above (or near) the container's top
				// Add a small threshold so the pin appears slightly before message fully scrolls out
				const threshold = 10
				if (messageRect.bottom < containerRect.top + threshold) {
					mostRecentScrolledPast = msg
					break // Found the most recent one that's scrolled past
				}
			} else {
				// Element not in DOM - it's virtualized out
				// Only consider it scrolled past if we've already found a visible element after it
				// (meaning this missing element is above the viewport, not below)
				if (foundAnyVisibleElement) {
					mostRecentScrolledPast = msg
					break
				}
				// If we haven't found any visible elements yet, this message might be
				// below the viewport, so continue looking for visible elements
			}
		}

		setScrolledPastUserMessage(mostRecentScrolledPast)
	}, [userFeedbackMessages])

	// Use scroll event listener - attach to the scrollable element inside the container
	useEffect(() => {
		const scrollContainer = scrollContainerRef.current
		if (!scrollContainer) {
			return
		}

		const scrollableElement = findScrollableElement(scrollContainer)

		const handleScroll = () => {
			checkScrolledPastUserMessage()
		}

		scrollableElement.addEventListener("scroll", handleScroll, { passive: true })

		// Also check on mount and when dependencies change
		checkScrolledPastUserMessage()

		return () => {
			scrollableElement.removeEventListener("scroll", handleScroll)
		}
	}, [checkScrolledPastUserMessage])

	// Stop following the stream when the reader scrolls back for older messages.
	//
	// `disableAutoScrollRef` is the gate every bottom-pinning path checks: a new row, a growing row,
	// the 500 ms layout-settle timer, and MessagesArea's turn-start pin. The only other thing that
	// could set it was a `wheel` event with a negative delta — an event a touchscreen never fires.
	//
	// Those listeners used to bind once (`[]` deps) to the scroller found at mount time, which is
	// wrong twice over, and both ways produced the device report "couldn't scroll up, it auto-scrolled
	// down" after reopening the app and opening the chat:
	//
	//  - The container ref belongs to `MessagesArea`, a child of the component that owns this hook,
	//    and it is only rendered once a conversation exists. Bound at mount it found nothing (no
	//    conversation yet — and with `[]` deps the effect never ran again, so a touchscreen could not
	//    opt out for the life of the page), or it found a scroller that was replaced later:
	//    `MessagesArea` keys Virtuoso on `task.ts`, so opening another conversation builds a brand
	//    new scrolling element and listeners left on the old one hear nothing.
	//  - `scroll` does not bubble, so an ancestor in the bubble phase would never see it anyway.
	//
	// So they go on the window in the capture phase, and the scroller is resolved per event from the
	// container ref — which also means upward movement is attributed only to the element the reader
	// is driving. Upward movement still has to follow a touch, wheel, or press on that scroller,
	// because it also happens on its own when content above the viewport shrinks (a row collapsing,
	// virtuoso re-measuring). Reaching the bottom clears the opt-out again (`atBottomStateChange` in
	// MessagesArea), so one flick up does not silently stop following for the rest of the task.
	useEffect(() => {
		/** The element whose position we are tracking; re-resolved per event, since it is not stable. */
		let trackedScroller: HTMLElement | null = null
		/** Memoized `findScrollableElement` result, invalidated whenever it leaves the container. */
		let cachedScroller: HTMLElement | null = null
		let lastScrollTop = 0
		let lastInteractionAt = 0

		/**
		 * The scroller an event belongs to, or null when it came from somewhere else (the composer,
		 * the navbar, another chat panel sharing this document).
		 */
		const resolveScroller = (target: EventTarget | null): HTMLElement | null => {
			const container = scrollContainerRef.current
			if (!container) {
				return null
			}
			const node = target instanceof Element ? target : null
			if (!node || !container.contains(node)) {
				return null
			}
			// Scroll events arrive at frame rate, so the lookup is cached and only redone when the list
			// was replaced underneath us (a task swap rebuilds it).
			if (!cachedScroller || !container.contains(cachedScroller)) {
				cachedScroller = findScrollableElement(container)
			}
			const scroller = cachedScroller
			return scroller === node || scroller.contains(node) ? scroller : null
		}

		const markInteraction = (event: Event) => {
			const scroller = resolveScroller(event.target)
			if (!scroller) {
				return
			}
			lastInteractionAt = Date.now()
			if (scroller !== trackedScroller) {
				// The touch is the first thing seen from this element: where it sits at that moment is
				// what the drag moves away from, so record it now rather than treating the next scroll
				// event as a baseline (a short flick produces only a handful of them).
				trackedScroller = scroller
				lastScrollTop = scroller.scrollTop
			}
		}

		const handleUserScroll = (event: Event) => {
			const scroller = resolveScroller(event.target)
			if (!scroller) {
				return
			}
			if (scroller !== trackedScroller) {
				// First event from this element (or a replacement after a task swap): where it sits
				// now is a starting point, not a movement the reader made.
				trackedScroller = scroller
				lastScrollTop = scroller.scrollTop
				return
			}
			const { scrollTop } = scroller
			const movedUp = scrollTop < lastScrollTop - UPWARD_SCROLL_EPSILON
			lastScrollTop = scrollTop
			if (movedUp && Date.now() - lastInteractionAt <= USER_SCROLL_INTENT_WINDOW_MS) {
				disableAutoScrollRef.current = true
			}
		}

		const interactionEvents: ReadonlyArray<"touchstart" | "touchmove" | "pointerdown" | "wheel"> = [
			"touchstart",
			"touchmove",
			"pointerdown",
			"wheel",
		]
		const listenerOptions: AddEventListenerOptions = { passive: true, capture: true }
		for (const event of interactionEvents) {
			window.addEventListener(event, markInteraction, listenerOptions)
		}
		window.addEventListener("scroll", handleUserScroll, listenerOptions)

		return () => {
			// The removals must match the capture flag, or the listener outlives this component and every
			// remount adds another one.
			for (const event of interactionEvents) {
				window.removeEventListener(event, markInteraction, listenerOptions)
			}
			window.removeEventListener("scroll", handleUserScroll, listenerOptions)
		}
	}, [])

	// Handler for when visible range changes in Virtuoso (kept for compatibility but not used for sticky)
	const handleRangeChanged = useCallback((_range: ListRange) => {
		// Range changed callback - we now use scroll position instead
		// but keep this for potential future use
	}, [])
	const scrollToBottomSmooth = useMemo(
		() =>
			debounce(
				() => {
					virtuosoRef.current?.scrollTo({
						top: Number.MAX_SAFE_INTEGER,
						behavior: "smooth",
					})
				},
				10,
				{ immediate: true },
			),
		[],
	)

	// Smooth scroll to bottom with debounce
	const scrollToBottomAuto = useCallback(() => {
		virtuosoRef.current?.scrollTo({
			top: Number.MAX_SAFE_INTEGER,
			behavior: "auto", // instant causes crash
		})
	}, [])

	const scrollToMessage = useCallback(
		(messageIndex: number) => {
			setPendingScrollToMessage(messageIndex)

			const targetMessage = messages[messageIndex]
			if (!targetMessage) {
				setPendingScrollToMessage(null)
				return
			}

			const visibleIndex = visibleMessages.findIndex((msg) => msg.ts === targetMessage.ts)
			if (visibleIndex === -1) {
				setPendingScrollToMessage(null)
				return
			}

			let groupIndex = -1

			for (let i = 0; i < groupedMessages.length; i++) {
				const group = groupedMessages[i]
				if (Array.isArray(group)) {
					const messageInGroup = group.some((msg) => msg.ts === targetMessage.ts)
					if (messageInGroup) {
						groupIndex = i
						break
					}
				} else {
					if (group.ts === targetMessage.ts) {
						groupIndex = i
						break
					}
				}
			}

			if (groupIndex !== -1) {
				setPendingScrollToMessage(null)
				disableAutoScrollRef.current = true

				// Check if this is the first user feedback message (no sticky header would show when scrolling to it)
				const isFirstUserMessage =
					groupIndex === 0 || !visibleMessages.slice(0, visibleIndex).some((msg) => msg.say === "user_feedback")

				const stickyHeaderOffset = isFirstUserMessage ? 0 : STICKY_HEADER_HEIGHT

				// Use scrollToIndex with offset - Virtuoso handles this more reliably than manual scrollTo
				requestAnimationFrame(() => {
					virtuosoRef.current?.scrollToIndex({
						index: groupIndex,
						align: "start",
						behavior: "smooth",
						offset: -stickyHeaderOffset,
					})
				})
			}
		},
		[messages, visibleMessages, groupedMessages],
	)

	// scroll when user toggles certain rows
	const toggleRowExpansion = useCallback(
		(ts: number, options?: { preserveAutoScroll?: boolean }) => {
			const isCollapsing = expandedRows[ts] ?? false
			const lastGroup = groupedMessages.at(-1)
			const isLast = Array.isArray(lastGroup) ? lastGroup[0].ts === ts : lastGroup?.ts === ts
			const secondToLastGroup = groupedMessages.at(-2)
			const isSecondToLast = Array.isArray(secondToLastGroup)
				? secondToLastGroup[0].ts === ts
				: secondToLastGroup?.ts === ts

			const isLastCollapsedApiReq =
				isLast &&
				!Array.isArray(lastGroup) && // Make sure it's not a browser session group
				lastGroup?.say === "api_req_started" &&
				!expandedRows[lastGroup.ts]

			setExpandedRows((prev) => ({
				...prev,
				[ts]: !prev[ts],
			}))

			// Disable auto-scroll when the user expands a row. Programmatic expansions
			// for active command output should keep bottom pinning engaged.
			if (!isCollapsing && !options?.preserveAutoScroll) {
				disableAutoScrollRef.current = true
			}
			// Only scroll on collapse, never on expand - expanding should stay in place
			if (isCollapsing && isAtBottom) {
				const timer = setTimeout(() => {
					scrollToBottomAuto()
				}, 0)
				return () => clearTimeout(timer)
			}
			if (isCollapsing && (isLast || isSecondToLast)) {
				if (isSecondToLast && !isLastCollapsedApiReq) {
					return
				}
				const timer = setTimeout(() => {
					scrollToBottomAuto()
				}, 0)
				return () => clearTimeout(timer)
			}
			// When expanding, don't scroll - let the element expand in place
		},
		[groupedMessages, expandedRows, scrollToBottomAuto, isAtBottom],
	)

	const clearLayoutSettleScrollTimers = useCallback(() => {
		if (layoutSettleScrollTimerRef.current !== null) {
			clearTimeout(layoutSettleScrollTimerRef.current)
			layoutSettleScrollTimerRef.current = null
		}
	}, [])

	const keepPinnedToBottomAfterLayout = useCallback(() => {
		if (disableAutoScrollRef.current) {
			return
		}

		if (layoutSettleScrollTimerRef.current !== null) {
			clearTimeout(layoutSettleScrollTimerRef.current)
		}
		layoutSettleScrollTimerRef.current = setTimeout(() => {
			if (!disableAutoScrollRef.current) {
				scrollToBottomSmooth()
			}
			layoutSettleScrollTimerRef.current = null
		}, 500)
	}, [scrollToBottomSmooth])

	const handleRowHeightChange = useCallback(
		(_isTaller: boolean) => {
			keepPinnedToBottomAfterLayout()
		},
		[keepPinnedToBottomAfterLayout],
	)

	const handleLastRowContentChange = useCallback(() => {
		keepPinnedToBottomAfterLayout()
	}, [keepPinnedToBottomAfterLayout])

	useEffect(() => clearLayoutSettleScrollTimers, [clearLayoutSettleScrollTimers])

	useEffect(() => {
		if (!disableAutoScrollRef.current) {
			scrollToBottomSmooth()
			setTimeout(() => {
				if (!disableAutoScrollRef.current) {
					scrollToBottomAuto()
				}
			}, 40)
			setTimeout(() => {
				if (!disableAutoScrollRef.current) {
					scrollToBottomAuto()
				}
			}, 70)
			// return () => clearTimeout(timer) // dont cleanup since if visibleMessages.length changes it cancels.
		}
	}, [groupedMessages.length, scrollToBottomSmooth, scrollToBottomAuto])

	useEffect(() => {
		if (pendingScrollToMessage !== null) {
			scrollToMessage(pendingScrollToMessage)
		}
	}, [pendingScrollToMessage, groupedMessages, scrollToMessage])

	const handleWheel = useCallback((event: Event) => {
		const wheelEvent = event as WheelEvent
		if (wheelEvent.deltaY && wheelEvent.deltaY < 0) {
			if (scrollContainerRef.current?.contains(wheelEvent.target as Node)) {
				// user scrolled up
				disableAutoScrollRef.current = true
			}
		}
	}, [])
	useEvent("wheel", handleWheel, window, { passive: true }) // passive improves scrolling performance

	// Keyboard scrolling emits no wheel event, so handle its keys in the list too: scrolling up turns
	// auto-scroll off, and End turns it back on (its scroll lands short of the bottom mid-stream)
	const handleKeyDown = useCallback((event: Event) => {
		const { key, target } = event as KeyboardEvent
		if (!scrollContainerRef.current?.contains(target as Node)) {
			return
		}
		if (["ArrowUp", "PageUp", "Home"].includes(key)) {
			disableAutoScrollRef.current = true
		} else if (key === "End") {
			disableAutoScrollRef.current = false
		}
	}, [])
	useEvent("keydown", handleKeyDown, window, { passive: true })

	return {
		virtuosoRef,
		scrollContainerRef,
		disableAutoScrollRef,
		scrollToBottomSmooth,
		scrollToBottomAuto,
		scrollToMessage,
		toggleRowExpansion,
		handleRowHeightChange,
		handleLastRowContentChange,
		/** Re-pin to the bottom once the current layout settles (see `keepPinnedToBottomAfterLayout`). */
		settleAtBottom: keepPinnedToBottomAfterLayout,
		isAtBottom,
		setIsAtBottom,
		pendingScrollToMessage,
		setPendingScrollToMessage,
		scrolledPastUserMessage,
		handleRangeChanged,
	}
}
