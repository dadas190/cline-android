package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The shell's line-editing rules, pinned.
 *
 * These are the bindings a shell hand expects — readline's, in effect — applied to the input line rather than a pty,
 * because the transports behind this page are one-shot and nothing streams. The cases that matter are the ones where
 * a cursor meets punctuation: `/usr/bin` is three words, not one, and a kill that lands on a boundary has to leave
 * the caret inside the text it returns.
 */
class ShellReadlineTest {

	private fun edit(text: String, cursor: Int = text.length) =
		ShellReadline.Edit(text, cursor).clamped()

	@Test
	fun ctrlAGoesToTheStartAndCtrlEToTheEnd() {
		val line = edit("git status", 6)
		assertEquals(0, ShellReadline.apply(line, ShellReadline.Action.LINE_START).cursor)
		assertEquals(10, ShellReadline.apply(line, ShellReadline.Action.LINE_END).cursor)
	}

	@Test
	fun ctrlUKillsBackwardToTheStartAndCtrlKKillsForward() {
		// "hello world" with the caret after "hello" (index 5, on the space): ctrl-U eats back to the start, and
		// the space belongs to the part that stays — the result is " world", caret at 0. That is what readline does.
		val line = edit("hello world", 5)
		val killedBack = ShellReadline.apply(line, ShellReadline.Action.KILL_BACKWARD)
		assertEquals(" world", killedBack.text)
		assertEquals(0, killedBack.cursor)
		val killedForward = ShellReadline.apply(line, ShellReadline.Action.KILL_FORWARD)
		assertEquals("hello", killedForward.text)
		assertEquals(5, killedForward.cursor)
	}

	@Test
	fun ctrlWDiscardsTheWordBehindTheCursor() {
		val line = edit("git status", 10)
		val edited = ShellReadline.apply(line, ShellReadline.Action.DELETE_WORD_BACK)
		assertEquals("git ", edited.text)
		assertEquals(4, edited.cursor)
	}

	@Test
	fun altDIsposesTheWordAheadOfTheCursor() {
		// Caret on the "s" of "status": the word ahead goes, but the space before the caret is not part of it —
		// "git " stays behind, exactly as readline's kill-word leaves it.
		val line = edit("git status", 4)
		val edited = ShellReadline.apply(line, ShellReadline.Action.DELETE_WORD_FORWARD)
		assertEquals("git ", edited.text)
		assertEquals(4, edited.cursor)
	}

	@Test
	fun wordBoundariesTreatPunctuationAsSeparators() {
		// A path is three words to a shell hand, and the caret has to land on the same edges either way.
		// "cd /usr/bin": c0 d1 ␠2 /3 u4 s5 r6 /7 b8 i9 n10
		assertEquals(8, ShellReadline.wordBackward("cd /usr/bin", 11))
		assertEquals(11, ShellReadline.wordForward("cd /usr/bin", 8))
		assertEquals(4, ShellReadline.wordBackward("cd /usr/bin", 8))
		assertEquals(0, ShellReadline.wordBackward("&& rm -rf", 3))
	}

	@Test
	fun wordMovementSkipsRunsOfSeparators() {
		// "git    status", caret inside the space run: forward jumps over the whole run and lands at the *end* of
		// the word it found — the way alt-F behaves in a shell, not at its start.
		val line = edit("git    status", 3)
		assertEquals(13, ShellReadline.apply(line, ShellReadline.Action.MOVE_WORD_FORWARD).cursor)
		// And back from inside "status": over the run, then over "git" itself, to the start of the line.
		assertEquals(0, ShellReadline.apply(edit("git    status", 7), ShellReadline.Action.MOVE_WORD_BACK).cursor)
	}

	@Test
	fun editsOnAnEmptyLineStayEmpty() {
		val empty = edit("")
		for (action in ShellReadline.Action.entries) {
			val edited = ShellReadline.apply(empty, action)
			assertEquals("", edited.text)
			assertEquals(0, edited.cursor)
		}
	}

	@Test
	fun killsAtTheEdgesChangeNothing() {
		val atStart = edit("hello", 0)
		assertEquals(atStart, ShellReadline.apply(atStart, ShellReadline.Action.KILL_BACKWARD))
		assertEquals(atStart, ShellReadline.apply(atStart, ShellReadline.Action.DELETE_WORD_BACK))
		val atEnd = edit("hello", 5)
		assertEquals(atEnd, ShellReadline.apply(atEnd, ShellReadline.Action.KILL_FORWARD))
		assertEquals(atEnd, ShellReadline.apply(atEnd, ShellReadline.Action.DELETE_WORD_FORWARD))
	}

	@Test
	fun anOutOfRangeCursorIsClampedBeforeAnythingReadsIt() {
		assertEquals(3, edit("abc", 99).cursor)
		assertEquals(0, edit("abc", -1).cursor)
	}

	@Test
	fun theModifierMapKnowsItsOwnCombos() {
		assertEquals(ShellReadline.Action.LINE_START, ShellReadline.controlActionFor('a'))
		assertEquals(ShellReadline.Action.KILL_BACKWARD, ShellReadline.controlActionFor('U'))
		assertEquals(ShellReadline.Action.MOVE_WORD_FORWARD, ShellReadline.controlActionFor('f'))
		assertEquals(ShellReadline.Action.DELETE_WORD_FORWARD, ShellReadline.altActionFor('d'))
		assertEquals(ShellReadline.Action.MOVE_WORD_BACK, ShellReadline.altActionFor('b'))
		// Ctrl-L and Ctrl-C belong to the screen (clear, cancel), not the line — the view handles those itself.
		assertNull(ShellReadline.controlActionFor('l'))
		assertNull(ShellReadline.controlActionFor('c'))
		// And neither map claims combos it does not define.
		assertNull(ShellReadline.controlActionFor('x'))
		assertNull(ShellReadline.altActionFor('x'))
		assertNull(ShellReadline.altActionFor('a'))
	}
}