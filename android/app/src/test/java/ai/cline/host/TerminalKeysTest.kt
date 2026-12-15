package ai.cline.host

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The chip row's and the keyboard's translation into pty bytes — the contract between the phone's keys and the far
 * side's shell, pinned without a device. The numbers [TerminalKeys] maps are `KeyEvent`'s own constants; these tests
 * are what stops a rename from quietly turning every arrow key into a no-op.
 */
class TerminalKeysTest {

	@Test
	fun controlLettersBecomeTheirControlBytes() {
		assertArrayEquals(byteArrayOf(0x01), TerminalKeys.controlBytes('a'))
		assertArrayEquals(byteArrayOf(0x03), TerminalKeys.controlBytes('c'))
		assertArrayEquals(byteArrayOf(0x1A), TerminalKeys.controlBytes('z'))
		// Uppercase arrives the same way ctrl sees it.
		assertArrayEquals(byteArrayOf(0x03), TerminalKeys.controlBytes('C'))
	}

	@Test
	fun controlOfANonLetterPassesTheCharacterThrough() {
		assertEquals("[", String(TerminalKeys.controlBytes('[')))
	}

	@Test
	fun altPrefixesWithEscape() {
		assertArrayEquals(byteArrayOf(0x1B, 'b'.code.toByte()), TerminalKeys.altBytes("b"))
	}

	@Test
	fun arrowsCarryTheirCsiSequences() {
		assertArrayEquals("\u001B[A".toByteArray(), TerminalKeys.sequence("up", false))
		assertArrayEquals("\u001B[B".toByteArray(), TerminalKeys.sequence("down", false))
		assertArrayEquals("\u001B[C".toByteArray(), TerminalKeys.sequence("right", false))
		assertArrayEquals("\u001B[D".toByteArray(), TerminalKeys.sequence("left", false))
	}

	@Test
	fun ctrlTurnsTheArrowsIntoTheirApplicationVariants() {
		assertArrayEquals("\u001B[1;5A".toByteArray(), TerminalKeys.sequence("up", true))
		assertArrayEquals("\u001B[1;5C".toByteArray(), TerminalKeys.sequence("right", true))
	}

	@Test
	fun theRestOfTheControlChips() {
		assertArrayEquals(byteArrayOf(0x1B), TerminalKeys.sequence("esc", false))
		assertArrayEquals(byteArrayOf(0x09), TerminalKeys.sequence("tab", false))
		assertArrayEquals("\u001B[5~".toByteArray(), TerminalKeys.sequence("pgup", false))
		assertArrayEquals("\u001B[6~".toByteArray(), TerminalKeys.sequence("pgdn", false))
		assertArrayEquals("\u001B[H".toByteArray(), TerminalKeys.sequence("home", false))
		assertArrayEquals("\u001B[F".toByteArray(), TerminalKeys.sequence("end", false))
		assertArrayEquals("\u001B[3~".toByteArray(), TerminalKeys.sequence("del", false))
		// The clear chip is ctrl-L: the far side's own screen clear, not this view's scrollback.
		assertArrayEquals(byteArrayOf(0x0C), TerminalKeys.sequence("clear", false))
	}

	@Test
	fun symbolChipsAreNotControlKeys() {
		// The caller sends the chip's label instead — null is the signal to do that.
		assertNull(TerminalKeys.sequence("slash", false))
		assertNull(TerminalKeys.sequence("pipe", false))
		assertNull(TerminalKeys.sequence("ctrl", false))
	}

	@Test
	fun hardwareKeysMapToTheSameSequences() {
		// KeyEvent constants: DEL=67, ENTER=66, TAB=61, ESCAPE=111, FORWARD_DEL=112, MOVE_HOME=122, MOVE_END=123.
		assertArrayEquals(byteArrayOf(0x7F), TerminalKeys.keySequence(67, false))
		assertArrayEquals(byteArrayOf(0x0D), TerminalKeys.keySequence(66, false))
		assertArrayEquals(byteArrayOf(0x09), TerminalKeys.keySequence(61, false))
		assertArrayEquals(byteArrayOf(0x1B), TerminalKeys.keySequence(111, false))
		assertArrayEquals("\u001B[3~".toByteArray(), TerminalKeys.keySequence(112, false))
		assertArrayEquals("\u001B[H".toByteArray(), TerminalKeys.keySequence(122, false))
		assertArrayEquals("\u001B[F".toByteArray(), TerminalKeys.keySequence(123, false))
		// DPAD arrows: 19=up, 20=down, 21=left, 22=right.
		assertArrayEquals("\u001B[A".toByteArray(), TerminalKeys.keySequence(19, false))
		assertArrayEquals("\u001B[1;5D".toByteArray(), TerminalKeys.keySequence(21, true))
		// Page keys: 92 and 93.
		assertArrayEquals("\u001B[5~".toByteArray(), TerminalKeys.keySequence(92, false))
		assertArrayEquals("\u001B[6~".toByteArray(), TerminalKeys.keySequence(93, false))
	}

	@Test
	fun unmappedKeysFallThrough() {
		// Letters and friends belong to the field (and then to the TextWatcher), not to this mapping.
		assertNull(TerminalKeys.keySequence(29, false)) // KEYCODE_A
		assertNull(TerminalKeys.keySequence(9999, false))
	}
}