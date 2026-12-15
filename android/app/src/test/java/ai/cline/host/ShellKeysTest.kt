package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The special-key row's model: what the keys are, and how the arrangement a user drags into shape survives being
 * written down and read back.
 *
 * The ids are the whole persistence format, so they are pinned here — a rename that slipped through unnoticed would
 * silently reset every reordered row on every phone, which is exactly the kind of break a test is for.
 */
class ShellKeysTest {

	@Test
	fun theShippedRowIsTheOneAUserExpectsToFind() {
		assertEquals(
			listOf(
				"esc", "tab", "ctrl", "alt", "left", "right", "up", "down",
				"pgup", "pgdn", "home", "end", "del", "clear",
				"slash", "dash", "pipe", "gt", "amp", "semi", "squote", "dquote", "dollar", "tilde", "dot",
			),
			ShellKey.DEFAULTS.map { it.id },
		)
	}

	@Test
	fun anAbsentStoredOrderMeansTheShippedOne() {
		assertEquals(ShellKey.DEFAULTS, ShellKey.decodeOrder(null))
		assertEquals(ShellKey.DEFAULTS, ShellKey.decodeOrder(""))
	}

	@Test
	fun aReorderedRowSurvivesTheRoundTrip() {
		// What a drag looks like on disk: the same keys, someone else's order.
		val reordered = ShellKey.DEFAULTS.reversed()
		assertEquals(reordered, ShellKey.decodeOrder(ShellKey.encodeOrder(reordered)))
	}

	@Test
	fun aStoredIdThatNoLongerExistsDropsOutOfTheRow() {
		val decoded = ShellKey.decodeOrder("ctrl,ghost,esc")
		assertEquals(ShellKey.CTRL, decoded[0])
		assertEquals(ShellKey.ESC, decoded[1])
		// Everything else still shows up, in shipped order, rather than the row shrinking to what the store knew.
		assertEquals(ShellKey.DEFAULTS.size, decoded.size)
		assertEquals(ShellKey.DEFAULTS.toSet(), decoded.toSet())
	}

	@Test
	fun aKeyAddedSinceTheLastSaveAppendsItself() {
		// A store written before a key existed must not lose that key on the next launch.
		val older = ShellKey.DEFAULTS.filterNot { it.id == "clear" }
		val decoded = ShellKey.decodeOrder(ShellKey.encodeOrder(older))
		assertEquals(ShellKey.DEFAULTS.size, decoded.size)
		assertEquals(ShellKey.CLEAR, decoded.last())
	}

	@Test
	fun repeatsInTheStoredOrderCollapseToOne() {
		assertEquals(
			listOf(ShellKey.CTRL, ShellKey.ESC),
			ShellKey.decodeOrder("ctrl,ctrl,esc").take(2),
		)
	}
}