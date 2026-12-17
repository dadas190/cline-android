package ai.cline.host

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.text.TextPaint
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import kotlin.math.abs

/**
 * A terminal on screen: it draws [TerminalEmulator]'s grid cell by cell, takes the far side's bytes as they arrive,
 * and handles the two gestures a phone terminal needs — drag to walk back through scrollback, tap to call the
 * keyboard.
 *
 * **Why a Canvas and not a TextView.** A terminal is a grid, not a document. `top` rewrites every cell a few times a
 * second, `htop` faster, and a TextView holding spans would re-measure and re-layout the whole widget for each of
 * those — plus it would inherit scrolling behaviour a terminal must not have (its screen does not scroll; the far
 * side owns the screen). A canvas paints runs of cells directly: cells that share colours and attributes become one
 * [Paint.drawText] call, so a full 80×24 screen is a few dozen draws, and a resize is a matter of recomputing two
 * floats.
 *
 * **The wide-cell rule.** A fullwidth or emoji code point occupies two cells; the emulator stores a blank marker in
 * the second, and this view never splits a wide glyph's two cells across two draws — the run that contains the glyph
 * draws it once, spanning both.
 *
 * **Scrolling.** The view is pinned to the bottom — where new output lands — unless the finger has pulled it up
 * through [scrollOffset], which counts scrollback lines. While it is pulled up, new output keeps arriving behind
 * the scenes (the grid keeps updating) but the view holds its place: the offset advances by exactly the lines
 * that scrolled off the top, so the screen keeps showing what the finger left it on instead of content sliding
 * under it. Two more ways in, because a drag alone is easy to miss: the chip row's PgUp/PgDn walk the history a
 * page at a time ([canScrollHistory] / [scrollByLines], which is what the shell page routes those chips to), and
 * letting go of the bottom is a tap away. A shrink — the keyboard opening — parks the rows that fall off the top
 * into the emulator's scrollback instead of discarding them, so history survives the keyboard too.
 */
class TerminalView(context: Context) : View(context) {

	val emulator = TerminalEmulator()

	/** The pixel box changed shape — the session turns this into the far side's window-change. */
	var onResize: ((cols: Int, rows: Int) -> Unit)? = null

	/** A tap that is not a scroll: the page uses it to raise the keyboard. */
	var onTap: (() -> Unit)? = null

	private val textPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
		typeface = Typeface.MONOSPACE
		textSize = 13f * resources.displayMetrics.scaledDensity
	}
	private val bgPaint = Paint().apply { style = Paint.Style.FILL }
	private val cursorPaint = Paint().apply { style = Paint.Style.FILL }

	private var cellWidth = 0f
	private var cellHeight = 0f
	private var baseline = 0f

	/** How many scrollback lines sit above the grid's bottom: 0 is pinned, which is where output lands. */
	private var scrollOffset = 0

	/** Sub-cell drag remainder, so a slow drag moves the buffer line by line instead of by finger-jitter. */
	private var scrollRemainder = 0f

	private var touchStartY = 0f
	private var touchLastY = 0f
	private var dragging = false
	private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop

	init {
		contentDescription = "Terminal session"
		val fm = textPaint.fontMetrics
		cellWidth = textPaint.measureText("M")
		// Whole pixels for the cell box: fractional row heights would leave hairline seams between background
		// rectangles on a full-screen redraw.
		cellHeight = Math.ceil((fm.descent - fm.ascent).toDouble()).toFloat()
		baseline = -fm.ascent
	}

	override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
		super.onSizeChanged(w, h, oldw, oldh)
		if (w <= 0 || h <= 0 || cellWidth <= 0f || cellHeight <= 0f) return
		val cols = (w / cellWidth).toInt().coerceIn(2, 500)
		val rows = (h / cellHeight).toInt().coerceIn(2, 500)
		if (cols == emulator.cols && rows == emulator.rows) return
		val before = emulator.scrollbackCount
		emulator.resize(cols, rows)
		// A shrink parked the rows that fell off the top into scrollback; a reader walking history holds their
		// place through it, exactly like [feed] does. Pinned to the bottom stays pinned.
		if (scrollOffset > 0) scrollOffset += emulator.scrollbackCount - before
		scrollOffset = scrollOffset.coerceIn(0, emulator.scrollbackCount)
		scrollRemainder = 0f
		onResize?.invoke(cols, rows)
		invalidate()
	}

	private var feedGeneration = 0

	/**
	 * Far-side output, as JSch's reader thread hands it over. The copy is not defensive: the transport hands a slice
	 * of a buffer it reuses on the next packet, and [post] defers the read by at least a frame.
	 */
	fun feed(bytes: ByteArray, offset: Int, length: Int) {
		if (length <= 0) return
		val copy = bytes.copyOfRange(offset, offset + length)
		val generation = feedGeneration
		post {
			// A rebind reset the terminal under this feed's feet: the old session's last bytes must not land on
			// the new session's clean screen.
			if (generation != feedGeneration) return@post
			val before = emulator.scrollbackCount
			emulator.feedBytes(copy)
			// Pinned to the bottom stays pinned; a reader walking history holds their place — output that
			// scrolled off the top pushes the offset down by exactly the lines added, so the screen keeps
			// showing the lines the finger left it on instead of content sliding under it.
			if (scrollOffset > 0) scrollOffset += emulator.scrollbackCount - before
			scrollOffset = scrollOffset.coerceIn(0, emulator.scrollbackCount)
			invalidate()
		}
	}

	/** Wipe the screen for a new session: the grid, the scrollback, and any feed already in flight. */
	fun reset() {
		feedGeneration++
		emulator.reset()
		scrollOffset = 0
		scrollRemainder = 0f
		invalidate()
	}

	/** Whether there is history worth walking: the primary screen — not a program's alternate screen — with
	 * lines above the grid, or the view already pulled up into them. The shell page asks this before deciding
	 * whether a PgUp/PgDn chip walks the view's scrollback or goes to the pty as the real paging key. */
	fun canScrollHistory(): Boolean =
		!emulator.onAlternateScreen && (emulator.scrollbackCount > 0 || scrollOffset > 0)

	/** One page in lines — what the chip row's PgUp/PgDn walk, the "a screen" their description promises. */
	fun pageLines(): Int = emulator.rows.coerceAtLeast(1)

	/**
	 * Walk the view's history [lines] lines — positive toward older content (PgUp), negative back toward the
	 * live screen (PgDn). Returns true when the view moved, so the caller knows the gesture was spent here
	 * rather than handed to the pty as a key sequence.
	 */
	fun scrollByLines(lines: Int): Boolean {
		if (lines == 0) return false
		val next = (scrollOffset + lines).coerceIn(0, emulator.scrollbackCount)
		if (next == scrollOffset) return false
		scrollOffset = next
		scrollRemainder = 0f
		invalidate()
		return true
	}

	/** Where the history walk stands, for the shell page's diagnostic line: how many lines the view is
	 *  pulled up into the scrollback, and how many lines of history exist to walk. Read-only eyes on the
	 *  same two numbers [scrollByLines] moves — the counters that make a scroll report on a device. */
	val scrolledLines: Int get() = scrollOffset
	val historyLines: Int get() = emulator.scrollbackCount

	override fun onTouchEvent(event: MotionEvent): Boolean {
		when (event.actionMasked) {
			MotionEvent.ACTION_DOWN -> {
					touchStartY = event.y
				touchLastY = event.y
				dragging = false
				return true
			}
			MotionEvent.ACTION_MOVE -> {
				val dyTotal = event.y - touchStartY
				// Latch on vertical travel alone. The first cut also demanded the gesture be *more*
				// vertical than horizontal at the slop crossing, and that killed it on real hands: a
				// thumb's first pixels always drift sideways, the latch never fired, and the whole
				// gesture died — the pager's gate keeps the pager from claiming a slow or vertical
				// drag, so nothing at all happened. The gate owns the horizontal question by speed and
				// direction: a fast sideways flick is lifted out of this view with an ACTION_CANCEL,
				// and everything else that gets here is the page's to scroll.
				if (!dragging && abs(dyTotal) > touchSlop) {
					dragging = true
					parent?.requestDisallowInterceptTouchEvent(true)
				}
				if (dragging) {
					val dy = event.y - touchLastY
					touchLastY = event.y
					// Finger down = older content: the buffer walks toward the top of history.
					val delta = dy / cellHeight + scrollRemainder
					val whole = delta.toInt()
					// The remainder is kept on every move, not only the ones that crossed a whole line.
					// Keeping it inside the `whole != 0` branch threw the fraction away on every short
					// move — and a drag whose per-move travel is smaller than one cell (any reading-
					// speed drag, and every injected swipe) then never accumulated a full line: the
					// finger travelled a screenful and the view stayed parked at offset 0, which read
					// as "the terminal will not scroll with a finger" while the PgUp/PgDn chips worked.
					scrollRemainder = delta - whole
					if (whole != 0) {
						val next = (scrollOffset + whole).coerceIn(0, emulator.scrollbackCount)
						if (next != scrollOffset) {
							scrollOffset = next
							invalidate()
						}
					}
				}
				return true
			}
			MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
				parent?.requestDisallowInterceptTouchEvent(false)
				if (event.actionMasked == MotionEvent.ACTION_UP && !dragging) {
					if (scrollOffset > 0) {
						// One tap back to the bottom — the far side's live screen, not history.
						scrollOffset = 0
						scrollRemainder = 0f
						invalidate()
					} else {
						onTap?.invoke()
					}
				}
				return true
			}
		}
		return super.onTouchEvent(event)
	}

	override fun onDraw(canvas: Canvas) {
		canvas.drawColor(ScreenUi.SURFACE)
		if (cellWidth <= 0f || cellHeight <= 0f) return
		val rows = emulator.rows
		val scrollback = emulator.scrollbackCount
		// The view is a window sliding over the concatenated [scrollback, grid] buffer: its first line sits
		// scrollOffset lines above the buffer's end, so the window walks all the way to the oldest line history
		// holds — not one page — and the grid slides out of sight as the reader goes deeper.
		val top = terminalWindowTop(scrollOffset, scrollback)
		for (v in 0 until rows) {
			val idx = top + v
			val line = if (idx < scrollback) emulator.scrollbackLineAt(idx) else emulator.lineAt(idx - scrollback)
			drawLine(canvas, line, v * cellHeight)
		}
		// The caret lives in the grid, so it only draws when the live screen is what is on screen.
		if (scrollOffset == 0 && emulator.cursorVisible) drawCursor(canvas)
	}

	/**
	 * One row, as runs: consecutive cells that share colours and attributes are one background rect and one
	 * [Paint.drawText] call. Wide glyphs break a run (their two cells draw as one glyph) and their blank continuation
	 * cells are skipped, never drawn.
	 */
	private fun drawLine(canvas: Canvas, line: TerminalEmulator.Line, y: Float) {
		val cols = minOf(emulator.cols, line.chars.size)
		val surface = ScreenUi.SURFACE
		var i = 0
		while (i < cols) {
			if (i > 0 && TerminalEmulator.isWide(line.chars[i - 1])) {
				// The wide glyph's continuation cell: its background was drawn with the glyph.
				i++
				continue
			}
			val fg = line.fg[i]
			val bg = line.bg[i]
			val flags = line.flags[i].toInt()
			val reverse = (flags and TerminalEmulator.FLAG_REVERSE) != 0
			val wide = TerminalEmulator.isWide(line.chars[i])
			// Extend the run while the attributes match and nothing wide or continuating breaks it.
			var j = i + 1
			if (!wide) {
				while (j < cols && line.fg[j] == fg && line.bg[j] == bg && line.flags[j].toInt() == flags &&
					!TerminalEmulator.isWide(line.chars[j]) && !(j > 0 && TerminalEmulator.isWide(line.chars[j - 1]))
				) {
					j++
				}
			}
			val x = i * cellWidth
			val width = if (wide) cellWidth * 2 else (j - i) * cellWidth
			val effBg = if (reverse) fg else if (bg != TerminalEmulator.NO_BG) bg else null
			if (effBg != null && effBg != surface) {
				bgPaint.color = effBg
				canvas.drawRect(x, y, x + width, y + cellHeight, bgPaint)
			}
			val effFg = if (reverse) (if (bg != TerminalEmulator.NO_BG) bg else surface) else fg
			if (wide) {
				val cp = line.chars[i]
				if (cp != 0) drawText(canvas, String(Character.toChars(cp)), x, y, effFg, flags)
				i++
			} else {
				// Never-written cells become spaces, so one drawText covers the whole run.
				val run = StringBuilder(j - i)
				for (t in i until j) {
					val cp = line.chars[t]
					if (cp == 0) run.append(' ') else run.append(Character.toChars(cp))
				}
				drawText(canvas, run.toString(), x, y, effFg, flags)
				i = j
			}
		}
	}

	private fun drawText(canvas: Canvas, text: String, x: Float, y: Float, fg: Int, flags: Int) {
		if (text.isEmpty()) return
		val dim = (flags and TerminalEmulator.FLAG_DIM) != 0
		textPaint.color = if (dim) (fg and 0x00FFFFFF) or 0x99000000.toInt() else fg
		textPaint.isFakeBoldText = (flags and TerminalEmulator.FLAG_BOLD) != 0
		val underline = (flags and TerminalEmulator.FLAG_UNDERLINE) != 0
		textPaint.flags = if (underline) {
			textPaint.flags or Paint.UNDERLINE_TEXT_FLAG
		} else {
			textPaint.flags and Paint.UNDERLINE_TEXT_FLAG.inv()
		}
		canvas.drawText(text, 0, text.length, x, y + baseline, textPaint)
	}

	/** The block caret: the cell's own foreground as the block, the cell's character knocked out of it — the way
	 * every terminal the user has ever used draws it. */
	private fun drawCursor(canvas: Canvas) {
		val row = emulator.cursorRow.coerceIn(0, emulator.rows - 1)
		val col = emulator.cursorCol.coerceIn(0, emulator.cols - 1)
		val line = emulator.lineAt(row)
		if (col >= line.chars.size) return
		val x = col * cellWidth
		val y = row * cellHeight
		cursorPaint.color = line.fg[col]
		cursorPaint.alpha = 230
		canvas.drawRect(x, y, x + cellWidth, y + cellHeight, cursorPaint)
		cursorPaint.alpha = 255
		val cp = line.chars[col]
		if (cp != 0 && !TerminalEmulator.isWide(cp)) {
			val surface = ScreenUi.SURFACE
			drawText(canvas, String(Character.toChars(cp)), x, y, if (line.bg[col] != TerminalEmulator.NO_BG) line.bg[col] else surface, 0)
		}
	}
}

/**
 * The first drawn line of the terminal view, as an index into the concatenated [scrollback, grid] buffer:
 * [scrollOffset] lines up from its end, clamped so the window never walks past either end. Pure arithmetic on
 * purpose — the device is where a wrong window shows, and this is the number that decides it, so the test pins
 * it directly instead of reaching for a canvas.
 */
internal fun terminalWindowTop(scrollOffset: Int, scrollbackCount: Int): Int =
	scrollbackCount - scrollOffset.coerceIn(0, scrollbackCount)
