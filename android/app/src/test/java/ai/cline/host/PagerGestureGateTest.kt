package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The gate's verdicts — the flick's and the edge handoff's — the two pieces of [PagerGestureGate] that
 * are arithmetic rather than plumbing, pinned without a device. The bars are the gate's own constants
 * scaled the way this app's screens scale them; what matters is the shape of the answer: a slow drag
 * across the page's content stays the page's, however far it travels, and only a fast sideways flick is
 * taken back — or a gesture the page itself gives back at the end of its scrollable card.
 */
class PagerGestureGateTest {

	private val pageSlop = 52f
	private val liftVelocity = 790f

	@Test
	fun aSlowDragAcrossThePageKeepsTheGesture() {
		// The complaint this gate exists for, sideways: reading a wide diff is a slow drag, however far
		// it travels, and it must scroll the diff rather than switch pages.
		assertFalse(PagerGestureGate.shouldLift(120f, 8f, 150f, pageSlop, liftVelocity))
		assertFalse(PagerGestureGate.shouldLift(-300f, 20f, 90f, pageSlop, liftVelocity))
	}

	@Test
	fun aFastSidewaysFlickIsTakenBack() {
		assertTrue(PagerGestureGate.shouldLift(60f, 5f, 1200f, pageSlop, liftVelocity))
		assertTrue(PagerGestureGate.shouldLift(-80f, -30f, 900f, pageSlop, liftVelocity))
		// On the bars exactly counts: a flick must not wait forever on the edge of a threshold.
		assertTrue(PagerGestureGate.shouldLift(52f, 0f, 790f, pageSlop, liftVelocity))
	}

	@Test
	fun aFastVerticalFlingIsNeverATakeBack() {
		// Scrolling the chat fast is vertical and fast; the horizontal bar alone must not claim it.
		assertFalse(PagerGestureGate.shouldLift(6f, 200f, 2000f, pageSlop, liftVelocity))
	}

	@Test
	fun travelUnderTheSlopIsNotAFlick() {
		assertFalse(PagerGestureGate.shouldLift(30f, 2f, 2000f, pageSlop, liftVelocity))
	}

	@Test
	fun aTiltedFlickPastTheBarsIsTakenBack() {
		// Fast and sideways-dominant, however tilted: the pager's claim.
		assertTrue(PagerGestureGate.shouldLift(70f, 55f, 1500f, pageSlop, liftVelocity))
	}

	@Test
	fun aReadingDragBelowTheRealBarIsNotAFlick() {
		// The field calibration, pinned against the gate's own constant: 300dp/s was the first guess and
		// real hands proved it too low — a natural reading drag sustains 400–700dp/s and the 120ms window
		// catches exactly that. With the real bar scaled to a 2.6x screen, a drag at half the bar and one
		// just under it must both stay the page's; only a true flick, at one and a half times the bar,
		// is taken back.
		val bar = PagerGestureGate.LIFT_VELOCITY_DP_PER_SECOND * 2.6f
		assertFalse(PagerGestureGate.shouldLift(120f, 8f, bar * 0.5f, pageSlop, bar))
		assertFalse(PagerGestureGate.shouldLift(-300f, 20f, bar * 0.9f, pageSlop, bar))
		assertTrue(PagerGestureGate.shouldLift(80f, 10f, bar * 1.5f, pageSlop, bar))
	}

	@Test
	fun anEdgeHandOffHandsOverOnAnyHorizontalMove() {
		// The card ran the gesture to the end of its scroll and gave it back; from there the handover
		// follows the finger in either direction, however slow the move — the pager drags the page with
		// the hand from the handover point instead of jumping to it.
		assertTrue(PagerGestureGate.shouldHandOff(10f, 2f))
		assertTrue(PagerGestureGate.shouldHandOff(-10f, 1f))
		assertTrue(PagerGestureGate.shouldHandOff(1f, 0f))
	}

	@Test
	fun aVerticalMoveAfterTheHandOffStaysThePages() {
		// The chat behind the card still scrolls: a vertical move never hands the gesture over, however
		// far the card's edge is behind it, and a perfectly diagonal move is not horizontal-dominant
		// either.
		assertFalse(PagerGestureGate.shouldHandOff(2f, 10f))
		assertFalse(PagerGestureGate.shouldHandOff(0f, 5f))
		assertFalse(PagerGestureGate.shouldHandOff(5f, 5f))
	}

	@Test
	fun speedReadsMillisecondsAsMilliseconds() {
		// The unit bridge between MotionEvent.getEventTime — uptime in milliseconds — and a px/s bar.
		// The gate's first cut scaled the numerator for nanoseconds and divided by the millisecond span
		// anyway, inflating every speed by 10^6: an 857px/s reading drag measured 857,153,792px/s, the
		// flick bar became meaningless, and every horizontal drag past the slop was lifted into a page
		// switch. These are the exact numbers the device reported before the fix.
		assertEquals(857f, PagerGestureGate.speedPxPerSecond(857f, 1000L), 0.5f)
		assertEquals(5000f, PagerGestureGate.speedPxPerSecond(650f, 130L), 1f)
		// Direction does not matter, only travel; a zero or negative span is not a speed.
		assertEquals(857f, PagerGestureGate.speedPxPerSecond(-857f, 1000L), 0.5f)
		assertEquals(0f, PagerGestureGate.speedPxPerSecond(650f, 0L), 0f)
		assertEquals(0f, PagerGestureGate.speedPxPerSecond(650f, -5L), 0f)
	}

	@Test
	fun aReadingDragStaysBelowTheFlickBar() {
		// The shape of the bug in the gate's own terms: a drag that sustains 600px/s across a wide diff
		// is a reading drag, and with correct units it stays below any bar set at 800dp/s. With the old
		// units the same motion read as 600,000,000px/s and cleared every bar ever set.
		val readingSpeed = PagerGestureGate.speedPxPerSecond(600f, 1000L)
		assertTrue(readingSpeed < 800f)
		assertFalse(PagerGestureGate.shouldLift(600f, 10f, readingSpeed, pageSlop, liftVelocity))
		// A deliberate throw is a different order of magnitude and still lifts.
		val flickSpeed = PagerGestureGate.speedPxPerSecond(900f, 120L)
		assertTrue(flickSpeed > 800f)
		assertTrue(PagerGestureGate.shouldLift(900f, 10f, flickSpeed, pageSlop, liftVelocity))
	}
}