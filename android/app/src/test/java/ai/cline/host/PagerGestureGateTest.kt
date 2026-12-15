package ai.cline.host

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The gate's verdict on a flick — the one piece of [PagerGestureGate] that is arithmetic rather than
 * plumbing, pinned without a device. The bars are the gate's own constants scaled the way this app's
 * screens scale them; what matters is the shape of the answer: a slow drag across the page's content
 * stays the page's, however far it travels, and only a fast sideways flick is taken back.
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
}