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
 * through [scrollOffset], which counts scrollback lines. While it is pulled up, new output keeps arriving behind the
 * scenes (the grid keeps updating); letting go of the bottom is a tap away.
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

	private var touchStartX = 0f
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
		emulator.resize(cols, rows)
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
			emulator.feedBytes(copy)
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

	override fun onTouchEvent(event: MotionEvent): Boolean {
		when (event.actionMasked) {
			MotionEvent.ACTION_DOWN -> {
				touchStartX = event.x
				touchStartY = event.y
				touchLastY = event.y
				dragging = false
				return true
			}
			MotionEvent.ACTION_MOVE -> {
				val dyTotal = event.y - touchStartY
				// Vertical intent only: the pager keeps horizontal swipes, which is what keeps page-swiping alive
				// from inside the terminal. Once the drag is clearly vertical, the gesture is locked in.
				if (!dragging && abs(dyTotal) > touchSlop && abs(dyTotal) > abs(event.x - touchStartX)) {
					dragging = true
					parent?.requestDisallowInterceptTouchEvent(true)
				}
				if (dragging) {
					val dy = event.y - touchLastY
					touchLastY = event.y
					// Finger down = older content: the buffer walks toward the top of history.
					val delta = dy / cellHeight + scrollRemainder
					val whole = delta.toInt()
					if (whole != 0) {
						scrollRemainder = delta - whole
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
		// How far up the history the finger has pulled: the last k scrollback lines, then the grid's top rows.
		val k = scrollOffset.coerceIn(0, minOf(scrollback, rows))
		for (v in 0 until rows) {
			val line = if (v < k) {
				emulator.scrollbackLineAt(scrollback - k + v)
			} else {
				emulator.lineAt(v - k)
			}
			drawLine(canvas, line, v * cellHeight)
		}
		// The caret lives in the grid, so it only draws when the grid is what is on screen.
		if (k == 0 && emulator.cursorVisible) drawCursor(canvas)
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