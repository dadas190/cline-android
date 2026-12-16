package ai.cline.host

import android.content.Context
import android.util.Log

/**
 * The colours a native screen paints with.
 *
 * [ScreenUi] held these as `const val`s, which is exactly what made them unchangeable: a compile-time constant is inlined
 * into every call site, so a second theme would have meant threading a palette through five screens and rewriting ninety
 * references. They are one object read through a getter instead — the `ScreenUi.SURFACE` spelling at every call site is
 * untouched, and anything that rebuilds its views picks up whichever theme is current.
 *
 * The roles are roles, not hues: `link` means "the accent a control gets filled with", which happens to be blue by default
 * and hot pink in [GLAM]. That is why Sparkle mode needed no new widgets — the screens were already asking for *an* accent,
 * not for #7FB2FF.
 */
class Palette(
	val surface: Int,
	val card: Int,
	val cardSelected: Int,
	val border: Int,
	val muted: Int,
	val error: Int,
	val ok: Int,
	val link: Int,
	val onAccent: Int,
	val codeSurface: Int,
	val ripple: Int,
	val syntaxKeyword: Int,
	val syntaxString: Int,
	val syntaxComment: Int,
	val syntaxNumber: Int,
	val syntaxAnnotation: Int,
	/**
	 * Whether surfaces get a diagonal light-to-shade fill instead of one flat colour.
	 *
	 * One flag rather than two gradient arrays because every shiny surface is the same trick done to its own base colour:
	 * a raised edge and a sunk one. [tileFill] and [accentFill] derive the stops, so a theme that changes [card] cannot
	 * leave a stale gradient behind.
	 */
	val shine: Boolean = false,
) {

	/** The face of a selectable row: flat by default, lit from the top edge when the theme shines. */
	fun tileFill(selected: Boolean): IntArray {
		val base = if (selected) cardSelected else card
		return if (!shine) intArrayOf(base) else intArrayOf(mixToward(base, WHITE, 0.16f), mixToward(base, BLACK, 0.12f))
	}

	/** The face of the filled button — a bar of light down one diagonal in a shiny theme, flat [link] otherwise. */
	fun accentFill(): IntArray =
		if (!shine) intArrayOf(link) else intArrayOf(mixToward(link, WHITE, 0.42f), mixToward(link, BLACK, 0.16f))

	companion object {

		private const val WHITE = 0xFFFFFFFF.toInt()
		private const val BLACK = 0xFF000000.toInt()

		/**
		 * The dark surface every native screen was built on.
		 *
		 * These are the values [ScreenUi] carried as constants before Sparkle mode existed, and [GlitterTest] holds them
		 * against this object: an accidental edit here silently restyles the whole app rather than the easter egg.
		 */
		val DARK = Palette(
			surface = 0xFF1F1F1F.toInt(),
			card = 0xFF2A2A2A.toInt(),
			cardSelected = 0xFF333333.toInt(),
			border = 0xFF5A5A5A.toInt(),
			muted = 0xFFB0B0B0.toInt(),
			error = 0xFFFF8A80.toInt(),
			ok = 0xFF9ECE9A.toInt(),
			link = 0xFF7FB2FF.toInt(),
			onAccent = 0xFF10243D.toInt(),
			codeSurface = 0xFF161616.toInt(),
			ripple = 0x33FFFFFF.toInt(),
			// The file viewer's editor: five hues chosen to read apart from each other, from plain white text, and
			// from the editor's near-black surface — violet vocabulary, green literals, a recessive blue-grey for
			// comments, amber numbers, cyan sigils. GlitterTest pins all three claims.
			syntaxKeyword = 0xFFC792EA.toInt(),
			syntaxString = 0xFF98C379.toInt(),
			syntaxComment = 0xFF7E8894.toInt(),
			syntaxNumber = 0xFFD19A66.toInt(),
			syntaxAnnotation = 0xFF56B6C2.toInt(),
		)

		/**
		 * Sparkle mode: the same roles, turned girly.
		 *
		 * Deep plum surfaces rather than bubblegum ones, because `Color.WHITE` is written into roughly a dozen call sites
		 * across these screens (headings, tile titles, the command block). A light-pink background would have made every
		 * one of them invisible; a wine-dark one keeps white type at 18:1 while reading unmistakably pink through its
		 * borders, accents and body text. Legibility was checked per role in [GlitterTest], not eyeballed.
		 */
		val GLAM = Palette(
			surface = 0xFF2B0A1E.toInt(),
			card = 0xFF451131.toInt(),
			cardSelected = 0xFF5C1845.toInt(),
			border = 0xFFE06AA8.toInt(),
			muted = 0xFFFFC6E5.toInt(),
			error = 0xFFFF2E63.toInt(),
			ok = 0xFF4FE3A6.toInt(),
			link = 0xFFFFB0DA.toInt(),
			onAccent = 0xFF2B0A1E.toInt(),
			codeSurface = 0xFF240718.toInt(),
			ripple = 0x4DFF9BD0.toInt(),
			// The same five roles turned girly — but with their own hues, not borrowings: `link` and `muted` are
			// nearly the same pale pink in this palette, so a highlighter built from them would render keywords and
			// comments alike. Orchid vocabulary, mint literals, dusty mauve comments, gold numbers, sky sigils.
			syntaxKeyword = 0xFFFF6EC7.toInt(),
			syntaxString = 0xFF63E6A5.toInt(),
			syntaxComment = 0xFFB08CA0.toInt(),
			syntaxNumber = 0xFFFFC46C.toInt(),
			syntaxAnnotation = 0xFF7EDCFF.toInt(),
			shine = true,
		)

		/**
		 * Blend [color] toward [toward] by [amount] (0 keeps it, 1 replaces it), preserving the alpha.
		 *
		 * Per-channel arithmetic rather than `ArgbEvaluator`: this runs while drawing backgrounds, and the result has to be
		 * a stable colour a test can assert on rather than one that depends on an animation frame.
		 */
		fun mixToward(color: Int, toward: Int, amount: Float): Int {
			val t = amount.coerceIn(0f, 1f)
			val alpha = color and 0xFF000000.toInt()
			fun channel(mask: Int) = (((color and mask) ushr Integer.numberOfTrailingZeros(mask)) * (1f - t) +
				((toward and mask) ushr Integer.numberOfTrailingZeros(mask)) * t).toInt() and 0xFF
			return alpha or
				(channel(0xFF0000) shl 16) or
				(channel(0xFF00) shl 8) or
				channel(0xFF)
		}
	}
}

/**
 * Relative luminance of an opaque ARGB colour, per WCAG 2.x.
 *
 * Computed from the ints rather than through `android.graphics.Color`: the unit-test android.jar stubs that class out to
 * zeros, so a contrast check written against it would pass while asserting nothing at all.
 */
fun luminanceOf(color: Int): Double {
	fun channel(shift: Int): Double {
		val s = ((color ushr shift) and 0xFF) / 255.0
		return if (s <= 0.03928) s / 12.92 else Math.pow((s + 0.055) / 1.055, 2.4)
	}
	return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
}

/** Contrast ratio between [foreground] and [background], 1..21. Text wants 4.5, a stroke or glyph wants 3. */
fun contrastRatio(foreground: Int, background: Int): Double {
	val first = luminanceOf(foreground)
	val second = luminanceOf(background)
	return (maxOf(first, second) + 0.05) / (minOf(first, second) + 0.05)
}

/** Whether a colour reads as pink/magenta: red is the strongest channel and green sits below it. */
fun isPinkish(color: Int): Boolean {
	val red = (color shr 16) and 0xFF
	val green = (color shr 8) and 0xFF
	val blue = color and 0xFF
	return red > green && blue > green
}

/**
 * Counts taps that come in a row on one control.
 *
 * The window is the whole point. A bare counter would let ten taps collected across an afternoon — one while scrolling
 * past, three next week — eventually set off fireworks nobody was trying for, and the only way to answer that from the
 * outside is "why did my app turn pink?". So a gap longer than [windowMs] starts a new run rather than extending the old
 * one, which keeps the gesture what it looks like: ten purposeful presses in about two seconds.
 *
 * Kept free of Android so [GlitterTest] can drive a clock instead of an emulator.
 */
class ConsecutiveTaps(
	private val needed: Int = Glitter.TAPS_TO_TRIGGER,
	private val windowMs: Long = Glitter.TAP_WINDOW_MS,
) {

	private var count = 0
	private var lastTapAt: Long? = null

	/** How many presses this run holds, for a caller that wants to show progress toward the secret. */
	val progress: Int get() = count

	/**
	 * Record a press at [nowMs] and say whether it completed a run.
	 *
	 * Completing one resets the tally, so the same gesture on a screen already in Sparkle mode is what turns it back off —
	 * there is no other control for it anywhere, and an easter egg with no way out is a bug report.
	 */
	fun tap(nowMs: Long): Boolean {
		val previous = lastTapAt
		count = if (previous != null && nowMs - previous <= windowMs) count + 1 else 1
		lastTapAt = nowMs
		if (count < needed) {
			return false
		}
		reset()
		return true
	}

	/** Forget the run — a screen that is rebuilt, or a user who walked away and came back. */
	fun reset() {
		count = 0
		lastTapAt = null
	}
}

/**
 * Sparkle mode: the app's secret pink theme, unlocked by tapping the workspace picker's logo ten times in a row.
 *
 * Two halves, deliberately separated. [paletteFor] and [cssFor] are pure functions of a boolean — the native screens read
 * the first through [ScreenUi], and the WebView is handed the second as CSS it can install or remove — so both are covered
 * by [GlitterTest] without a device. The state itself is one volatile flag here, because five Activities and one page all
 * need the same answer and none of them owns it.
 *
 * It persists in SharedPreferences beside [WorkspaceStore]'s choices rather than in the host's JSON files: this has to be
 * readable before a Javet runtime exists (the picker is the first screen on a cold launch, and it is where the egg lives),
 * and the host has no business knowing what colour its host's chrome is.
 */
object Glitter {

	private const val TAG = "ClineSparkle"

	/** How many presses of the logo set the theme off — and how many put the grey back. */
	const val TAPS_TO_TRIGGER = 10

	/** Longest gap between two presses that still counts as one run. See [ConsecutiveTaps]. */
	const val TAP_WINDOW_MS = 2_500L

	private const val PREFS_NAME = "sparkle"
	private const val ENABLED_KEY = "glam"
	/** The `<style>` element [pageApplyScript] owns inside the page. */
	const val STYLE_ID = "cline-sparkle"

	/** The class Sparkle mode puts on `<html>`; every colour rule in [GLAM_CSS] hangs off it. */
	const val GLAM_CLASS = "cline-glam"



	@Volatile
	private var enabled = false

	/** Whether Sparkle mode is on right now. */
	fun isEnabled(): Boolean = enabled

	/** The palette every native screen should paint with. Read through [ScreenUi], not usually directly. */
	val palette: Palette get() = paletteFor(enabled)

	/** Pure half of [palette]: what the theme would be for [on]. Split out so a test can ask without a device. */
	fun paletteFor(on: Boolean): Palette = if (on) Palette.GLAM else Palette.DARK

	/** The CSS to hand the WebView for [on]; empty means "take Sparkle mode off the page". */
	fun cssFor(on: Boolean): String = if (on) GLAM_CSS else ""

	/** The CSS for the current state — see [cssFor]. */
	fun pageCss(): String = cssFor(enabled)

	/**
	 * The script that puts [pageCss] into the WebView, or takes it out again.
	 *
	 * One `<style>` element under a fixed id, so this is safe to run twice: it goes out on every page load and on every
	 * resume, and a second run must update in place rather than stack another copy of ninety rules. Removing the element
	 * rather than emptying it is what makes turning the theme off complete — anything the page inherited from those variable
	 * overrides goes back to `standalone-theme.css` on its own.
	 *
	 * The class rides on `documentElement` rather than `body` because that is where [GLAM_CSS] anchors its rules: one marker
	 * above whatever React mounts inside `#root`, so nothing the page rebuilds can drop the theme out from under us. (It used
	 * to matter for a second reason — the glitter lived here as fixed pseudo-elements — until the sparkle became a native
	 * layer over the window; see [Activity.syncAmbientGlitter].)
	 */
	fun pageApplyScript(enabled: Boolean): String =
		if (enabled) {
			"(function () {" +
				"var d = document; if (!d || !d.documentElement) { return; }" +
				"var el = d.getElementById('$STYLE_ID');" +
				"if (!el) { el = d.createElement('style'); el.id = '$STYLE_ID'; (d.head || d.documentElement).appendChild(el); }" +
				"el.textContent = ${jsonLiteral(GLAM_CSS)};" +
				"d.documentElement.classList.add('$GLAM_CLASS');" +
				"})();"
		} else {
			"(function () {" +
				"var d = document; if (!d || !d.documentElement) { return; }" +
				"var el = d.getElementById('$STYLE_ID');" +
				"if (el && el.parentNode) { el.parentNode.removeChild(el); }" +
				"d.documentElement.classList.remove('$GLAM_CLASS');" +
				"})();"
		}

	/**
	 * Only the part of [pageApplyScript] that can run before the page has any styles: mark the document.
	 *
	 * The full stylesheet cannot go in at document start — there is no `<head>` yet to put it in reliably — but the class
	 * can, and a page that starts unmarked paints one frame of grey plum-white chrome before the load handler lands.
	 */
	fun pageMarkScript(enabled: Boolean): String =
		if (enabled) {
			"if (document.documentElement) { document.documentElement.classList.add('$GLAM_CLASS'); }"
		} else {
			""
		}

	/** [text] as a JavaScript string literal. Hand-rolled rather than `JSONObject.quote`: this runs in a unit test, where that class is stubbed out. */
	private fun jsonLiteral(text: String): String {
		val out = StringBuilder(text.length + 8)
		out.append('"')
		for (ch in text) {
			when (ch) {
				'\\' -> out.append("\\\\")
				'"' -> out.append("\\\"")
				'\n' -> out.append("\\n")
				'\r' -> out.append("\\r")
				'\t' -> out.append("\\t")
				else -> if (ch < ' ') {
					out.append("\\u").append(ch.code.toString(16).padStart(4, '0'))
				} else {
					out.append(ch)
				}
			}
		}
		return out.append('"').toString()
	}


	/** Read the stored choice. Called once from [ClineApplication.onCreate], before any screen draws itself. */
	fun load(context: Context) {
		val stored = try {
			context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(ENABLED_KEY, false)
		} catch (error: Exception) {
			// A prefs file that cannot be read is not worth failing a launch over: the default theme is always available.
			Log.w(TAG, "sparkle preference could not be read: ${error.message}")
			false
		}
		if (stored != enabled) {
			enabled = stored
			Log.i(TAG, if (stored) "sparkle mode restored from the last launch" else "sparkle mode off")
		}
	}

	/**
	 * Flip the theme and remember it. Returns the new state so the caller can say which one happened.
	 *
	 * Persisting is best-effort: if SharedPreferences refuses, these screens still change colour, and losing the choice
	 * across a launch is a far smaller problem than throwing inside a tap handler.
	 */
	fun toggle(context: Context): Boolean {
		enabled = !enabled
		try {
			context.applicationContext
				.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
				.edit()
				.putBoolean(ENABLED_KEY, enabled)
				.apply()
		} catch (error: Exception) {
			Log.w(TAG, "sparkle mode will not survive this launch: ${error.message}")
		}
		Log.i(TAG, if (enabled) "sparkle mode ON — ten more presses of the logo put the grey back" else "sparkle mode OFF")
		return enabled
	}

	/**
	 * The page's share of Sparkle mode.
	 *
	 * The chat is the reused webview, and every colour in it comes from a `--vscode-*` custom property (see
	 * `webview-ui/src/standalone-theme.css`, which supplies Android's values because a standalone host injects none). So the
	 * whole page turns pink by re-declaring those names: no webview change, no rebuilt bundle, and nothing to keep in step
	 * with the shared UI. That rests on one rule of that file — its palette sits inside `@layer cline-standalone-dark`, and
	 * an unlayered declaration always beats a layered one, which is how a themed host is meant to override it.
	 *
	 * Surfaces stay wine-dark for the same reason the native palette does: the page's own type colours come from these
	 * variables, and bubblegum-on-bubblegum would be unreadable rather than cute. Status keeps its meaning (gold warns,
	 * raspberry fails, mint passes) so a failure still looks like one in a pink app.
	 *
	 * The glitter deliberately does *not* live here. It is a native [GlitterView] laid over this window by
	 * [Activity.syncAmbientGlitter] — the same renderer the picker uses — because CSS cannot do what that one does: every fleck
	 * has its own twinkle phase and throws cross-arms as it crests, while a tiled background can only pulse a whole layer at
	 * once. Two renderers of the same idea drifted apart until the chat looked nothing like the screen you turn the theme on
	 * from, so the page supplies colour only and one thing supplies sparkle.
	 */
	private const val GLAM_CSS = """
:root {
	/* Surfaces: wine-dark plum, so type stays readable while everything around it is pink. */
	--vscode-editor-background: #2b0a1e;
	--vscode-sideBar-background: #35081f;
	--vscode-sidebar-background: #35081f;
	--vscode-panel-background: #35081f;
	--vscode-toolbar-background: #35081f;
	--vscode-menu-background: #35081f;
	--vscode-editorWidget-background: #3c0d26;
	--vscode-editor-inactiveSelectionBackground: #4a1034;
	--vscode-textCodeBlock-background: #240718;
	--vscode-textBlockQuote-background: #4a1034;
	--vscode-textPreformat-background: #5c1845;

	/* Ink: bubblegum and pale rose in place of grey. */
	--vscode-foreground: #ffe3f2;
	--vscode-editor-foreground: #ffe3f2;
	--vscode-sideBar-foreground: #ffe3f2;
	--vscode-descriptionForeground: #ffc6e5;
	--vscode-disabledForeground: #d79cbd;
	--vscode-icon-foreground: #ffd1e8;
	--vscode-codicon-foreground: #ffd1e8;
	--vscode-textPreformat-foreground: #fff0f8;
	--vscode-textBlockQuote-foreground: #ffd1e8;

	/* Edges, all of them rose: the chrome reads as trimmed in candy. */
	--vscode-panel-border: #7a2a56;
	--vscode-editor-border: #7a2a56;
	--vscode-editorGroup-border: #ff8fcc33;
	--vscode-editorWidget-border: #93336b;
	--vscode-widget-border: #93336b;
	--vscode-menu-border: #93336b;
	--vscode-textBlockQuote-border: #b04d86;
	--vscode-textSeparator-foreground: #7a2a56;

	/* The accent, everywhere the app fills something in. */
	--vscode-button-background: #ff2d95;
	--vscode-button-foreground: #fff0f8;
	--vscode-button-hoverBackground: #ff5fae;
	--vscode-button-secondaryForeground: #ffd1e8;
	--vscode-button-secondaryHoverBackground: #5c1845;
	--vscode-focusBorder: #ffb0da;
	--vscode-progressBar-background: #ff5fae;
	--vscode-badge-background: #ff2d95;
	--vscode-badge-foreground: #fff0f8;
	--vscode-textLink-foreground: #ff8fcc;
	--vscode-textLink-activeForeground: #ffc0e2;
	--vscode-list-activeSelectionBackground: #ff2d95;
	--vscode-list-activeSelectionForeground: #fff0f8;
	--vscode-list-hoverBackground: #5c1845;
	--vscode-list-inactiveSelectionBackground: #5c1845;
	--vscode-quickInputList-focusBackground: #ff2d95;
	--vscode-quickInputList-focusForeground: #fff0f8;

	/* Inputs. */
	--vscode-input-background: #4a1034;
	--vscode-input-foreground: #fff0f8;
	--vscode-input-border: #b04d86;
	--vscode-input-placeholderForeground: #e39fc7;
	--vscode-dropdown-background: #4a1034;
	--vscode-dropdown-foreground: #fff0f8;
	--vscode-dropdown-border: #b04d86;
	--vscode-settings-dropdownListBorder: #b04d86;
	--vscode-checkbox-background: #4a1034;
	--vscode-checkbox-foreground: #fff0f8;
	--vscode-checkbox-border: #b04d86;


	/* Status keeps its own meaning: gold warns, raspberry fails, mint passes. */
	--vscode-editorWarning-foreground: #ffd166;
	--vscode-inputValidation-warningForeground: #ffd166;
	--vscode-inputValidation-warningBorder: #d1a53a;
	--vscode-editorError-foreground: #ff4d6d;
	--vscode-problemsErrorIcon-foreground: #ff4d6d;
	--vscode-errorForeground: #ff9bb4;
	--vscode-inputValidation-errorForeground: #ff9bb4;
	--vscode-inputValidation-errorBackground: #5c1024;
	--vscode-inputValidation-errorBorder: #ff4d6d;
	--vscode-testing-iconPassed: #4fe3a6;
	--vscode-charts-green: #4fe3a6;
	--vscode-charts-blue: #ff74b8;
	--vscode-terminal-ansiBlue: #ff74b8;
	--vscode-notificationsInfoIcon-foreground: #ffb0da;
}

html.cline-glam,
html.cline-glam body {
	background-color: #2b0a1e !important;
	color-scheme: dark;
}

/*
 * Colour only, on purpose. The sparkle is not in here: it is a native layer over this window, put there by
 * syncAmbientGlitter(), which is how the chat ends up with the same drifting stars and flare pops as the workspace picker
 * rather than an approximation that slowly drifts from it. Growing a second glitter layer inside the page would put both on
 * screen at once — and they have never looked alike.
 */

/* Controls the toolkit draws itself get a candy glow, since their shape already comes from the variables above. */
html.cline-glam vscode-button,
html.cline-glam vscode-text-area,
html.cline-glam vscode-input-box,
html.cline-glam .button-content {
	box-shadow: 0 0 10px rgba(255, 45, 149, 0.45);
}
"""
}

