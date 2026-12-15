package ai.cline.host

import android.content.Context
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.FrameLayout
import kotlin.math.abs

/**
 * The pager's gesture gate: no page switch happens until the finger has declared that it means one.
 *
 * ViewPager2's drag interceptor claims a gesture on sideways travel alone — a page drag starts as soon as
 * the finger has moved past the platform's touch slop, roughly 8dp, with no check that the gesture is not
 * primarily vertical. The first page is a WebView that scrolls vertically, and a thumb scrolling it never
 * travels perfectly straight: the slight sideways drift of a scroll-up used to be enough to rip the
 * gesture out of the chat and fling it into a tab switch. The terminal and the shell's chip row already
 * lock their gestures in for the same reason ([TerminalView], [ShellView]); this settles the same fight
 * once, at the pager's edge, instead of per page.
 *
 * The gate wraps the pager and withholds a gesture's [MotionEvent.ACTION_MOVE]s until one of two things
 * fires — see [classify]:
 *
 *  - the gesture declares itself vertical ([Intent.SCROLL]): the withheld moves are released, the page
 *    scrolls them, and the pager's RecyclerView is flagged against intercepting for the rest of the
 *    gesture, so sideways wobble cannot hijack a scroll half-finished;
 *  - the gesture declares itself horizontal ([Intent.PAGE]): the pager sees its first move only once the
 *    travel is [PAGE_SLOP_MULTIPLIER]x the platform's slop — a deliberate swipe, not a drift — and the
 *    drag then starts from the finger's landing point, as if nothing had been withheld.
 *
 * [MotionEvent.ACTION_DOWN] and [MotionEvent.ACTION_UP] pass straight through, so taps reach the pages
 * unchanged — and because the small moves a tap makes are withheld, a jittery tap is no longer cancelled
 * by its own wobble.
 *
 * The trade: a gesture that starts vertical and then curves into a sideways swipe stays a scroll — the
 * pager waits for the next one. That is the lock-in the terminal already accepts, and the lesser evil
 * beside a pager that switches pages out from under a reading thumb.
 */
class PagerGestureGate(context: Context) : FrameLayout(context) {

	/** Where the platform would start a page drag; this gate waits [PAGE_SLOP_MULTIPLIER] times as long. */
	private val pageSlop = ViewConfiguration.get(context).scaledTouchSlop * PAGE_SLOP_MULTIPLIER

	/** Where vertical intent counts — the platform's own slop, so a scroll gains no lag over native feel. */
	private val scrollSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()

	private var downX = 0f
	private var downY = 0f

	/** True once the gesture has declared itself and its moves flow to the pager again. */
	private var released = false

	/** True while a scroll-declared gesture must not be claimed by the pager's interceptor. */
	private var scrollLocked = false

	/** The withheld moves, oldest first — bounded, because a finger can dwell just under both bars. */
	private val withheld = ArrayList<MotionEvent>(WITHHELD_CAP)

	override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
		when (ev.actionMasked) {
			MotionEvent.ACTION_DOWN -> {
				downX = ev.x
				downY = ev.y
				released = false
				releaseScrollLock()
				clearWithheld()
				// The down passes through: the pages track the gesture from where the finger landed, so a
				// tap is a tap, and a released gesture resumes onto targets the pages already know.
				return super.dispatchTouchEvent(ev)
			}

			MotionEvent.ACTION_MOVE -> {
				if (released) return super.dispatchTouchEvent(ev)
				val intent = classify(ev.x - downX, ev.y - downY, pageSlop, scrollSlop)
				if (intent == Intent.UNDECIDED) {
					withhold(ev)
					return true
				}
				released = true
				if (intent == Intent.SCROLL) lockScrollAgainstPager()
				// Release the whole travel at once, oldest move first: whatever takes the gesture — the
				// chat's WebView or the pager itself — sees the motion from where the finger landed, not
				// from where the gate finished deciding.
				for (move in withheld) super.dispatchTouchEvent(move)
				clearWithheld()
				return super.dispatchTouchEvent(ev)
			}

			MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
				released = false
				releaseScrollLock()
				clearWithheld()
				return super.dispatchTouchEvent(ev)
			}
		}
		return super.dispatchTouchEvent(ev)
	}

	/**
	 * Flag the pager's own interceptor off for the rest of this gesture.
	 *
	 * The flag has to land on the RecyclerView the pager runs on — the view that actually intercepts —
	 * which is *below* the gate, not above it: walking up like [ShellView] does would flag the gate's
	 * ancestors and miss the one view doing the hijacking. ViewPager2's single child is that RecyclerView;
	 * if the shape is ever not as expected the lock is skipped rather than guessed at.
	 */
	private fun lockScrollAgainstPager() {
		pagerRecyclerView()?.requestDisallowInterceptTouchEvent(true)
		scrollLocked = true
	}

	private fun releaseScrollLock() {
		if (!scrollLocked) return
		scrollLocked = false
		pagerRecyclerView()?.requestDisallowInterceptTouchEvent(false)
	}

	/** The pager is the gate's only child; its RecyclerView is its only child. */
	private fun pagerRecyclerView(): ViewGroup? {
		val pager = getChildAt(0) as? ViewGroup ?: return null
		return if (pager.childCount == 1) pager.getChildAt(0) as? ViewGroup else null
	}

	/** Keep a copy of a withheld move: the framework recycles the original the moment this returns. */
	private fun withhold(ev: MotionEvent) {
		if (withheld.size >= WITHHELD_CAP) withheld.removeAt(0).recycle()
		withheld.add(MotionEvent.obtain(ev))
	}

	private fun clearWithheld() {
		for (move in withheld) move.recycle()
		withheld.clear()
	}

	/** What a gesture's travel from its landing point says it is. */
	enum class Intent {
		/** Neither axis has declared yet — the move is withheld, not dropped. */
		UNDECIDED,

		/** Sideways past the deliberate-swipe bar: let the pager drag pages. */
		PAGE,

		/** Vertical past the platform's slop and dominant: let the page scroll, lock the pager out. */
		SCROLL,
	}

	companion object {

		/**
		 * How many times the platform's touch slop a gesture must travel sideways before the gate calls it
		 * a page swipe. The pager's own interceptor waits about one slop with no regard for the gesture's
		 * other axis; this is the deliberate-swipe bar instead. Raise it to make switching even less
		 * twitchy, lower it to let shorter flicks through.
		 */
		const val PAGE_SLOP_MULTIPLIER = 2.5f

		/** Cap on the withheld moves: a dwell under both bars cannot grow the buffer without bound. */
		private const val WITHHELD_CAP = 64

		/**
		 * Classify a gesture by its total travel from where the finger landed.
		 *
		 * The bars are arguments rather than constants so the arithmetic can be pinned in a unit test
		 * without a [Context]; the gate passes its own [ViewConfiguration]-derived values in.
		 */
		fun classify(dx: Float, dy: Float, pageSlop: Float, scrollSlop: Float): Intent {
			val ax = abs(dx)
			val ay = abs(dy)
			return when {
				// Sideways past the deliberate-swipe bar and at least as much as the finger moved
				// vertically: a page swipe, even on a slightly tilted path.
				ax >= pageSlop && ax >= ay -> Intent.PAGE
				// Vertical past the platform's slop and strictly dominant: a scroll. Strict dominance
				// keeps a gesture still leaning sideways from being locked into scrolling.
				ay >= scrollSlop && ay > ax -> Intent.SCROLL
				else -> Intent.UNDECIDED
			}
		}
	}
}