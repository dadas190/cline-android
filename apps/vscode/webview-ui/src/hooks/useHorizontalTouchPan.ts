import { useCallback, useRef } from "react"
import { claimPageGesture, releasePageClaim } from "@/services/android-native"

/**
 * How far a drag must continue past a scrollable element's edge — in CSS pixels, roughly a sixth of a
 * phone's width — before the element gives the gesture back to the app's pager. Short enough that a
 * reading drag never reaches it inside the content, long enough that bumping an edge and stopping gives
 * nothing back.
 */
export const EDGE_ESCAPE_PX = 72

/**
 * One pan gesture's scratchpad: the scrollable element under the finger, the finger's previous position,
 * how far it has travelled past the edge in a direction the content cannot follow, and whether the
 * gesture has already been given back.
 */
interface PanGesture {
	container: HTMLElement | null
	lastX: number | null
	lastY: number | null
	pastEdgePx: number
	handedOff: boolean
}

const freshGesture = (): PanGesture => ({ container: null, lastX: null, lastY: null, pastEdgePx: 0, handedOff: false })

/**
 * The finger has landed on — or beside — something scrollable: remember it and, when there is something
 * under the finger, tell the app's pager gate that this gesture belongs to the content. On a horizontally
 * scrollable element a reading drag and a page flick are the same motion, and only the page knows what is
 * under the finger; the claim is a no-op on hosts without the pager gate.
 */
function panStart(gesture: PanGesture, container: HTMLElement | null, x: number | null, y: number | null): void {
	gesture.container = container
	gesture.lastX = x
	gesture.lastY = y
	gesture.pastEdgePx = 0
	gesture.handedOff = false
	if (container) {
		claimPageGesture()
	}
}

/**
 * One move of a pan: the content moves by the finger's own delta — which is the whole point, since on
 * some device WebViews a horizontal gesture never reaches the native panning code — and a drag that has
 * run to the content's edge in its direction of travel accumulates the blocked distance. Past
 * [EDGE_ESCAPE_PX] the gesture is given back ([releasePageClaim]): the app's gate hands the still-down
 * gesture to the pager on its next horizontal move, and the new page follows the finger from the
 * handover point at the finger's own speed. Only horizontal-dominant moves count toward that distance, so
 * a diagonal scroll of whatever is behind the content cannot trigger it, and the giving-back is latched
 * once per gesture: the gesture is already on its way to the pager, and a second ask would hand it over
 * twice.
 */
function panMove(gesture: PanGesture, x: number, y: number): void {
	const container = gesture.container
	if (!container || gesture.lastX === null || gesture.lastY === null) {
		return
	}
	const dx = x - gesture.lastX
	const dy = y - gesture.lastY
	container.scrollLeft -= dx
	gesture.lastX = x
	gesture.lastY = y

	if (gesture.handedOff || Math.abs(dx) <= Math.abs(dy)) {
		return
	}
	const atLeftEdge = container.scrollLeft <= 1
	const atRightEdge = container.scrollLeft >= container.scrollWidth - container.clientWidth - 1
	const blockedAtEdge = (dx < 0 && atRightEdge) || (dx > 0 && atLeftEdge)
	if (!blockedAtEdge) {
		gesture.pastEdgePx = 0
		return
	}
	gesture.pastEdgePx += Math.abs(dx)
	if (gesture.pastEdgePx >= EDGE_ESCAPE_PX) {
		gesture.handedOff = true
		releasePageClaim()
	}
}

/** The gesture is over — by the finger, or by the pager taking it back mid-gesture (touchcancel). */
function panEnd(gesture: PanGesture): void {
	gesture.container = null
	gesture.lastX = null
	gesture.lastY = null
	gesture.pastEdgePx = 0
	gesture.handedOff = false
}

/**
 * Touch panning for one horizontally scrollable element — a file-edit diff card, a collapsible code
 * block — on the Android host, where the pager gate around the pages would otherwise decide what the
 * gesture means from finger speed alone.
 *
 * Spread the returned handlers on the scrollable element and put [containerRef] on its ref. The element
 * also needs `[touch-action: pan-y]`: that is what keeps vertical panning native — the element's own
 * overflow, then whatever is behind it — while sideways gestures are delivered here instead of being
 * half-handled natively. When the pager takes the gesture back mid-gesture, the element receives
 * touchcancel; the same [onTouchEnd] resets it.
 */
export function useHorizontalTouchPan<T extends HTMLElement = HTMLDivElement>() {
	const containerRef = useRef<T | null>(null)
	const gestureRef = useRef<PanGesture>(freshGesture())

	const onTouchStart = useCallback((event: React.TouchEvent) => {
		const single = event.touches.length === 1
		panStart(
			gestureRef.current,
			containerRef.current,
			single ? event.touches[0].clientX : null,
			single ? event.touches[0].clientY : null,
		)
	}, [])

	const onTouchMove = useCallback((event: React.TouchEvent) => {
		if (event.touches.length !== 1) {
			return
		}
		panMove(gestureRef.current, event.touches[0].clientX, event.touches[0].clientY)
	}, [])

	const onTouchEnd = useCallback(() => {
		panEnd(gestureRef.current)
	}, [])

	return { containerRef, onTouchEnd, onTouchMove, onTouchStart }
}

/**
 * The same panning for many horizontally scrollable elements that cannot carry handlers of their own —
 * raw HTML code blocks rendered from markdown. Spread the returned handlers on their ancestor; the
 * scrollable element under the finger is resolved per gesture with a `closest("pre")` lookup, and touch
 * targets are fixed for the length of a gesture, so one resolution at the start serves the whole pan.
 *
 * Gestures that do not land on a code block claim nothing and pan nothing: a flick over plain prose is
 * still the pager's to decide.
 */
export function useHorizontalPanDelegate() {
	const gestureRef = useRef<PanGesture>(freshGesture())

	const onTouchStart = useCallback((event: React.TouchEvent) => {
		const single = event.touches.length === 1
		const target = event.target
		const container = target instanceof HTMLElement ? target.closest("pre") : null
		panStart(
			gestureRef.current,
			container,
			single ? event.touches[0].clientX : null,
			single ? event.touches[0].clientY : null,
		)
	}, [])

	const onTouchMove = useCallback((event: React.TouchEvent) => {
		if (event.touches.length !== 1) {
			return
		}
		panMove(gestureRef.current, event.touches[0].clientX, event.touches[0].clientY)
	}, [])

	const onTouchEnd = useCallback(() => {
		panEnd(gestureRef.current)
	}, [])

	return { onTouchEnd, onTouchMove, onTouchStart }
}
