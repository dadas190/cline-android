package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The terminal's parser and grid, pinned the way [ChangesCommandsTest] pins the changes page's wire protocol.
 *
 * Everything here feeds the emulator the bytes a real program sends — escape sequences spelled out, UTF-8 split
 * across feeds where that is the interesting case — and asserts on the grid, the caret, and the pen afterwards. The
 * cases that matter are the ones where terminals historically disagree: the deferred wrap at the last column, the
 * alternate screen's promise, scroll regions, and a character that arrives in two pieces.
 */
class TerminalEmulatorTest {

	private fun term(cols: Int = 20, rows: Int = 5) = TerminalEmulator(cols, rows)

	private fun feed(term: TerminalEmulator, text: String) =
		term.feedBytes(text.toByteArray(Charsets.UTF_8))

	private fun cellAt(term: TerminalEmulator, row: Int, col: Int): Int = term.lineAt(row).chars[col]

	private fun rowText(term: TerminalEmulator, row: Int): String = lineText(term.lineAt(row))

	private fun scrollbackText(term: TerminalEmulator, index: Int): String =
		lineText(term.scrollbackLineAt(index))

	private fun lineText(line: TerminalEmulator.Line): String {
		val sb = StringBuilder()
		for (cp in line.chars) {
			if (cp == 0) sb.append(' ') else sb.append(Character.toChars(cp))
		}
		return sb.toString().trimEnd()
	}

	/* ------------------------------------------------------------- the basics */

	@Test
	fun plainTextLandsInTheGridAndAdvancesTheCaret() {
		val t = term()
		feed(t, "hello")
		assertEquals("hello", rowText(t, 0))
		assertEquals(0, t.cursorRow)
		assertEquals(5, t.cursorCol)
	}

	@Test
	fun carriageReturnResetsTheColumn() {
		val t = term()
		feed(t, "abc\rX")
		assertEquals("Xbc", rowText(t, 0))
		assertEquals(1, t.cursorCol)
	}

	@Test
	fun newlineAdvancesTheRow() {
		val t = term()
		feed(t, "ab\r\ncd")
		assertEquals("ab", rowText(t, 0))
		assertEquals("cd", rowText(t, 1))
		assertEquals(1, t.cursorRow)
		assertEquals(2, t.cursorCol)
	}

	@Test
	fun tabAdvancesToTheNextEightColumnStop() {
		val t = term()
		feed(t, "\ty")
		assertEquals('y'.code, cellAt(t, 0, 8))
		val t2 = term()
		feed(t2, "\t\ty")
		assertEquals('y'.code, cellAt(t2, 0, 16))
	}

	@Test
	fun backspaceStopsAtColumnZero() {
		val t = term()
		feed(t, "ab\b\b\bX")
		assertEquals("Xb", rowText(t, 0))
	}

	/* -------------------------------------------------------------- the caret */

	@Test
	fun cursorAddressingPositionsTheCaret() {
		val t = term()
		feed(t, "\u001B[3;5H")
		assertEquals(2, t.cursorRow)
		assertEquals(4, t.cursorCol)
	}

	@Test
	fun cupWithNoParametersHomes() {
		val t = term()
		feed(t, "abc\u001B[H")
		assertEquals(0, t.cursorRow)
		assertEquals(0, t.cursorCol)
		feed(t, "\u001B[f")
		assertEquals(0, t.cursorRow)
		assertEquals(0, t.cursorCol)
	}

	@Test
	fun movementClampsAtEveryEdge() {
		val t = term()
		feed(t, "\u001B[99A")
		assertEquals(0, t.cursorRow)
		feed(t, "\u001B[99B")
		assertEquals(t.rows - 1, t.cursorRow)
		feed(t, "\u001B[99C")
		assertEquals(t.cols - 1, t.cursorCol)
		feed(t, "\u001B[99D")
		assertEquals(0, t.cursorCol)
	}

	@Test
	fun chaAndVpaMoveOneAxis() {
		val t = term()
		feed(t, "\u001B[5G\u001B[2d")
		assertEquals(1, t.cursorRow)
		assertEquals(4, t.cursorCol)
	}

	@Test
	fun singleParameterMovementsDefaultToOne() {
		val t = term()
		feed(t, "x\r\n\u001B[A\u001B[D")
		// Up from (1,0) stays on row 0; left from column 0 stays at 0 — both clamped, neither crashed.
		assertEquals(0, t.cursorRow)
		assertEquals(0, t.cursorCol)
	}

	/* --------------------------------------------------------------- erase */

	@Test
	fun eraseToEndOfLineLeavesTheHead() {
		val t = term()
		feed(t, "abcdef\u001B[3D\u001B[0K")
		assertEquals("abc", rowText(t, 0))
	}

	@Test
	fun eraseBehindTheCursorLeavesTheTail() {
		val t = term()
		feed(t, "abcdef\u001B[3D\u001B[1K")
		assertEquals("   def", rowText(t, 0))
		assertEquals(0, t.lineAt(0).chars[0])
		assertEquals('d'.code, t.lineAt(0).chars[3])
	}

	@Test
	fun eraseDisplayClearsTheScreenButNotTheCaret() {
		val t = term()
		feed(t, "abc\r\n\u001B[2J")
		assertEquals("", rowText(t, 0))
		assertEquals("", rowText(t, 1))
		assertEquals(1, t.cursorRow) // ED does not move the caret — xterm's rule, and redraws depend on it
	}

	@Test
	fun eraseDisplayModeThreeAlsoClearsScrollback() {
		val t = term(rows = 3)
		feed(t, "a\r\nb\r\nc\r\nd\r\n")
		assertEquals(2, t.scrollbackCount)
		feed(t, "\u001B[3J")
		assertEquals(0, t.scrollbackCount)
	}

	@Test
	fun eraseCharactersBlanksInPlace() {
		val t = term()
		feed(t, "abcdef\u001B[1;1H\u001B[2X")
		assertEquals('c'.code, cellAt(t, 0, 2))
		assertEquals(0, cellAt(t, 0, 0))
		assertEquals(0, cellAt(t, 0, 1))
	}

	/* -------------------------------------------------------------- scroll */

	@Test
	fun newlineAtTheBottomScrollsAndFillsScrollback() {
		val t = term(rows = 5)
		feed(t, "r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5\r\n")
		assertEquals("r2", rowText(t, 0))
		assertEquals("r3", rowText(t, 1))
		assertEquals("r4", rowText(t, 2))
		assertEquals("r5", rowText(t, 3))
		assertEquals("", rowText(t, 4))
		assertEquals(2, t.scrollbackCount)
		assertEquals("r0", scrollbackText(t, 0))
		assertEquals("r1", scrollbackText(t, 1))
	}

	@Test
	fun scrollRegionLimitsScrollingToItsRows() {
		val t = term(rows = 5)
		feed(t, "\u001B[2;4r") // region rows 2..4 (1-based) — the caret homes, per DECSTBM
		assertEquals(0, t.cursorRow)
		feed(t, "a\r\nb\r\nc\r\nd\r\n")
		// Row 0 and the row below the region never moved; the region itself shifted and blanked.
		assertEquals("a", rowText(t, 0))
		assertEquals("c", rowText(t, 1))
		assertEquals("d", rowText(t, 2))
		assertEquals("", rowText(t, 3))
		assertEquals("", rowText(t, 4))
		assertEquals(0, t.scrollbackCount) // region scrolls are not history
	}

	@Test
	fun scrollUpDownSequencesShiftTheRegion() {
		val t = term(rows = 3)
		feed(t, "a\r\nb\r\nc")
		feed(t, "\u001B[1;1H\u001B[1S")
		assertEquals("b", rowText(t, 0))
		assertEquals(1, t.scrollbackCount) // a full-screen scroll-up is history
		feed(t, "\u001B[1T")
		assertEquals("", rowText(t, 0))
		assertEquals("b", rowText(t, 1))
	}

	@Test
	fun insertAndDeleteLinesMoveWithinTheRegion() {
		val t = term(rows = 4)
		feed(t, "\u001B[1;1HA\u001B[2;1HB\u001B[3;1HC\u001B[4;1HD")
		feed(t, "\u001B[2;1H\u001B[1L") // insert one blank line at row 2
		assertEquals("A", rowText(t, 0))
		assertEquals("", rowText(t, 1))
		assertEquals("B", rowText(t, 2))
		assertEquals("C", rowText(t, 3))
		feed(t, "\u001B[1M") // delete it again
		assertEquals("A", rowText(t, 0))
		assertEquals("B", rowText(t, 1))
		assertEquals("C", rowText(t, 2))
		assertEquals("", rowText(t, 3))
	}

	@Test
	fun insertAndDeleteCharsShiftTheRow() {
		val t = term(cols = 10)
		feed(t, "abcdef\u001B[1;4H\u001B[2@") // insert two blanks at the caret (column 4, 1-based)
		assertEquals('c'.code, cellAt(t, 0, 2)) // everything before the caret stays put
		assertEquals(0, cellAt(t, 0, 3))
		assertEquals(0, cellAt(t, 0, 4))
		assertEquals('d'.code, cellAt(t, 0, 5)) // everything from the caret on shifts right
		feed(t, "\u001B[1P") // delete one at the caret — ICH left it where it was
		assertEquals(0, cellAt(t, 0, 3))
		assertEquals('d'.code, cellAt(t, 0, 4))
	}

	/* ------------------------------------------------------------ regions */

	@Test
	fun decstbmHomesTheCaretAndIgnoresAnInvalidRegion() {
		val t = term(rows = 3)
		feed(t, "\u001B[3;1r") // top > bottom: ignored
		feed(t, "a\r\nb\r\nc\r\nd\r\n")
		// With the region still full screen, the newline at the bottom scrolled the screen — history proves it.
		assertEquals(2, t.scrollbackCount)
		assertEquals("a", scrollbackText(t, 0))
	}

	@Test
	fun csiRResetsTheRegionToTheFullScreen() {
		val t = term(rows = 3)
		feed(t, "\u001B[2;3r")
		feed(t, "\u001B[r") // no parameters: full screen, caret home
		assertEquals(0, t.cursorRow)
		feed(t, "a\r\nb\r\nc\r\nd\r\n")
		assertEquals(2, t.scrollbackCount)
	}

	/* ------------------------------------------------------------------ sgr */

	@Test
	fun sgrColorsTheNextCellsAndResets() {
		val t = term()
		feed(t, "\u001B[31mX\u001B[0mY")
		assertEquals(0xFFCD0000.toInt(), t.lineAt(0).fg[0])
		assertEquals(TerminalEmulator.DEFAULT_FG, t.lineAt(0).fg[1])
		feed(t, "\u001B[32mZ\u001B[39mW")
		assertEquals(0xFF00CD00.toInt(), t.lineAt(0).fg[2])
		assertEquals(TerminalEmulator.DEFAULT_FG, t.lineAt(0).fg[3])
	}

	@Test
	fun sgrBrightColorsUseTheSecondPaletteHalf() {
		val t = term()
		feed(t, "\u001B[91mX\u001B[100mY")
		assertEquals(0xFFFF0000.toInt(), t.lineAt(0).fg[0])
		assertEquals(0xFF7F7F7F.toInt(), t.lineAt(0).bg[1])
	}

	@Test
	fun sgrExtendedColorsCover256AndTruecolor() {
		val t = term()
		feed(t, "\u001B[48;5;46mX")
		assertEquals(0xFF00FF00.toInt(), t.lineAt(0).bg[0]) // cube green
		feed(t, "\u001B[38;2;1;2;3mY")
		assertEquals(0xFF010203.toInt(), t.lineAt(0).fg[1])
		feed(t, "\u001B[49mZ")
		assertEquals(TerminalEmulator.NO_BG, t.lineAt(0).bg[2])
	}

	@Test
	fun sgrAcceptsColonsAsSeparators() {
		val t = term()
		feed(t, "\u001B[38:5:9mX")
		assertEquals(0xFFFF0000.toInt(), t.lineAt(0).fg[0])
	}

	@Test
	fun sgrFlagsStackAndUnstack() {
		val t = term()
		feed(t, "\u001B[1;4;7mX")
		assertEquals(
			TerminalEmulator.FLAG_BOLD or TerminalEmulator.FLAG_UNDERLINE or TerminalEmulator.FLAG_REVERSE,
			t.lineAt(0).flags[0].toInt(),
		)
		feed(t, "\u001B[0m\u001B[1mY\u001B[22mZ")
		assertEquals(TerminalEmulator.FLAG_BOLD, t.lineAt(0).flags[1].toInt())
		assertEquals(0, t.lineAt(0).flags[2].toInt())
	}

	@Test
	fun sgrWithNoParametersResetsThePen() {
		val t = term()
		feed(t, "\u001B[31m\u001B[mX")
		assertEquals(TerminalEmulator.DEFAULT_FG, t.lineAt(0).fg[0])
	}

	/* ---------------------------------------------------------------- modes */

	@Test
	fun alternateScreenSwapsAndTheCaretComesBack() {
		val t = term(cols = 10)
		feed(t, "primary")
		assertEquals(7, t.cursorCol)
		feed(t, "\u001B[?1049h")
		feed(t, "alt")
		assertEquals("alt", rowText(t, 0))
		feed(t, "\u001B[?1049l")
		assertEquals("primary", rowText(t, 0)) // the promise: the shell's screen survived the detour
		assertEquals(0, t.cursorRow)
		assertEquals(7, t.cursorCol)
	}

	@Test
	fun alternateScreenScrollsDoNotReachScrollback() {
		val t = term(rows = 3)
		feed(t, "\u001B[?1049h")
		feed(t, "a\r\nb\r\nc\r\nd")
		assertEquals("b", rowText(t, 0)) // the alt screen scrolled itself
		assertEquals(0, t.scrollbackCount) // …and none of it became history
	}

	@Test
	fun cursorVisibilityIsTheFarsSideToSay() {
		val t = term()
		assertTrue(t.cursorVisible)
		feed(t, "\u001B[?25l")
		assertFalse(t.cursorVisible)
		feed(t, "\u001B[?25h")
		assertTrue(t.cursorVisible)
	}

	@Test
	fun mouseModesAreSwallowedWithoutSideEffects() {
		val t = term()
		feed(t, "\u001B[?1000h\u001B[?1006h\u001B[?2004h")
		assertTrue(t.cursorVisible)
		feed(t, "X")
		assertEquals("X", rowText(t, 0))
	}

	/* ------------------------------------------------------- save and restore */

	@Test
	fun escSevenAndEightCarryTheCaretAndThePen() {
		val t = term()
		feed(t, "\u001B[1;1H\u001B[31mX\u001B7")
		feed(t, "\u001B[3;3H\u001B[0mY\u001B8")
		assertEquals(0, t.cursorRow)
		assertEquals(1, t.cursorCol)
		feed(t, "Z")
		assertEquals(0xFFCD0000.toInt(), t.lineAt(0).fg[1]) // the pen came back with the caret
	}

	@Test
	fun csiSSavesAndCRestoresTheSameState() {
		val t = term()
		feed(t, "\u001B[2;2H\u001B[s")
		feed(t, "\u001B[4;4H\u001B[u")
		assertEquals(1, t.cursorRow)
		assertEquals(1, t.cursorCol)
	}

	/* ------------------------------------------------------------------ dsr */

	@Test
	fun deviceStatusQuestionsGetAnswers() {
		val t = term()
		val replies = mutableListOf<String>()
		t.onDeviceReply = { replies.add(it) }
		feed(t, "\u001B[3;5H\u001B[6n\u001B[5n")
		assertEquals("\u001B[3;5R", replies[0])
		assertEquals("\u001B[0n", replies[1])
	}

	/* --------------------------------------------------------------- resets */

	@Test
	fun risClearsTheScreenTheHistoryAndTheCaret() {
		val t = term(rows = 2)
		feed(t, "a\r\nb\r\nc") // one line scrolled off
		assertEquals(1, t.scrollbackCount)
		feed(t, "\u001Bc")
		assertEquals("", rowText(t, 0))
		assertEquals("", rowText(t, 1))
		assertEquals(0, t.scrollbackCount)
		assertEquals(0, t.cursorRow)
		assertEquals(0, t.cursorCol)
		assertTrue(t.cursorVisible)
	}

	@Test
	fun decalnFillsTheScreenWithE() {
		val t = term()
		feed(t, "\u001B#8")
		for (col in 0 until t.cols) assertEquals('E'.code, cellAt(t, 0, col))
	}

	/* ------------------------------------------------------ strings and junk */

	@Test
	fun oscTitlesAreConsumedSilently() {
		val t = term()
		feed(t, "\u001B]0;my title\u0007X")
		assertEquals("X", rowText(t, 0))
		feed(t, "\u001B]2;more\u001B\\Y")
		assertEquals("XY", rowText(t, 0))
	}

	@Test
	fun dcsPayloadsAreConsumedSilently() {
		val t = term()
		feed(t, "\u001BP1;2qsome payload\u001B\\Z")
		assertEquals("Z", rowText(t, 0))
	}

	@Test
	fun unknownSequencesAreDroppedNotPrinted() {
		val t = term()
		feed(t, "\u001B[5 qX") // cursor-style: known shape, nothing to do
		feed(t, "\u001B[999Z\u001B[?12345hY") // unknown finals and modes: gone
		assertEquals("XY", rowText(t, 0))
	}

	/* ------------------------------------------------- utf-8 and wide cells */

	@Test
	fun aUtf8CharacterSplitAcrossFeedsStillDecodes() {
		val t = term()
		val eAccute = "é".toByteArray(Charsets.UTF_8) // C3 A9
		t.feedBytes(byteArrayOf(eAccute[0]))
		t.feedBytes(byteArrayOf(eAccute[1]))
		assertEquals('é'.code, cellAt(t, 0, 0))
		val party = "🎉".toByteArray(Charsets.UTF_8) // four bytes, split in half
		t.feedBytes(party.copyOfRange(0, 2))
		t.feedBytes(party.copyOfRange(2, 4))
		val expected = Character.codePointAt("🎉", 0)
		assertEquals(expected, cellAt(t, 0, 1))
	}

	@Test
	fun wideCharactersOccupTwoCells() {
		val t = term(cols = 10)
		feed(t, "日本")
		assertEquals(0x65E5, cellAt(t, 0, 0))
		assertEquals(0, cellAt(t, 0, 1)) // the continuation cell: never a character
		assertEquals(0x672C, cellAt(t, 0, 2))
		assertEquals(0, cellAt(t, 0, 3))
		assertEquals(4, t.cursorCol)
	}

	@Test
	fun wideCharactersThatDoNotFitWrap() {
		val t = term(cols = 3)
		feed(t, "ab日")
		assertEquals('日'.code, cellAt(t, 1, 0))
		assertEquals(0, cellAt(t, 1, 1))
		assertEquals(1, t.cursorRow)
	}

	@Test
	fun fillingTheLastColumnDefersTheWrap() {
		val t = term(cols = 4)
		feed(t, "abcd")
		assertEquals(4, t.cursorCol) // one past the end: the pending-wrap position
		feed(t, "e")
		assertEquals("e", rowText(t, 1)) // the next character is the one that wraps
	}

	@Test
	fun carriageReturnAfterAFullLineDoesNotScroll() {
		val t = term(cols = 4)
		feed(t, "abcd\r")
		assertEquals(0, t.cursorRow)
		assertEquals(0, t.cursorCol)
		assertEquals("", rowText(t, 1)) // and nothing scrolled: that was the whole point of the deferral
	}

	/* --------------------------------------------------------------- resize */

	@Test
	fun resizeShrinkingParksTheFallingLineAsHistoryAndResetsTheRegion() {
		val t = term(cols = 10, rows = 4)
		feed(t, "top\r\nkeep\r\nme\r\nlast")
		t.resize(8, 3)
		assertEquals(8, t.cols)
		assertEquals(3, t.rows)
		// Bottom-anchored: the oldest row fell off the top, the bottom row — where prompts live — survived.
		assertEquals("keep", rowText(t, 0))
		assertEquals("me", rowText(t, 1))
		assertEquals("last", rowText(t, 2))
		assertEquals(2, t.cursorRow) // the caret came down with its line
		// …and the row that fell off became history instead of vanishing: a keyboard opening must not eat
		// content that was on screen a moment ago.
		assertEquals(1, t.scrollbackCount)
		assertEquals("top", scrollbackText(t, 0))
		// The region is full screen again: a newline at the bottom scrolls the screen, history and all.
		feed(t, "\u001B[3;1H\n")
		assertEquals(2, t.scrollbackCount)
	}

	@Test
	fun shrinkingForTheKeyboardKeepsThePromptLineVisible() {
		val t = term(cols = 20, rows = 4)
		feed(t, "one\r\ntwo\r\nthree\r\nroot@host:~# ")
		t.resize(20, 3) // the keyboard opens
		assertEquals("two", rowText(t, 0))
		assertEquals("root@host:~#", rowText(t, 2)) // the prompt survived — this is what gets typed into
		assertEquals(2, t.cursorRow)
		assertEquals(13, t.cursorCol)
		assertEquals(1, t.scrollbackCount)
		assertEquals("one", scrollbackText(t, 0)) // the pushed-off row is reachable by scrolling up
	}

	@Test
	fun resizeGrowingPadsOnTheBottomAndLeavesTheCaretWhereTheFarSideLeavesIt() {
		val t = term(cols = 10, rows = 4)
		feed(t, "a\r\nb\r\nc\r\nd")
		t.resize(10, 3) // keyboard opens: "a" falls off the top into history, "d" stays at the bottom
		assertEquals("b", rowText(t, 0))
		assertEquals("d", rowText(t, 2))
		assertEquals(2, t.cursorRow)
		assertEquals(1, t.scrollbackCount)
		t.resize(10, 4) // keyboard closes: the content keeps its rows and the blank row is added at the bottom
		assertEquals("b", rowText(t, 0))
		assertEquals("c", rowText(t, 1))
		assertEquals("d", rowText(t, 2))
		assertEquals("", rowText(t, 3))
		// The caret does not move on a grow: the far side's cursor does not move when its window grows either,
		// and the redraw after the window-change has to land on the row the prompt is actually on. Shifting the
		// content or the caret down instead would put this grid's rows out of step with the far side's cursor
		// addressing — the scrambled, duplicated blocks a keyboard toggle used to leave behind.
		assertEquals(2, t.cursorRow)
		// Growing adds blanks, never history — the one captured line is still the one captured line.
		assertEquals(1, t.scrollbackCount)
	}

	@Test
	fun keyboardToggleShrinkGrowShrinkDropsThePaddingNotTheScreen() {
		val t = term(cols = 10, rows = 4)
		feed(t, "a\r\nb\r\nc\r\nd")
		t.resize(10, 3) // keyboard opens: "a" falls off the top into history, "d" sits at row 2
		t.resize(10, 4) // keyboard closes: "d" keeps row 2, the blank row is added at the bottom
		assertEquals("d", rowText(t, 2))
		assertEquals("", rowText(t, 3))
		assertEquals(2, t.cursorRow)
		t.resize(10, 3) // keyboard opens again with nothing typed in between: the caret (row 2) fits the
		// three-row screen, so the far side will not clamp its redraw — the content keeps its rows and it is
		// the blank padding that gives, not the screen. Bottom-anchoring here would shift the content away
		// from the row the far side redraws on and capture nothing but blanks into history.
		assertEquals("b", rowText(t, 0))
		assertEquals("c", rowText(t, 1))
		assertEquals("d", rowText(t, 2))
		assertEquals(2, t.cursorRow)
		assertEquals(1, t.scrollbackCount) // only the first fall is history; the padding was never captured
	}

	@Test
	fun resizeShrinkingKeepsEveryFallingLineReachable() {
		val t = term(cols = 10, rows = 4)
		// Two lines leave the grid the ordinary way first: history, oldest first.
		feed(t, "a\r\nb\r\nc\r\nd\r\ne\r\nf")
		assertEquals(2, t.scrollbackCount) // a, b
		assertEquals("c", rowText(t, 0))
		// Now the window shrinks by two rows. The rows falling off the top join the history behind the ones
		// already there, oldest first — the whole session stays walkable with one scrollback.
		t.resize(10, 2)
		assertEquals(4, t.scrollbackCount)
		assertEquals("a", scrollbackText(t, 0))
		assertEquals("b", scrollbackText(t, 1))
		assertEquals("c", scrollbackText(t, 2))
		assertEquals("d", scrollbackText(t, 3))
		// The grid keeps its bottom anchor: the newest lines are still there.
		assertEquals("e", rowText(t, 0))
		assertEquals("f", rowText(t, 1))
	}

	@Test
	fun alternateScreenResizeDoesNotMakeHistory() {
		val t = term(cols = 10, rows = 3)
		feed(t, "\u001B[?1049h") // vim, top, less: the alternate screen owns the screen
		feed(t, "x\r\ny\r\nz")
		t.resize(10, 2)
		// The alternate screen's promise holds through a resize too: its churn is not history.
		assertEquals(0, t.scrollbackCount)
	}
	/* ------------------------------------------------------------- the drawn window */

	/** The lines the view draws for [offset]: the concatenated [scrollback, grid] buffer's window at its top. */
	private fun visibleWindow(term: TerminalEmulator, offset: Int, rows: Int = 5): List<String> {
		val top = terminalWindowTop(offset, term.scrollbackCount)
		return (0 until rows).map { v ->
			val idx = top + v
			if (idx < term.scrollbackCount) scrollbackText(term, idx) else lineText(term.lineAt(idx - term.scrollbackCount))
		}
	}

	@Test
	fun drawnWindowWalksFromTheLiveScreenToTheOldestHistoryLine() {
		val t = term() // 20×5
		// Forty numbered lines through a five-row grid: the last five stay in the grid, thirty-five fall into
		// the scrollback. The final line carries no trailing newline, so the grid ends on it the way a live
		// prompt's line does.
		for (i in 0 until 39) feed(t, "LINE$i\r\n")
		feed(t, "LINE39")
		assertEquals(35, t.scrollbackCount)
		assertEquals("LINE39", rowText(t, 4))

		// Offset 0 is the live screen; every step older walks the window one line up the buffer, and the far
		// end is the oldest line history holds — the whole scrollback, not one page of it.
		assertEquals(listOf("LINE35", "LINE36", "LINE37", "LINE38", "LINE39"), visibleWindow(t, 0))
		assertEquals(listOf("LINE30", "LINE31", "LINE32", "LINE33", "LINE34"), visibleWindow(t, 5))
		assertEquals(listOf("LINE20", "LINE21", "LINE22", "LINE23", "LINE24"), visibleWindow(t, 15))
		assertEquals(listOf("LINE0", "LINE1", "LINE2", "LINE3", "LINE4"), visibleWindow(t, 35))

		// Past either end the window clamps: it never walks off the buffer.
		assertEquals(listOf("LINE0", "LINE1", "LINE2", "LINE3", "LINE4"), visibleWindow(t, 999))
		assertEquals(listOf("LINE35", "LINE36", "LINE37", "LINE38", "LINE39"), visibleWindow(t, -7))

		// Adjacent offsets move the window by exactly one line — no jumps and no gaps between what one PgUp
		// shows and the next.
		for (o in 0 until t.scrollbackCount) {
			assertEquals(
				"windows at offset $o and ${o + 1} must overlap by all but one line",
				visibleWindow(t, o).dropLast(1),
				visibleWindow(t, o + 1).drop(1),
			)
		}
	}
}