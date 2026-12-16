package ai.cline.host

import ai.cline.host.StickyModifier.State
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The sticky modifier's three states, pinned: first tap arms for the next key, a second tap in a row locks, a third
 * lets go — and a key spent under an armed modifier leaves it spent, while a key under a locked one leaves the
 * lock. These are the exact gestures the ctrl chip has to honour for ctrl+C to be a thumb-tap away.
 */
class StickyModifierTest {

	@Test
	fun `a tap walks off to armed to locked to off`() {
		assertEquals(State.ARMED, StickyModifier.nextTap(State.OFF))
		assertEquals(State.LOCKED, StickyModifier.nextTap(State.ARMED))
		assertEquals(State.OFF, StickyModifier.nextTap(State.LOCKED))
	}

	@Test
	fun `two taps in a row lock the modifier`() {
		val once = StickyModifier.nextTap(State.OFF)
		val twice = StickyModifier.nextTap(once)
		assertEquals(State.LOCKED, twice)
		assertTrue("a locked modifier combines keys", StickyModifier.combinesKey(twice))
	}

	@Test
	fun `a key spends an armed modifier but not a locked one`() {
		assertEquals(State.OFF, StickyModifier.afterKey(State.ARMED))
		assertEquals(State.LOCKED, StickyModifier.afterKey(State.LOCKED))
		assertEquals(State.OFF, StickyModifier.afterKey(State.OFF))
	}

	@Test
	fun `only a live state combines keys`() {
		assertFalse(StickyModifier.combinesKey(State.OFF))
		assertTrue(StickyModifier.combinesKey(State.ARMED))
		assertTrue(StickyModifier.combinesKey(State.LOCKED))
	}

	@Test
	fun `the whole user story — arm, combine, spend, lock, combine, unlock`() {
		var state = State.OFF

		// First tap: armed. Next key combines and spends it.
		state = StickyModifier.nextTap(state)
		assertTrue(StickyModifier.combinesKey(state))
		state = StickyModifier.afterKey(state)
		assertEquals(State.OFF, state)

		// Two taps in a row: locked. Keys combine, and the lock survives them.
		state = StickyModifier.nextTap(State.OFF)
		state = StickyModifier.nextTap(state)
		assertEquals(State.LOCKED, state)
		state = StickyModifier.afterKey(state)
		assertEquals(State.LOCKED, state)
		state = StickyModifier.afterKey(state)
		assertEquals(State.LOCKED, state)

		// One more tap: off.
		state = StickyModifier.nextTap(state)
		assertEquals(State.OFF, state)
	}
}
