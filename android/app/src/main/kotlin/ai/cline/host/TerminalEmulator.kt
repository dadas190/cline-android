package ai.cline.host

import java.nio.ByteBuffer
import java.nio.CharBuffer

/**
 * A terminal emulator that actually emulates — the engine under the shell page's terminal mode.
 *
 * **Why this exists.** The one-shot shell could run `ls` and `git` and nothing else: a command went out, its whole
 * answer came back, and anything that wanted a screen to itself — `top`, `htop`, `vim` — had nowhere to draw, because
 * the transports it ran on were pipes, not terminals. An SSH workspace can do better: a shell channel with a pty gives
 * the far side a real terminal, and this class is the other half of that wire — it turns the escape sequences a pty
 * carries back into a grid a person can look at.
 *
 * **What it implements.** The xterm subset modern programs actually use: cursor addressing and movement, erase in
 * line and screen, insert/delete of characters and lines, scroll regions, save/restore cursor, the 16-colour,
 * 256-colour and 24-bit palettes, bold/dim/underline/reverse, the alternate screen (`?1049` — what `top` switches to
 * so its mess never touches your shell's history), cursor visibility (`?25`), device status reports, and UTF-8 that
 * may split a character across two network reads. Sequences it does not know are consumed and ignored, the way a real
 * terminal drops what it cannot draw, rather than leaking escape codes into the middle of the screen.
 *
 * **What it deliberately does not do.** No mouse (nothing here emits button events), no device-attribute replies
 * (ncurses degrades gracefully and everything worth running here works without them), no character set gymnastics
 * beyond wide-cell handling — a CJK glyph occupies two cells, which is all the layout needs. Scrollback exists for the
 * primary screen only: the alternate screen is a scratch buffer, and its churn is not history.
 *
 * **Threading.** One thread touches an emulator at a time: the view posts every far-side read onto the UI thread, the
 * unit tests drive one directly.
 */
class TerminalEmulator(initialCols: Int = 80, initialRows: Int = 24) {

	/**
	 * One row of the grid: four parallel arrays instead of a list of cell objects, because a terminal redraws whole
	 * screens thousands of times an hour and a cell object per character would hand the garbage collector a bad time.
	 * [chars] holds code points (0 = never written, drawn as blank), [fg]/[bg] the resolved colours, [flags] the
	 * attributes the renderer draws.
	 */
	class Line(val chars: IntArray, val fg: IntArray, val bg: IntArray, val flags: ByteArray) {
		companion object {
			/** A row of nothing: default foreground, no background, no attributes. */
			fun blank(width: Int): Line {
				val n = width.coerceAtLeast(0)
				return Line(IntArray(n), IntArray(n) { DEFAULT_FG }, IntArray(n) { NO_BG }, ByteArray(n))
			}
		}
	}

	/** The grid's current size. The view recomputes both from its own pixel box and calls [resize] when they change. */
	var cols: Int = initialCols.coerceIn(2, 500)
		private set
	var rows: Int = initialRows.coerceIn(2, 500)
		private set

	/** Where the caret is. [cursorCol] may sit one past the last column — the deferred-wrap position a terminal
	 * keeps after filling a line, so the next character wraps and a bare CR does not. */
	var cursorRow: Int = 0
		private set
	var cursorCol: Int = 0
		private set

	/** `?25` — the far side's say-so on whether the caret draws at all (vim hides it in some modes). */
	var cursorVisible: Boolean = true
		private set

	/** Two grids, because the alternate screen is a promise: whatever `top` scribbles over dies with it, and the
	 * shell's prompt survives underneath exactly as it was. [screen] is whichever one is live. */
	private var primary = emptyGrid(cols, rows)
	private var alternate = emptyGrid(cols, rows)
	private var screen = primary
	private var onAlternate = false

	/** The current pen: colours and attributes the next written cell wears. */
	private var curFg = DEFAULT_FG
	private var curBg = NO_BG
	private var curFlags = 0

	/** The scroll region, inclusive — what `less`'s and `htop`'s partial redraws scroll inside. */
	private var regionTop = 0
	private var regionBottom = rows - 1

	/** What [saveCursor] held: the caret and the pen, so a program can park and come back. */
	private var savedRow = 0
	private var savedCol = 0
	private var savedFg = DEFAULT_FG
	private var savedBg = NO_BG
	private var savedFlags = 0

	/** Lines that scrolled off the top of the primary screen, oldest first. Capped: a terminal left open all day
	 * should not own the heap. Two places feed it — [scrollUp] as lines leave the grid the ordinary way, and
	 * [resize] as lines fall off when the window shrinks: content that was on screen a moment ago is history,
	 * not something to throw away because a keyboard opened. */
	private val scrollback = ArrayDeque<Line>()

	/** True while the alternate screen is live — vim, top, htop and less own the screen and their keys.
	 * The shell page asks this before deciding whether a PgUp/PgDn chip walks history or goes to the pty as
	 * the real paging key a full-screen program expects. */
	val onAlternateScreen: Boolean get() = onAlternate

	/** Where a device status report goes — wired to the channel's stdin by the session, because `CSI 6 n` is a
	 * question, and an app that asked it and got no answer waits forever. */
	var onDeviceReply: ((String) -> Unit)? = null

	/* ——— The parser ——— */

	private enum class State {
		GROUND, ESCAPE, ESC_PCT, ESC_CHARSET, ESC_HASH, CSI, CSI_IGNORE, OSC, OSC_ESC, DCS, DCS_ESC,
	}

	private var state = State.GROUND

	/** CSI parameters as parsed so far, the digit accumulator (-1 = none yet), and the `?` private marker. */
	private val params = ArrayList<Int>(8)
	private var paramValue = -1
	private var privateMarker = false
	private val intermediates = StringBuilder()

	/** Stateful on purpose: a UTF-8 character may be split across two network reads, and the decoder remembers
	 * the half-character so the next feed finishes it. */
	private val decoder = Charsets.UTF_8.newDecoder()

	/** The tail of the last feed that could not be decoded yet — half a UTF-8 character, waiting for its other
	 * half. Empty on every feed that ended on a character boundary. */
	private var pending = ByteArray(0)

	companion object {
		const val FLAG_BOLD = 1
		const val FLAG_UNDERLINE = 2
		const val FLAG_REVERSE = 4
		const val FLAG_DIM = 8

		/** The foreground a cell wears when nothing set one: near-white, a terminal's "default". */
		const val DEFAULT_FG = 0xFFE0E0E0.toInt()

		/** The background sentinel — "none": the renderer lets the page surface show through. */
		const val NO_BG = -1

		private const val SCROLLBACK_LIMIT = 1000
		private const val ESC = 0x1B

		/** The ranges a fullwidth or emoji code point lives in — the layout question "how many cells does this
		 * take", not a typographic claim. The renderer needs it as much as the grid does, to keep a wide glyph's
		 * two cells from being split across two draws. */
		fun isWide(cp: Int): Boolean =
			cp in 0x1100..0x115F || cp in 0x2E80..0x303E || cp in 0x3041..0x33FF ||
				cp in 0x3400..0x4DBF || cp in 0x4E00..0x9FFF || cp in 0xA000..0xA4CF ||
				cp in 0xAC00..0xD7A3 || cp in 0xF900..0xFAFF || cp in 0xFE30..0xFE6F ||
				cp in 0xFF00..0xFF60 || cp in 0xFFE0..0xFFE6 || cp in 0x1F300..0x1F64F ||
				cp in 0x1F680..0x1F6FF || cp in 0x1F900..0x1F9FF || cp in 0x20000..0x2FFFD ||
				cp in 0x30000..0x3FFFD
	}

	/* ----------------------------------------------------------------- feeding */

	/**
	 * Take the bytes the far side just sent and work them through the parser.
	 *
	 * The decode is incremental for a reason that is not academic: a network read can split a three-byte UTF-8
	 * character in half, and a decoder that treated each feed as a whole would turn the second half into noise. The
	 * [decoder] holds the half-character until the next feed finishes it.
	 */
	fun feedBytes(bytes: ByteArray) {
		if (bytes.isEmpty() && pending.isEmpty()) return
		// The previous feed may have ended mid-character: its unconsumed tail leads this one. The JDK decoder,
		// called with endOfInput = false, leaves an incomplete trailing sequence in the input buffer rather than
		// swallowing it — so whatever is left after the loop below belongs to the next feed, not to the floor.
		val input = if (pending.isEmpty()) {
			ByteBuffer.wrap(bytes)
		} else {
			ByteBuffer.allocate(pending.size + bytes.size).apply {
				put(pending)
				put(bytes)
				flip()
			}
		}
		pending = ByteArray(0)
		val output = CharBuffer.allocate(input.remaining() + 8)
		while (input.hasRemaining()) {
			val result = decoder.decode(input, output, false)
			if (result.isOverflow) {
				// The character buffer filled: drain what decoded, then keep going. The capacity is at least the
				// input's size, so a drain always frees room and this loop cannot spin.
				output.flip()
				feedChars(output)
				output.clear()
			} else if (result.isError) {
				// A malformed byte: drop it, reset the shift state, and carry on — one bad byte inside a binary
				// paste must not desynchronise every character that follows it.
				if (input.hasRemaining()) input.position(input.position() + 1)
				decoder.reset()
			} else {
				// Underflow: either the input is exhausted or an incomplete trailing sequence remains. Both end
				// the loop; the remainder (if any) becomes the next feed's `pending`.
				break
			}
		}
		if (input.hasRemaining()) {
			pending = ByteArray(input.remaining())
			input.get(pending)
		}
		output.flip()
		feedChars(output)
	}

	private fun feedChars(chars: CharBuffer) {
		var i = 0
		while (i < chars.length) {
			val c = chars[i]
			if (Character.isHighSurrogate(c) && i + 1 < chars.length && Character.isLowSurrogate(chars[i + 1])) {
				handleCodepoint(Character.toCodePoint(c, chars[i + 1]))
				i += 2
			} else {
				handleCodepoint(c.code)
				i++
			}
		}
	}

	private fun handleCodepoint(cp: Int) {
		when (state) {
			State.GROUND -> ground(cp)
			State.ESCAPE -> escape(cp)
			State.ESC_PCT -> state = State.GROUND
			State.ESC_CHARSET -> state = State.GROUND
			State.ESC_HASH -> {
				if (cp == '8'.code) decaln()
				state = State.GROUND
			}
			State.CSI -> csi(cp)
			State.CSI_IGNORE -> csiIgnore(cp)
			State.OSC -> if (cp == 0x07) state = State.GROUND else if (cp == ESC) state = State.OSC_ESC
			State.OSC_ESC -> {
				state = State.GROUND
				// An ESC inside an OSC that is not the string terminator starts a sequence of its own.
				if (cp != '\\'.code) ground(cp)
			}
			State.DCS -> if (cp == 0x07 || cp == ESC) state = State.DCS_ESC
			State.DCS_ESC -> {
				state = State.GROUND
				if (cp != '\\'.code) ground(cp)
			}
		}
	}

	/* ------------------------------------------------------------------- ground */

	private fun ground(cp: Int) {
		when {
			cp == ESC -> state = State.ESCAPE
			cp == 0x07 -> Unit // BEL: a terminal that buzzes is a 1978 problem
			cp == 0x08 -> if (cursorCol > 0) cursorCol--
			cp == 0x09 -> cursorCol = nextTabStop()
			cp == 0x0A || cp == 0x0B || cp == 0x0C -> index()
			cp == 0x0D -> cursorCol = 0
			cp < 0x20 -> Unit // SO/SI and the rest: charsets are not a thing emulated here
			cp == 0x7F -> Unit // DEL, ignored as every terminal ignores it
			cp == 0x9B -> enterCsi() // 8-bit CSI, for programs that refuse to stay in 7-bit
			cp == 0x9D -> state = State.OSC
			cp == 0x90 -> state = State.DCS
			else -> print(cp)
		}
	}

	/* ------------------------------------------------------------------- escape */

	private fun escape(cp: Int) {
		state = State.GROUND
		when (cp) {
			'['.code -> enterCsi()               // CSI: the workhorse — cursors, erases, colors, everything
			']'.code -> state = State.OSC        // OSC: window titles and friends, consumed to a terminator
			'P'.code -> state = State.DCS        // DCS: device control strings, same
			'X'.code, '^'.code, '_'.code -> state = State.DCS // SOS, PM, APC: swallowed whole, like DCS
			'\\'.code -> Unit // ESC \ — the string terminator; nothing to do once here
			'7'.code -> saveCursor()
			'8'.code -> restoreCursor()
			'D'.code -> index()                    // IND
			'E'.code -> { cursorCol = 0; index() } // NEL
			'M'.code -> reverseIndex()             // RI
			'c'.code -> reset()                    // RIS
			'%'.code -> state = State.ESC_PCT      // charset select: @ or G follows
			'#'.code -> state = State.ESC_HASH     // ESC # 8 is the alignment test
			'('.code, ')'.code, '*'.code, '+'.code -> state = State.ESC_CHARSET // designator byte follows
			else -> Unit // every other ESC final: consumed, ignored
		}
	}

	/* ---------------------------------------------------------------------- csi */

	private fun enterCsi() {
		state = State.CSI
		params.clear()
		paramValue = -1
		privateMarker = false
		intermediates.setLength(0)
	}

	private fun csi(cp: Int) {
		when {
			cp in '0'.code..'9'.code ->
				paramValue = if (paramValue < 0) cp - '0'.code else paramValue * 10 + (cp - '0'.code)
			cp == ';'.code || cp == ':'.code -> {
				// Both separators: xterm accepts `38:5:1` as well as `38;5;1`, and treating them alike costs nothing.
				params.add(if (paramValue < 0) 0 else paramValue)
				paramValue = -1
			}
			cp == '?'.code ->
				if (params.isEmpty() && paramValue < 0 && intermediates.isEmpty()) {
					privateMarker = true
				} else {
					state = State.GROUND
				}
			cp in 0x20..0x2F -> {
				intermediates.append(cp.toChar())
				state = State.CSI_IGNORE
			}
			cp in 0x40..0x7E -> {
				if (paramValue >= 0) params.add(paramValue)
				val priv = privateMarker
				state = State.GROUND
				csiFinal(cp, priv)
			}
			else -> state = State.GROUND // out of spec: drop the sequence rather than guess at it
		}
	}

	private fun csiIgnore(cp: Int) {
		when {
			cp in 0x20..0x2F -> intermediates.append(cp.toChar())
			cp in 0x30..0x3F -> csi(cp) // digits and separators still count inside an intermediated sequence
			cp in 0x40..0x7E -> {
				if (paramValue >= 0) params.add(paramValue)
				val priv = privateMarker
				state = State.GROUND
				csiFinal(cp, priv)
			}
			else -> state = State.GROUND
		}
	}

	/**
	 * One finished CSI sequence. Unknown finals land in the closing `else` and die here — which is the whole design:
	 * a sequence this emulator cannot honour must not survive as visible text on the screen.
	 */
	private fun csiFinal(final: Int, priv: Boolean) {
		if (priv) {
			when (final) {
				'h'.code -> setMode(set = true)
				'l'.code -> setMode(set = false)
				else -> Unit
			}
			return
		}
		when (final) {
			'A'.code -> cursorRow = (cursorRow - param()).coerceIn(0, rows - 1)
			'B'.code -> cursorRow = (cursorRow + param()).coerceIn(0, rows - 1)
			'C'.code -> cursorCol = (cursorCol + param()).coerceIn(0, cols - 1)
			'D'.code -> cursorCol = (cursorCol - param()).coerceIn(0, cols - 1)
			'E'.code -> { cursorCol = 0; repeat(param()) { index() } }
			'F'.code -> { cursorCol = 0; repeat(param()) { reverseIndex() } }
			'G'.code -> cursorCol = (param() - 1).coerceIn(0, cols - 1)
			'H'.code, 'f'.code -> {
				cursorRow = (param() - 1).coerceIn(0, rows - 1)
				cursorCol = (param(2) - 1).coerceIn(0, cols - 1)
			}
			'd'.code -> cursorRow = (param() - 1).coerceIn(0, rows - 1)
			'J'.code -> eraseDisplay(param0())
			'K'.code -> eraseLine(param0())
			'L'.code -> insertLines(param())
			'M'.code -> deleteLines(param())
			'P'.code -> deleteChars(param())
			'@'.code -> insertChars(param())
			'S'.code -> scrollUp(param())
			'T'.code -> scrollDown(param())
			'X'.code -> eraseChars(param())
			'c'.code -> Unit // DA: answered nowhere — every program worth running here copes without a reply
			'm'.code -> sgr()
			'n'.code -> deviceStatus()
			'r'.code -> setScrollRegion()
			's'.code -> saveCursor()
			'u'.code -> restoreCursor()
			else -> Unit
		}
	}

	/** Parameter number [index] (1-based), defaulting to 1 when absent — and treating an explicit 0 as absent,
	 * because a movement of "zero lines" is not a thing any program means. */
	private fun param(index: Int = 1): Int {
		val v = params.getOrNull(index - 1) ?: return 1
		return if (v == 0) 1 else v
	}

	/** The raw parameter or 0 — for the sequences where 0 is a real mode ([eraseDisplay] and [eraseLine]). */
	private fun param0(index: Int = 1): Int = params.getOrNull(index - 1) ?: 0

	/** `CSI n` device status: "OK?" and "where is the caret?" — the two questions programs actually ask, and the
	 * only ones worth answering back down the channel's stdin. */
	private fun deviceStatus() {
		val reply = when (param()) {
			5 -> "\u001B[0n"
			6 -> "\u001B[${cursorRow + 1};${minOf(cursorCol + 1, cols)}R"
			else -> return
		}
		onDeviceReply?.invoke(reply)
	}

	/** DECSTBM. No parameters restores the full screen; an invalid region is ignored, per xterm. Either way the
	 * caret homes — a region that contains the caret is the only sane state. */
	private fun setScrollRegion() {
		val top = params.getOrNull(0)?.takeIf { it > 0 } ?: 1
		val bottom = params.getOrNull(1)?.takeIf { it > 0 } ?: rows
		if (top in 1 until bottom && bottom <= rows) {
			regionTop = top - 1
			regionBottom = bottom - 1
		}
		cursorRow = 0
		cursorCol = 0
	}

	/* ---------------------------------------------------------------------- sgr */

	/**
	 * Select graphic rendition. The parameter list is consumed as a stream of codes rather than a pattern, because
	 * the extended forms (`38;5;n`, `38;2;r;g;b`) eat the parameters that follow them and only a running cursor
	 * knows how many.
	 */
	private fun sgr() {
		if (params.isEmpty()) {
			resetPen()
			return
		}
		var i = 0
		while (i < params.size) {
			when (val p = params[i]) {
				0 -> resetPen()
				1 -> curFlags = curFlags or FLAG_BOLD
				2 -> curFlags = curFlags or FLAG_DIM
				4 -> curFlags = curFlags or FLAG_UNDERLINE
				7 -> curFlags = curFlags or FLAG_REVERSE
				21 -> curFlags = curFlags or FLAG_BOLD // double underline, approximated as bold
				22 -> curFlags = curFlags and (FLAG_BOLD or FLAG_DIM).inv()
				24 -> curFlags = curFlags and FLAG_UNDERLINE.inv()
				27 -> curFlags = curFlags and FLAG_REVERSE.inv()
				in 30..37 -> curFg = palette[p - 30]
				in 40..47 -> curBg = palette[p - 40]
				in 90..97 -> curFg = palette[p - 90 + 8]
				in 100..107 -> curBg = palette[p - 100 + 8]
				38 -> {
					val (color, end) = extendedColor(i)
					if (end > i) {
						curFg = color
						i = end
					}
				}
				48 -> {
					val (color, end) = extendedColor(i)
					if (end > i) {
						curBg = color
						i = end
					}
				}
				39 -> curFg = DEFAULT_FG
				49 -> curBg = NO_BG
				else -> Unit // 3, 5, 6, 8, 9 and their off-switches: known, not drawn
			}
			i++
		}
	}

	/** The colour at `38;5;n` or `38;2;r;g;b` starting at [index], and where its parameters end. `end == index`
	 * means malformed — the pen keeps what it had rather than wearing half a colour. */
	private fun extendedColor(index: Int): Pair<Int, Int> = when (params.getOrNull(index + 1)) {
		5 -> {
			val v = params.getOrNull(index + 2)
			if (v == null || v < 0 || v > 255) Pair(curFg, index) else Pair(palette[v], index + 2)
		}
		2 -> {
			val r = params.getOrNull(index + 2)
			val g = params.getOrNull(index + 3)
			val b = params.getOrNull(index + 4)
			if (r == null || g == null || b == null) {
				Pair(curFg, index)
			} else {
				Pair(0xFF000000.toInt() or ((r and 0xFF) shl 16) or ((g and 0xFF) shl 8) or (b and 0xFF), index + 4)
			}
		}
		else -> Pair(curFg, index)
	}

	private fun resetPen() {
		curFg = DEFAULT_FG
		curBg = NO_BG
		curFlags = 0
	}

	/* -------------------------------------------------------------------- modes */

	/** DECSET/DECRST. Only the private modes mean anything here; the non-private ones are either always on
	 * (autowrap) or not modelled (insert mode). */
	private fun setMode(set: Boolean) {
		for (code in params) when (code) {
			25 -> cursorVisible = set
			1049 -> if (set) enterAlternate(saveFirst = true) else leaveAlternate(restore = true)
			1047, 47 -> if (set) enterAlternate(saveFirst = false) else leaveAlternate(restore = false)
			else -> Unit // mouse, bracketed paste, synchronized output: nothing here emits or consumes them
		}
	}

	/** [saveFirst] is the 1049 contract: park the caret and the pen before the swap, so leaving restores them. */
	private fun enterAlternate(saveFirst: Boolean) {
		if (onAlternate) return
		if (saveFirst) saveCursor()
		primary = screen
		screen = alternate
		onAlternate = true
		clearGrid(screen)
		cursorRow = 0
		cursorCol = 0
	}

	private fun leaveAlternate(restore: Boolean) {
		if (!onAlternate) return
		alternate = screen
		screen = primary
		onAlternate = false
		if (restore) restoreCursor()
		cursorRow = cursorRow.coerceIn(0, rows - 1)
		cursorCol = cursorCol.coerceIn(0, cols)
	}

	private fun saveCursor() {
		savedRow = cursorRow
		savedCol = cursorCol
		savedFg = curFg
		savedBg = curBg
		savedFlags = curFlags
	}

	private fun restoreCursor() {
		cursorRow = savedRow.coerceIn(0, rows - 1)
		cursorCol = savedCol.coerceIn(0, cols)
		curFg = savedFg
		curBg = savedBg
		curFlags = savedFlags
	}

	private fun clearGrid(grid: Array<Line>) {
		for (row in grid.indices) grid[row] = Line.blank(cols)
	}

	/* -------------------------------------------------------- cursor and scroll */

	private fun index() {
		if (cursorRow == regionBottom) scrollUp(1) else if (cursorRow < rows - 1) cursorRow++
	}

	private fun reverseIndex() {
		if (cursorRow == regionTop) scrollDown(1) else if (cursorRow > 0) cursorRow--
	}

	/** Shift the region up [count] lines. At the top of the primary screen the outgoing line becomes scrollback —
	 * one of the two places history is born; everywhere else it is lost, as a real terminal loses it. */
	private fun scrollUp(count: Int) {
		val n = count.coerceIn(1, regionBottom - regionTop + 1)
		repeat(n) {
			if (regionTop == 0 && !onAlternate) {
				captureToScrollback(screen[0])
			}
			for (row in regionTop until regionBottom) screen[row] = screen[row + 1]
			screen[regionBottom] = blankRow(curBg)
		}
	}

	/** One line becomes history: appended oldest-last with the cap enforced — the one rule both [scrollUp] and
	 * [resize] share, so a capped buffer behaves the same whichever way a line left the grid. */
	private fun captureToScrollback(line: Line) {
		scrollback.addLast(line)
		while (scrollback.size > SCROLLBACK_LIMIT) scrollback.removeFirst()
	}

	private fun scrollDown(count: Int) {
		val n = count.coerceIn(1, regionBottom - regionTop + 1)
		repeat(n) {
			for (row in regionBottom downTo regionTop + 1) screen[row] = screen[row - 1]
			screen[regionTop] = blankRow(curBg)
		}
	}

	private fun blankRow(bg: Int): Line =
		Line(IntArray(cols), IntArray(cols) { DEFAULT_FG }, IntArray(cols) { bg }, ByteArray(cols))

	private fun insertLines(count: Int) {
		val start = cursorRow
		if (start < regionTop || start > regionBottom) return
		val n = count.coerceIn(1, regionBottom - start + 1)
		for (row in regionBottom downTo start + n) screen[row] = screen[row - n]
		for (row in start until start + n) screen[row] = blankRow(curBg)
	}

	private fun deleteLines(count: Int) {
		val start = cursorRow
		if (start < regionTop || start > regionBottom) return
		val n = count.coerceIn(1, regionBottom - start + 1)
		for (row in start until regionBottom - n + 1) screen[row] = screen[row + n]
		for (row in regionBottom - n + 1..regionBottom) screen[row] = blankRow(curBg)
	}

	private fun insertChars(count: Int) {
		val at = cursorCol.coerceIn(0, cols - 1)
		val n = count.coerceIn(0, cols - at)
		val row = screen[cursorRow]
		var i = cols - 1
		while (i >= at + n) {
			row.chars[i] = row.chars[i - n]
			row.fg[i] = row.fg[i - n]
			row.bg[i] = row.bg[i - n]
			row.flags[i] = row.flags[i - n]
			i--
		}
		eraseRange(row, at, at + n - 1)
	}

	private fun deleteChars(count: Int) {
		val at = cursorCol.coerceIn(0, cols - 1)
		val n = count.coerceIn(0, cols - at)
		val row = screen[cursorRow]
		for (i in at until cols) {
			val src = i + n
			if (src < cols) {
				row.chars[i] = row.chars[src]
				row.fg[i] = row.fg[src]
				row.bg[i] = row.bg[src]
				row.flags[i] = row.flags[src]
			}
		}
		eraseRange(row, cols - n, cols - 1)
	}

	private fun eraseChars(count: Int) {
		val at = cursorCol.coerceIn(0, cols - 1)
		eraseRange(screen[cursorRow], at, (at + count - 1).coerceAtMost(cols - 1))
	}

	/* ------------------------------------------------------------------- erase */

	private fun eraseDisplay(mode: Int) {
		when (mode) {
			0 -> {
				eraseRange(screen[cursorRow], cursorCol.coerceIn(0, cols - 1), cols - 1)
				for (r in cursorRow + 1 until rows) eraseRange(screen[r], 0, cols - 1)
			}
			1 -> {
				for (r in 0 until cursorRow) eraseRange(screen[r], 0, cols - 1)
				eraseRange(screen[cursorRow], 0, cursorCol.coerceIn(0, cols - 1))
			}
			2, 3 -> {
				for (r in 0 until rows) eraseRange(screen[r], 0, cols - 1)
				if (mode == 3) scrollback.clear()
			}
		}
	}

	private fun eraseLine(mode: Int) {
		when (mode) {
			0 -> eraseRange(screen[cursorRow], cursorCol.coerceIn(0, cols - 1), cols - 1)
			// EL 1 stops *before* the caret — the cell under it survives. (ED 1, by contrast, includes the caret;
			// the asymmetry is xterm's, and redraws lean on it.)
			1 -> if (cursorCol > 0) eraseRange(screen[cursorRow], 0, cursorCol - 1)
			2 -> eraseRange(screen[cursorRow], 0, cols - 1)
		}
	}

	/** Erase cells [from]..[to] of [row] in the current background — what xterm does, so a red-bg `ED 2` paints
	 * the screen red rather than leaving it half-styled. */
	private fun eraseRange(row: Line, from: Int, to: Int) {
		for (i in from..to) {
			if (i < 0 || i >= row.chars.size) continue
			row.chars[i] = 0
			row.fg[i] = DEFAULT_FG
			row.bg[i] = curBg
			row.flags[i] = 0
		}
	}

	/* ------------------------------------------------------------------- print */

	private fun print(cp: Int) {
		val width = if (isWide(cp)) 2 else 1
		// The deferred wrap: the caret is allowed to sit one past the last column after filling a line, and the
		// character that comes next is the one that wraps. This is why a CR after a full line does not scroll.
		if (cursorCol + width > cols) {
			index()
			cursorCol = 0
		}
		val row = screen[cursorRow]
		row.chars[cursorCol] = cp
		row.fg[cursorCol] = curFg
		row.bg[cursorCol] = curBg
		row.flags[cursorCol] = curFlags.toByte()
		if (width == 2 && cursorCol + 1 < cols) {
			// The wide glyph's second cell: never drawn as a character, but it carries the same background so the
			// glyph's backing spans both cells.
			row.chars[cursorCol + 1] = 0
			row.fg[cursorCol + 1] = curFg
			row.bg[cursorCol + 1] = curBg
			row.flags[cursorCol + 1] = curFlags.toByte()
		}
		cursorCol = minOf(cursorCol + width, cols)
	}

	private fun nextTabStop(): Int = minOf(((cursorCol / 8) + 1) * 8, cols - 1)

	/** DECALN (`ESC # 8`): every cell an 'E' — the alignment test old protocols still reach for. */
	private fun decaln() {
		for (row in screen) for (i in row.chars.indices) {
			row.chars[i] = 'E'.code
			row.fg[i] = curFg
			row.bg[i] = curBg
			row.flags[i] = curFlags.toByte()
		}
	}

	/* ------------------------------------------------------------- reset/resize */

	/** RIS (`ESC c`) and the rebind clear: the whole machine back to power-on state, scrollback included. */
	fun reset() {
		primary = emptyGrid(cols, rows)
		alternate = emptyGrid(cols, rows)
		screen = primary
		onAlternate = false
		cursorRow = 0
		cursorCol = 0
		cursorVisible = true
		resetPen()
		regionTop = 0
		regionBottom = rows - 1
		scrollback.clear()
		state = State.GROUND
		params.clear()
		paramValue = -1
		privateMarker = false
		intermediates.setLength(0)
		decoder.reset()
	}

	/** Grow or shrink the grid the way xterm does, so this grid and the far side never disagree about which row
	 * is which. **Shrink** — the keyboard opening is the common case — drops the oldest rows at the top: the
	 * content is anchored to the bottom edge and the caret travels with its line, so the prompt line survives to
	 * be typed into. Those falling rows become scrollback on the primary screen rather than vanishing: content
	 * that was on screen a moment ago is history the user can scroll back to, and a keyboard that opens and
	 * closes all day must not eat it. **Grow** — the keyboard closing — is the mirror image: the content keeps
	 * its rows exactly where they are and the blank rows are added at the bottom, and the caret does not move.
	 * The far side's cursor does not move when its window grows either — the kernel leaves it alone, and the
	 * redraw after the window-change puts the prompt back on the row it was on — so shifting the content or the
	 * caret down here would put this grid's rows out of step with the far side's cursor addressing, and the next
	 * absolute-addressed write would land on the wrong rows: the blank band on top and the scrambled, duplicated
	 * blocks a keyboard toggle used to leave behind. One shape of shrink is not a shrink of content at all: the
	 * caret already fits the new screen — the keyboard opened, closed and opened again with no output in between
	 * — so the rows a bottom anchor would keep are the blank padding a grow added below the content, and the
	 * rows it would drop are the screen. That shrink keeps the top rows instead, captures nothing, and leaves
	 * the caret put. The alternate screen keeps its promise — its churn is not history, resized or not. The far
	 * side learns about every change through the window-change the session sends, so the two grids have to agree
	 * on where the bottom is; anchoring a shrink at the top would drop the prompt locally while the shell
	 * redraws it, which reads as the screen scrambling itself. The scroll region resets to the full screen — a
	 * region sized for the old grid would be meaningless. */
	fun resize(newCols: Int, newRows: Int) {
		val c = newCols.coerceIn(2, 500)
		val r = newRows.coerceIn(2, 500)
		if (c == cols && r == rows) return
		val rowShift = rows - r // positive when shrinking: that many rows fall off the top
		var keepTopRows = false
		if (rowShift > 0 && !onAlternate) {
			if (cursorRow < r) {
				// The caret fits the new screen: the far side will not clamp its redraw to the bottom, and the
				// rows a bottom anchor would keep are the blank padding a grow added below the content while
				// the rows it would drop are the screen. Keep the top rows as they are, capture nothing, and
				// leave the caret where the far side still believes it is.
				keepTopRows = true
			} else {
				// Oldest first: the rows leaving the grid's top are the oldest lines on it, and scrollback is
				// ordered oldest-first, so they join the deque in the order they fall.
				for (row in 0 until minOf(rowShift, primary.size)) captureToScrollback(primary[row])
			}
		}
		val newPrimary = resizeGrid(primary, c, r, rowShift, keepTopRows)
		val newAlternate = resizeGrid(alternate, c, r, rowShift, keepTopRows)
		cols = c
		rows = r
		primary = newPrimary
		alternate = newAlternate
		screen = if (onAlternate) newAlternate else newPrimary
		// The caret travels with its content when the shrink dropped rows above it. When the caret fits the new
		// screen — and on every grow — it stays exactly where it is, because the far side's cursor does not move
		// in either case, and the two grids have to keep agreeing on the row the prompt lives on.
		val caretMovesUp = rowShift > 0 && !keepTopRows
		cursorRow = (if (caretMovesUp) cursorRow - rowShift else cursorRow).coerceIn(0, r - 1)
		cursorCol = cursorCol.coerceIn(0, c)
		regionTop = 0
		regionBottom = r - 1
	}

	/** Copies the old grid into a [c]×[r] one. A shrink is bottom-aligned — new row `row` takes old row
	 * `row + rowShift`, so the last row of both grids line up and the rows that fall off are the oldest ones at
	 * the top — unless [keepTopRows] says the caret fits the new screen and the rows below that anchor are blank
	 * padding, in which case every row keeps its place and only the blank tail is dropped. A grow is top-aligned:
	 * the content keeps its rows exactly where they are and the new rows are blank at the bottom. Rows wider than
	 * the new grid are truncated, narrower ones padded, the same rule the renderer applies. */
	private fun resizeGrid(grid: Array<Line>, c: Int, r: Int, rowShift: Int, keepTopRows: Boolean): Array<Line> {
		val out = Array(r) { Line.blank(c) }
		for (row in 0 until r) {
			val srcIndex = if (rowShift > 0 && !keepTopRows) row + rowShift else row
			if (srcIndex !in grid.indices) continue // past the old grid: the new rows stay blank
			val src = grid[srcIndex]
			val dst = out[row]
			val copy = minOf(src.chars.size, c)
			System.arraycopy(src.chars, 0, dst.chars, 0, copy)
			System.arraycopy(src.fg, 0, dst.fg, 0, copy)
			System.arraycopy(src.bg, 0, dst.bg, 0, copy)
			System.arraycopy(src.flags, 0, dst.flags, 0, copy)
		}
		return out
	}

	private fun emptyGrid(c: Int, r: Int): Array<Line> = Array(r) { Line.blank(c) }

	/* ------------------------------------------------------- what the view reads */

	val scrollbackCount: Int get() = scrollback.size

	/** Scrollback line [index], oldest first — what sits above the grid's top row. */
	fun scrollbackLineAt(index: Int): Line = scrollback[index]

	/** A live grid line. Scrollback lines may be narrower than the grid after a resize, which the renderer clamps. */
	fun lineAt(rowIndex: Int): Line = screen[rowIndex]

	/* ------------------------------------------------------------------ palette */

	/** xterm's default 256: the sixteen CGA colours, the 6×6×6 cube, and the grey ramp. */
	private val palette = IntArray(256).also { build ->
		val base = intArrayOf(
			0xFF000000.toInt(), 0xFFCD0000.toInt(), 0xFF00CD00.toInt(), 0xFFCDCD00.toInt(),
			0xFF0000EE.toInt(), 0xFFCD00CD.toInt(), 0xFF00CDCD.toInt(), 0xFFE5E5E5.toInt(),
			0xFF7F7F7F.toInt(), 0xFFFF0000.toInt(), 0xFF00FF00.toInt(), 0xFFFFFF00.toInt(),
			0xFF5C5CFF.toInt(), 0xFFFF00FF.toInt(), 0xFF00FFFF.toInt(), 0xFFFFFFFF.toInt(),
		)
		base.copyInto(build)
		val levels = intArrayOf(0, 95, 135, 175, 215, 255)
		for (r in levels.indices) for (g in levels.indices) for (b in levels.indices) {
			build[16 + 36 * r + 6 * g + b] =
				0xFF000000.toInt() or (levels[r] shl 16) or (levels[g] shl 8) or levels[b]
		}
		for (i in 0 until 24) {
			build[232 + i] = 0xFF000000.toInt() or ((8 + 10 * i) shl 16) or ((8 + 10 * i) shl 8) or (8 + 10 * i)
		}
	}
}