package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The gate's verdicts — the one piece of [PagerGestureGate] that is arithmetic rather than plumbing, pinned
 * without a device. The slop values stand in for the platform's own (~21px at the densities this app runs
 * at); what matters is the shape of the answers: a scroll with sideways drift stays a scroll, and a page
 * switch has to travel.
 */
class PagerGestureGateTest {

	private val pageSlop = 52f
	private val scrollSlop = 21f

	@Test
	fun aScrollWithSidewaysDriftStaysAScroll() {
		// The complaint the gate exists for: scrolling up while the thumb wanders a few pixels sideways.
		assertEquals(PagerGestureGate.Intent.SCROLL, PagerGestureGate.classify(6f, -80f, pageSlop, scrollSlop))
		assertEquals(PagerGestureGate.Intent.SCROLL, PagerGestureGate.classify(-9f, 45f, pageSlop, scrollSlop))
		assertEquals(PagerGestureGate.Intent.SCROLL, PagerGestureGate.classify(0f, -25f, pageSlop, scrollSlop))
	}

	@Test
	fun aDeliberateSidewaysSwipeIsAPageSwitch() {
		assertEquals(PagerGestureGate.Intent.PAGE, PagerGestureGate.classify(60f, 4f, pageSlop, scrollSlop))
		assertEquals(PagerGestureGate.Intent.PAGE, PagerGestureGate.classify(-75f, -12f, pageSlop, scrollSlop))
		// Exactly on the bar counts: the gate must not wait forever on a clean horizontal flick.
		assertEquals(PagerGestureGate.Intent.PAGE, PagerGestureGate.classify(52f, 0f, pageSlop, scrollSlop))
	}

	@Test
	fun travelUnderBothBarsIsWithheldNotGuessed() {
		assertEquals(PagerGestureGate.Intent.UNDECIDED, PagerGestureGate.classify(10f, 5f, pageSlop, scrollSlop))
		// A slow start to a sideways swipe: under the page bar, so not yet a swipe — and too flat to lock
		// into a scroll.
		assertEquals(PagerGestureGate.Intent.UNDECIDED, PagerGestureGate.classify(20f, 2f, pageSlop, scrollSlop))
		// A true diagonal under the page bar belongs to neither yet; the gesture develops into one.
		assertEquals(PagerGestureGate.Intent.UNDECIDED, PagerGestureGate.classify(30f, 30f, pageSlop, scrollSlop))
	}

	@Test
	fun verticalIntentMustClearThePlatformSlop() {
		// Under the slop: still undecided, whatever the direction.
		assertEquals(PagerGestureGate.Intent.UNDECIDED, PagerGestureGate.classify(2f, 15f, pageSlop, scrollSlop))
		// On the slop and dominant: a scroll.
		assertEquals(PagerGestureGate.Intent.SCROLL, PagerGestureGate.classify(2f, 21f, pageSlop, scrollSlop))
	}

	@Test
	fun aTiltedPastThePageBarIsAPageSwitch() {
		// Past the page bar and no longer dominated by vertical travel: the pager claims it, tilt or no
		// tilt — the same claim the platform would have made sooner.
		assertEquals(PagerGestureGate.Intent.PAGE, PagerGestureGate.classify(60f, 55f, pageSlop, scrollSlop))
	}
}