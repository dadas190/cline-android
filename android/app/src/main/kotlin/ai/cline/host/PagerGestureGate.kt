package ai.cline.host

import android.content.Context
import android.util.Log
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.FrameLayout
import kotlin.math.abs

/**
 * The pager's gesture gate: the pages keep every horizontal gesture unless a flick takes it back.
 *
 * ViewPager2's drag interceptor claims a gesture on sideways travel alone — a page drag starts as soon as
 * the finger has moved past the platform's touch slop, roughly 8dp, with no check that the gesture is not
 * primarily vertical, and no check that it belongs to the page under the finger. Both misses showed up as
 * the same broken feel: a scroll-up whose thumb drifted sideways got ripped into a tab switch, and a slow
 * drag across a wide diff in the chat — the only gesture that can read a line the screen is too narrow to
 * show — switched pages instead of scrolling the diff sideways.
 *
 * The gate wraps the pager and flags its RecyclerView against intercepting for the whole of every
 * gesture, so the pages win their gestures by default, exactly as they would with no pager at all: the
 * chat's WebView and its horizontally scrollable cards scroll, the terminal keeps its drags, the file
 * screens keep their lists. The one thing the gate takes back is a page swipe, and it takes it back only
 * from a flick — sideways travel past [PAGE_SLOP_MULTIPLIER]x the platform's slop *and* horizontal speed
 * at or past [LIFT_VELOCITY_DP_PER_SECOND]. A slow drag, however far, stays the page's: reading a wide
 * diff is a drag, and a drag must never be mistaken for a request to leave the page.
 *
 * The claim is made after each down event has been dispatched, and re-asserted on every move: the
 * framework clears the disallow-intercept flag when a down arrives, so a claim made before the dispatch
 * never survives it. This gate learned that the hard way — an early version armed the flag before the
 * dispatch, the framework wiped it, and the pager quietly reverted to claiming every gesture at its raw
 * slop.
 *
 * Speed, not distance, is the discriminator on purpose. The gesture that must reach the pager and the
 * gesture that must not look alike at every distance — a person reading content drags it slowly, and a
 * person leaving a page flicks it away, so speed is the one thing that tells them apart.
 *
 * Speed alone has one blind spot, and it is the one that matters on the chat page: on a horizontally
 * scrollable card — a file-edit diff — a reading drag and a page flick are the same motion, and no bar
 * set above the reading drags stays below the flicks forever. So the gate also listens for the page's
 * word: [claimForPage] marks the current gesture as the page's, and a claimed gesture is never lifted,
 * whatever it does. The card claims from its first touch, well ahead of the finger's first pixels, so a
 * reading drag is always the page's; only a flick thrown fast enough to cover the slop bar before the
 * claim lands can still take the page back — and a flick that fast is a flick either way.
 *
 * A claimed gesture has one way back, and it is the page's to choose: a drag that runs to the end of a
 * scrollable card has nowhere left to go inside the card, so the page gives the gesture back
 * ([releaseForPage]) and the gate hands it to the pager on the next horizontal move, however slow — the
 * new page follows the finger from the handover point, at the finger's own speed, instead of jumping to
 * it. The handover is the page's admission that the gesture has outgrown the card; it never happens by
 * speed or distance alone.
 *
 * [MotionEvent.ACTION_DOWN] and [MotionEvent.ACTION_UP] pass through untouched, so taps reach the pages
 * unchanged, and no move is ever withheld: the gate adds no lag of its own — the pager is simply not
 * listening for most of them.
 */
class PagerGestureGate(context: Context) : FrameLayout(context) {

	/** Where a flick's sideways travel starts counting: the platform's slop, multiplied into deliberateness. */
	private val pageSlop = ViewConfiguration.get(context).scaledTouchSlop * PAGE_SLOP_MULTIPLIER

	private val density = resources.displayMetrics.density

	/** The flick's speed bar in px/s — the density-independent bar, scaled to this screen. */
	private val liftVelocity = LIFT_VELOCITY_DP_PER_SECOND * density

	private var downX = 0f
	private var downY = 0f

	/** True once this gesture has been handed to the pager; a gesture is handed over at most once. */
	private var lifted = false

	/**
	 * True once the page has claimed this gesture ([claimForPage]); a claimed gesture is never lifted.
	 * Volatile because the fallback bridge delivers the claim on the JavaBridge thread rather than the
	 * UI thread — the primary listener delivers on the UI thread, and either way the flag is a single
	 * boolean read on the UI thread and written from wherever the claim arrives.
	 */
	@Volatile
	private var pageClaimed = false

	/**
	 * True once the page has given this gesture back at the end of what the card can show
	 * ([releaseForPage]); the claim stops being absolute and the next horizontal move hands the gesture
	 * to the pager. Volatile for the same reason as [pageClaimed]: the release arrives on the bridge
	 * thread.
	 */
	@Volatile
	private var pageReleased = false

	/** The finger's position at the previous move — the handoff judges each move on its own direction. */
	private var lastMoveX = 0f
	private var lastMoveY = 0f

	/** The finger's recent moves — x and event time in **milliseconds** (what [MotionEvent.getEventTime]
	 *  reports), oldest first — the flick's evidence. */
	private val sampleX = FloatArray(SAMPLES)
	private val sampleTimeMs = LongArray(SAMPLES)
	private var sampleCount = 0

	override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
		when (ev.actionMasked) {
			MotionEvent.ACTION_DOWN -> {
				downX = ev.x
				downY = ev.y
				lifted = false
				pageClaimed = false
				pageReleased = false
				lastMoveX = ev.x
				lastMoveY = ev.y
				sampleCount = 0
				val handled = super.dispatchTouchEvent(ev)
				// The pages own the gesture from the first pixel: the pager's interceptor is flagged off
				// until the finger proves, with a flick, that it wants a page. The claim is made after the
				// down has been dispatched — the framework clears the flag when a down arrives, so a claim
				// made before the dispatch would be wiped before it could do anything.
				val rv = pagerRecyclerView()
				if (rv == null) {
					// Loud, because this is the shape of a silently dead gate: every gesture reverts to
					// the pager's raw behaviour and nothing in the UI says why.
					Log.w(TAG, "down: the pager's RecyclerView was not found — this gesture is unguarded")
				}
				rv?.requestDisallowInterceptTouchEvent(true)
				return handled
			}

			MotionEvent.ACTION_MOVE -> {
				recordSample(ev)
				val moveDx = ev.x - lastMoveX
				val moveDy = ev.y - lastMoveY
				lastMoveX = ev.x
				lastMoveY = ev.y
				// One finger only: a pinch is the page's business, never the pager's.
				if (!lifted && ev.pointerCount == 1) {
					// Re-asserted on every move, so the claim survives whatever might clear it mid-gesture:
					// the pager must not see a single move without the flag on.
					pagerRecyclerView()?.requestDisallowInterceptTouchEvent(true)
					if (pageReleased && shouldHandOff(moveDx, moveDy)) {
						// The edge handoff: the page ran this gesture to the end of its scrollable card and
						// gave the rest of it back. The next horizontal move — however slow — hands the
						// still-down gesture to the pager, which claims it mid-drag and lets the new page
						// follow the finger from this point, at the finger's own speed. Vertical moves are
						// left to the page: the chat behind the card still scrolls.
						lifted = true
						// The flag is off before the pager sees this very move, and the pager claims the
						// gesture — which has by now travelled far past its own slop — from the finger's
						// current position, so the page starts with it instead of jumping to it.
						pagerRecyclerView()?.requestDisallowInterceptTouchEvent(false)
					} else if (pageClaimed) {
						// The page owns this gesture for its whole length — a reading drag on a scrollable
						// card is the page's by the page's own word, whatever the finger's speed says.
					} else {
						val dx = ev.x - downX
						val dy = ev.y - downY
						val speed = flickSpeed()
						if (shouldLift(dx, dy, speed, pageSlop, liftVelocity)) {
							lifted = true
							// The flick: let the interceptor listen again. The flag is off before the pager
							// sees this very move, and the pager claims the gesture — which has by now
							// travelled far past its own slop — and the page follows the finger.
							pagerRecyclerView()?.requestDisallowInterceptTouchEvent(false)
						}
					}
				}
				return super.dispatchTouchEvent(ev)
			}
		}
		return super.dispatchTouchEvent(ev)
	}

	/**
	 * The page's word for the current gesture: it is the page's, for its whole length. Called from the
	 * bridge when a horizontally scrollable card — a file-edit diff — feels a finger land on it, because
	 * on such a card a reading drag and a page flick are the same motion and speed alone cannot tell
	 * them apart. The claim races the finger's first pixels and usually wins by a wide margin; a flick
	 * thrown fast enough to cover the slop bar before the claim lands still takes the page back, which
	 * is what a flick of that speed is for anyway.
	 */
	fun claimForPage() {
		pageClaimed = true
	}

	/**
	 * The page's word that the current gesture has reached the end of what the page can show: a drag ran
	 * to the end of a horizontally scrollable card and has nowhere left to go inside it. The claim stops
	 * being absolute — the gate hands the still-down gesture to the pager on its next horizontal move,
	 * however slow, so the new page follows the finger from the handover point at the finger's own speed
	 * instead of jumping to it. The pager claims a gesture it has already been dragging from the finger's
	 * current position, so the handover starts the page over and moves it with the hand.
	 */
	fun releaseForPage() {
		pageReleased = true
	}

	/**
	 * The pager is the gate's only child; its RecyclerView is its only child. If the shape is ever not as
	 * expected the gate simply flags nothing, and the pager falls back to its native behaviour — degraded,
	 * but not broken.
	 */
	private fun pagerRecyclerView(): ViewGroup? {
		val pager = getChildAt(0) as? ViewGroup ?: return null
		return if (pager.childCount == 1) pager.getChildAt(0) as? ViewGroup else null
	}

	/** Keeps the last [SAMPLES] moves, shifting the window along when it is full. */
	private fun recordSample(ev: MotionEvent) {
		if (sampleCount == SAMPLES) {
			for (index in 1 until SAMPLES) {
				sampleX[index - 1] = sampleX[index]
				sampleTimeMs[index - 1] = sampleTimeMs[index]
			}
			sampleCount = SAMPLES - 1
		}
		sampleX[sampleCount] = ev.x
		sampleTimeMs[sampleCount] = ev.eventTime
		sampleCount++
	}

	/** The finger's horizontal speed over the recent window, in px/s — zero until there are two samples. */
	private fun flickSpeed(): Float {
		if (sampleCount < 2) return 0f
		val newest = sampleCount - 1
		var oldest = newest
		while (oldest > 0 && sampleTimeMs[newest] - sampleTimeMs[oldest - 1] <= SPEED_WINDOW_MS) oldest--
		val spanMs = sampleTimeMs[newest] - sampleTimeMs[oldest]
		return speedPxPerSecond(sampleX[newest] - sampleX[oldest], spanMs)
	}

	companion object {

		private const val TAG = "ClinePagerGate"

		/**
		 * How many times the platform's touch slop a flick must travel sideways before the gate will
		 * consider it a page swipe. Raise it to make switching even less twitchy, lower it to let shorter
		 * flicks through.
		 */
		const val PAGE_SLOP_MULTIPLIER = 2.5f

		/**
		 * The flick's speed bar, in dp/s. A person reading content drags it below this; a person leaving a
		 * page flicks above it. Raise it if reading drags still get snatched into page switches, lower it
		 * if page swipes feel like they need a harder throw.
		 *
		 * 300 was the first guess and it failed on real hands: a natural drag across a wide diff sustains
		 * 400–700dp/s, and the 120ms window catches exactly that kind of sustained motion, so reading
		 * drags were lifted into page switches on the device. 800 sits above any sustained reading drag
		 * and below any deliberate throw — a page-switch flick crosses most of the screen in a fraction
		 * of a second and peaks well past this, while a finger reading content never holds a 120ms window
		 * anywhere near it.
		 */
		const val LIFT_VELOCITY_DP_PER_SECOND = 800f

		/** The speed window's length, in milliseconds: a flick is judged on its last moments, not its whole life. */
		private const val SPEED_WINDOW_MS = 120L

		/** How many recent moves the speed window sees. */
		private const val SAMPLES = 8

		/**
		 * Horizontal speed in px/s from [dxPx] of travel across [spanMs] milliseconds — the unit bridge
		 * between [MotionEvent.getEventTime] (uptime in **milliseconds**) and a px/s bar. The gate's first
		 * cut scaled the numerator for nanoseconds and divided by the millisecond span anyway, inflating
		 * every speed by 10^6: an 857px/s reading drag measured 857,153,792px/s, the flick bar became
		 * meaningless, and every horizontal drag past the slop was lifted into a page switch. [PagerGestureGateTest]
		 * pins the arithmetic so the units can never drift again.
		 */
		internal fun speedPxPerSecond(dxPx: Float, spanMs: Long): Float =
			if (spanMs <= 0L) 0f else abs(dxPx) * 1000f / spanMs

		/**
		 * Whether a gesture at this travel and this speed is a page swipe the gate takes back from the page
		 * under the finger: sideways past the slop bar, at least as much sideways as up or down, and fast
		 * enough to read as a flick rather than a drag.
		 *
		 * The bars are arguments rather than constants so the arithmetic can be pinned in a unit test
		 * without a [Context]; the gate passes its own [ViewConfiguration]-derived values in.
		 */
		fun shouldLift(dx: Float, dy: Float, speedPxPerSecond: Float, pageSlop: Float, liftVelocity: Float): Boolean {
			val ax = abs(dx)
			val ay = abs(dy)
			return ax >= pageSlop && ax >= ay && speedPxPerSecond >= liftVelocity
		}

		/**
		 * Whether a single move hands a released gesture to the pager: horizontal-dominant travel, in
		 * either direction — the pager follows the finger, so a finger travelling back drags the page back
		 * too. A vertical move never hands over, however far the card's edge is behind it: the chat behind
		 * the card keeps scrolling.
		 */
		fun shouldHandOff(moveDx: Float, moveDy: Float): Boolean = abs(moveDx) > abs(moveDy)
	}
}