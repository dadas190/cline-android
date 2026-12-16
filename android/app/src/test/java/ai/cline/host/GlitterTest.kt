package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

/**
 * The easter egg's logic: the gesture, the two themes, and the particle field behind the fireworks.
 *
 * Everything here is checkable without a device because that is exactly what made the feature worth splitting in two: a
 * colour that fails contrast or a spark that never fades is invisible in a screenshot review and obvious in an assertion. The
 * Android halves ([GlitterView], [GlitterOverlay], the picker's logo) are deliberately not covered — they need a window.
 */
class GlitterTest {

	/* --- the gesture ------------------------------------------------------------------ */

	@Test
	fun `ten presses in a row set it off and reset the count`() {
		val taps = ConsecutiveTaps()
		repeat(Glitter.TAPS_TO_TRIGGER - 1) { index ->
			assertFalse("press ${index + 1} of ${Glitter.TAPS_TO_TRIGGER} must not fire", taps.tap(index * 100L))
		}
		assertTrue(taps.tap((Glitter.TAPS_TO_TRIGGER - 1) * 100L))
		assertEquals(0, taps.progress)
	}

	@Test
	fun `a press after the trigger starts a new run rather than firing twice`() {
		val taps = ConsecutiveTaps()
		repeat(Glitter.TAPS_TO_TRIGGER) { taps.tap(it * 100L) }
		// The tenth fired and cleared, so an eleventh right away is the first press of the next run: a thumb held on the
		// mark cannot make the theme strobe on and off.
		assertFalse(taps.tap(Glitter.TAPS_TO_TRIGGER * 100L))
	}

	@Test
	fun `a gap longer than the window starts over`() {
		val taps = ConsecutiveTaps()
		repeat(Glitter.TAPS_TO_TRIGGER - 1) { taps.tap(it * 100L) }
		// Nine presses ending at 800ms, then a pause one millisecond past the window: whatever this tenth is, it is not
		// part of that run. Measured from the last press, not from the first — that off-by-one hid here for a whole pass.
		assertFalse(taps.tap(8 * 100L + Glitter.TAP_WINDOW_MS + 1))
		assertEquals(1, taps.progress)
	}

	@Test
	fun `a gap exactly at the window still counts`() {
		val taps = ConsecutiveTaps()
		repeat(Glitter.TAPS_TO_TRIGGER - 1) { taps.tap(it * 100L) }
		assertTrue(taps.tap(8 * 100L + Glitter.TAP_WINDOW_MS))
	}

	@Test
	fun `reset forgets a near-complete run`() {
		val taps = ConsecutiveTaps()
		repeat(Glitter.TAPS_TO_TRIGGER - 1) { taps.tap(it * 100L) }
		taps.reset()
		assertEquals(0, taps.progress)
		assertFalse(taps.tap((Glitter.TAPS_TO_TRIGGER - 1) * 100L + 50))
	}

	/* --- the palettes ----------------------------------------------------------------- */

	@Test
	fun `the dark palette is still the one every screen was built on`() {
		// These were `ScreenUi`'s constants before Sparkle mode existed. An edit here restyles the whole app rather than the
		// egg, so it has to be a deliberate act with a failing test in front of it.
		assertEquals(0xFF1F1F1F.toInt(), Palette.DARK.surface)
		assertEquals(0xFF2A2A2A.toInt(), Palette.DARK.card)
		assertEquals(0xFF5A5A5A.toInt(), Palette.DARK.border)
		assertEquals(0xFF7FB2FF.toInt(), Palette.DARK.link)
		assertFalse("the default theme must not shine", Palette.DARK.shine)
	}

	@Test
	fun `white type clears WCAG AA on both themes`() {
		val white = 0xFFFFFFFF.toInt()
		for ((name, palette) in listOf("dark" to Palette.DARK, "glam" to Palette.GLAM)) {
			assertTrue("$name surface", contrastRatio(white, palette.surface) >= 4.5)
			assertTrue("$name card", contrastRatio(white, palette.card) >= 4.5)
			assertTrue("$name muted body text", contrastRatio(palette.muted, palette.surface) >= 4.5)
			assertTrue("$name code block", contrastRatio(white, palette.codeSurface) >= 4.5)
		}
	}

	@Test
	fun `accents and the button label clear their contrast minimums on both themes`() {
		for ((name, palette) in listOf("dark" to Palette.DARK, "glam" to Palette.GLAM)) {
			assertTrue("$name ok", contrastRatio(palette.ok, palette.surface) >= 3.0)
			assertTrue("$name error", contrastRatio(palette.error, palette.surface) >= 3.0)
			// Text on the filled button is text, so it wants the full 4.5 rather than the 3:1 a stroke gets.
			assertTrue("$name button label", contrastRatio(palette.onAccent, palette.link) >= 4.5)
		}
	}

	@Test
	fun `syntax colours read on the editor surface, apart from each other and from plain text`() {
		fun rgbDistance(a: Int, b: Int): Int {
			fun channel(color: Int, shift: Int) = (color ushr shift) and 0xFF
			return Math.abs(channel(a, 16) - channel(b, 16)) +
				Math.abs(channel(a, 8) - channel(b, 8)) +
				Math.abs(channel(a, 0) - channel(b, 0))
		}
		val white = 0xFFFFFFFF.toInt()
		for ((name, palette) in listOf("dark" to Palette.DARK, "glam" to Palette.GLAM)) {
			val kinds = listOf(
				"keyword" to palette.syntaxKeyword,
				"string" to palette.syntaxString,
				"comment" to palette.syntaxComment,
				"number" to palette.syntaxNumber,
				"annotation" to palette.syntaxAnnotation,
			)
			for ((kind, colour) in kinds) {
				assertTrue(
					"$name $kind must read on the editor surface",
					contrastRatio(colour, palette.codeSurface) >= 4.5,
				)
				assertTrue("$name $kind must not read as plain text", rgbDistance(colour, white) >= 100)
			}
			// "Read apart from each other" is a design promise the eye makes and a number can break: two roles
			// within a channel-sum of 100 are one colour wearing two names. Contrast ratio would be the wrong
			// yardstick here — violet and cyan sit at the same luminance and are plainly different hues.
			for ((index, first) in kinds.withIndex()) {
				for (second in kinds.drop(index + 1)) {
					assertTrue(
						"$name ${first.first} and ${second.first} must not read as one colour",
						rgbDistance(first.second, second.second) >= 100,
					)
				}
			}
		}
	}

	@Test
	fun `sparkle mode's edge is stronger than the one it inherits`() {
		// WCAG asks 3:1 of a non-text indicator. The border Sparkle mode was built on sits at ~2.4 against the dark surface
		// — that predates this feature and changing it would restyle every screen, so it is asserted rather than fixed here.
		// Sparkle mode's own plum edge does clear it, which is the point: a theme this loud still has to show its edges.
		assertTrue(contrastRatio(Palette.GLAM.border, Palette.GLAM.surface) >= 3.0)
		assertTrue(contrastRatio(Palette.DARK.border, Palette.DARK.surface) >= 2.0)
	}

	@Test
	fun `sparkle mode is pink where it is supposed to show`() {
		assertTrue(isPinkish(Palette.GLAM.surface))
		assertTrue(isPinkish(Palette.GLAM.border))
		assertTrue(isPinkish(Palette.GLAM.link))
		assertFalse("the default theme is not pink", isPinkish(Palette.DARK.surface))
	}

	@Test
	fun `only a shiny theme derives gradient stops`() {
		assertEquals(1, Palette.DARK.tileFill(false).size)
		assertEquals(Palette.DARK.card, Palette.DARK.tileFill(false)[0])
		assertEquals(2, Palette.GLAM.tileFill(true).size)
		assertTrue(
			"the lit end of a surface has to be the lighter one",
			luminanceOf(Palette.GLAM.accentFill()[0]) > luminanceOf(Palette.GLAM.accentFill()[1]),
		)
	}

	@Test
	fun `mixToward keeps alpha and lands on its endpoint`() {
		val translucent = 0x80402010.toInt()
		assertEquals(
			"blending must not quietly make a translucent ripple opaque",
			0x80 shl 24,
			Palette.mixToward(translucent, 0xFFFFFFFF.toInt(), 0.5f) and 0xFF000000.toInt(),
		)
		assertEquals(translucent, Palette.mixToward(translucent, 0xFFFFFFFF.toInt(), 0f))
	}

	/* --- the page --------------------------------------------------------------------- */

	@Test
	fun `the page gets no CSS while the theme is off`() {
		assertEquals("", Glitter.cssFor(false))
	}

	@Test
	fun `the page css repaints the variables the webview reads`() {
		val css = Glitter.cssFor(true)
		for (name in listOf(
			"--vscode-editor-background",
			"--vscode-sideBar-background",
			"--vscode-foreground",
			"--vscode-button-background",
			"--vscode-focusBorder",
		)) {
			assertTrue("the page palette never declares $name", css.contains("$name:"))
		}
		// The colour overrides hang off the marker class, so taking the class off takes the theme off with it.
		assertTrue(css.contains(".${Glitter.GLAM_CLASS}"))
		// …and the page carries no sparkle of its own. That is the native overlay's job (see `syncAmbientGlitter`); a second
		// renderer in here would put CSS dots on top of the real stars, and the two never look alike anyway.
		assertFalse("the page must not grow its own glitter layer", css.contains("::before"))
		assertFalse("the page must not grow its own sheen", css.contains("::after"))
		assertFalse("keyframes belong to whichever layer animates them", css.contains("@keyframes"))
	}

	@Test
	fun `installing the page theme is idempotent and removing it is complete`() {
		val on = Glitter.pageApplyScript(true)
		val off = Glitter.pageApplyScript(false)
		assertTrue(on.contains("'${Glitter.STYLE_ID}'"))
		assertTrue("a second run must reuse the element, not stack another", on.contains("getElementById"))
		assertTrue(on.contains("classList.add('${Glitter.GLAM_CLASS}')"))
		assertTrue(off.contains("removeChild"))
		assertTrue(off.contains("classList.remove('${Glitter.GLAM_CLASS}')"))
		assertFalse("turning it off must not ship the stylesheet again", off.contains("--vscode-editor-background"))
	}

	@Test
	fun `the css reaches the page as one parseable string literal`() {
		val script = Glitter.pageApplyScript(true)
		// The whole CSS goes inside a JS string: a raw newline in there would break the statement at parse time, and the page
		// would sit there unstyled with nothing but a console error to say so.
		assertFalse("a raw newline inside the literal breaks the script", script.contains("\n"))
		assertTrue(script.replace("\\n", "").contains("--vscode-editor-background"))
	}

	@Test
	fun `the document mark runs before any stylesheet exists and is quiet when off`() {
		assertTrue(Glitter.pageMarkScript(true).contains("classList.add('${Glitter.GLAM_CLASS}')"))
		assertEquals("", Glitter.pageMarkScript(false))
	}

	/* --- the particles ---------------------------------------------------------------- */

	private fun field() = SparkField(1080f, 2400f, Random(7)).also { it.seedGlitter() }

	@Test
	fun `a shell throws its full complement of sparks`() {
		val field = field()
		field.bloom(540f, 600f)
		assertEquals(SparkField.SPARKS_PER_SHELL, field.sparks.size)
	}

	@Test
	fun `sparks fade out and the field goes idle`() {
		val field = field()
		field.bloom(540f, 600f)
		// Longer than the longest lifetime, stepped as a frame loop would be.
		repeat(80) { field.advance(32L) }
		assertTrue("sparks outlived their lives: ${field.sparks.size} still moving", field.idle)
	}

	@Test
	fun `nothing happens before the field has a size`() {
		val field = SparkField(0f, 0f, Random(3))
		field.seedGlitter()
		field.bloom(10f, 10f)
		assertTrue("glitter was seeded onto a zero-sized field", field.motes.isEmpty())
		assertTrue(field.sparks.isEmpty())
	}

	@Test
	fun `glitter stays inside the field however long it runs`() {
		val field = field()
		repeat(600) { field.advance(32L) }
		for (mote in field.motes) {
			assertFalse("a fleck went NaN: ${mote.x},${mote.y}", mote.x.isNaN() || mote.y.isNaN())
			assertTrue("x=${mote.x}", mote.x >= -mote.sizePx * 2f && mote.x <= 1080f + mote.sizePx * 2f)
			assertTrue("y=${mote.y}", mote.y >= -mote.sizePx * 5f && mote.y <= 2400f + mote.sizePx * 2f)
		}
	}


	@Test
	fun `a huge gap is one clamped step, not a teleport`() {
		val field = field()
		field.bloom(540f, 600f)
		val before = field.motes.map { it.y }
		// A screen that was backgrounded for a minute arrives with one enormous delta. Unclamped, every fleck would land
		// hundreds of pixels away and the field would need a reload to look right again.
		field.advance(60_000L)
		assertTrue("a minute is longer than any spark lives", field.idle)
		for ((index, mote) in field.motes.withIndex()) {
			if (mote.y < 0f) {
				continue // it wrapped this step, which is the other thing a big delta has to do cleanly
			}
			val moved = kotlin.math.abs(mote.y - before[index])
			assertTrue("a fleck moved $moved px in one clamped step", moved < 12f)
		}
	}


	@Test
	fun `alpha rises then falls across a spark's life`() {
		val spark = Spark(0f, 0f, 0f, 0f, lifeMs = 1000L, color = 0xFFFFFFFF.toInt(), sizePx = 3f)
		spark.ageMs = 0L
		assertEquals(0f, SparkField.alphaOf(spark), 0.001f)
		spark.ageMs = 400L
		assertEquals(1f, SparkField.alphaOf(spark), 0.001f)
		spark.ageMs = 999L
		assertTrue("a dying spark must be nearly out, was ${SparkField.alphaOf(spark)}", SparkField.alphaOf(spark) < 0.05f)
	}

	@Test
	fun `twinkle stays inside its band`() {
		val mote = Mote(0f, 0f, 20f, 10f, 2f, 33f, 0xFFFFFFFF.toInt())
		var lowest = 1f
		repeat(400) { index ->
			val value = SparkField.twinkleOf(mote, index * 17L)
			assertTrue("twinkle was $value", value in 0.26f..1.0f)
			lowest = minOf(lowest, value)
		}
		// The band is only worth having if a star actually goes dark between flashes: a field that oscillates between two
		// bright values reads as a shimmer you stop noticing, which is what the first 0.45 floor did on device.
		assertTrue("the fleck never dimmed below $lowest", lowest < 0.35f)
	}

	@Test
	fun `a flare is a crest, not the norm`() {
		val mote = Mote(0f, 0f, 20f, 10f, 2f, 33f, 0xFFFFFFFF.toInt())
		var flaring = 0
		repeat(400) { index ->
			val flare = SparkField.flareOf(mote, index * 17L)
			assertTrue("flare was $flare", flare in 0f..1f)
			if (flare > 0f) {
				flaring++
			}
		}
		// Some of the time, never most of it: every fleck throwing arms at once is a strobe light, not glitter. The lower
		// bound matters just as much — a flare that can never trigger would leave the view's cross-arms dead code.
		assertTrue("flares covered $flaring of 400 samples", flaring in 1..200)
	}
}

