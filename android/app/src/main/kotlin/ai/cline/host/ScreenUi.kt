package ai.cline.host

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast

/**
 * The handful of widgets the native screens share, in code rather than XML.
 *
 * The app carries no layout files and no Material dependency — [MainActivity] is one WebView, and these screens exist
 * because they have to run before that WebView's host does. Plain appcompat widgets on a dark surface are what fits;
 * centralising them keeps the three screens from each inventing their own shade of grey.
 */
object ScreenUi {

	/*
	 * The colours below are read through [Glitter] rather than written here as constants, which is what lets Sparkle mode —
	 * ten presses of the picker's logo — recolour every native screen without a single widget being rewritten. They used to be
	 * `const val`s, and that is exactly why they could not change: a compile-time constant is inlined into each of the ninety
	 * call sites, so no later value could ever reach them. Same names, same spelling at every call site, one live source.
	 */

	/** The base surface of a screen. */
	val SURFACE: Int get() = Glitter.palette.surface

	/** Body text and secondary glyphs: readable against [SURFACE], quiet next to a heading. */
	val MUTED: Int get() = Glitter.palette.muted

	/** Something has gone wrong. */
	val ERROR: Int get() = Glitter.palette.error

	/** Something worked, and the "Current" marker on the row it worked for. */
	val OK: Int get() = Glitter.palette.ok

	/** The accent: links, the filled button's face, the edge of the chosen tile. */
	val LINK: Int get() = Glitter.palette.link

	/** The stroke around a boxed control — enough to read as an edge against [SURFACE] without competing with text. */
	val BORDER: Int get() = Glitter.palette.border

	/** A greyed-out row is still readable — it has to explain itself — but plainly not the thing to tap. */
	private const val DISABLED_ALPHA = 0.4f

	/** A selected tile: [CARD] lifted a shade, so the chosen row is visible without reading its border. */
	val CARD_SELECTED: Int get() = Glitter.palette.cardSelected

	/** Slightly lifted from [SURFACE]: the inset note behind a requirement card, and behind a boxed control. */
	val CARD: Int get() = Glitter.palette.card

	/** A translucent highlight over [CARD] — the theme's own ripple is tuned for a light surface. */
	private val RIPPLE: Int get() = Glitter.palette.ripple

	/**
	 * Ink for text sitting on an [LINK]-filled surface — the primary button's label. Dark rather than white, because a
	 * filled accent bar with white type fails contrast at this hue.
	 */
	val ON_ACCENT: Int get() = Glitter.palette.onAccent

	/** A control lifted one step above [CARD]: the code block inside a detail sheet. */
	val CODE_SURFACE: Int get() = Glitter.palette.codeSurface

	/**
	 * The five colours the file viewer's editor paints tokens with — headings take the keyword's and add bold,
	 * which is why there are five getters and not six.
	 *
	 * Their own roles rather than borrowings from [MUTED], [OK] and [LINK]: in the Sparkle palette `link` and
	 * `muted` are nearly the same pale pink, so a highlighter built from borrowed roles would render keywords and
	 * comments in one colour there. [GlitterTest] pins each one's contrast against the editor surface, its
	 * separation from the other four and from plain white text, in both themes.
	 */
	val SYNTAX_KEYWORD: Int get() = Glitter.palette.syntaxKeyword
	val SYNTAX_STRING: Int get() = Glitter.palette.syntaxString
	val SYNTAX_COMMENT: Int get() = Glitter.palette.syntaxComment
	val SYNTAX_NUMBER: Int get() = Glitter.palette.syntaxNumber
	val SYNTAX_ANNOTATION: Int get() = Glitter.palette.syntaxAnnotation

	/**
	 * Fill a shape with a palette's stops: flat for one colour, diagonally lit for two.
	 *
	 * The single place that decides a shiny theme's gradient runs top-left to bottom-right, so a tile, a boxed control and
	 * the primary button all catch their light from the same direction instead of looking like four separate lamps.
	 */
	private fun paintStops(shape: GradientDrawable, stops: IntArray) {
		if (stops.size == 1) {
			shape.setColor(stops[0])
			return
		}
		// `setColors`, not `setColor`: GradientDrawable has no int-array overload of the latter — it takes a colour or a
		// state list, and the multi-stop form is a different method.
		shape.setColors(stops)
		shape.orientation = GradientDrawable.Orientation.TL_BR
	}


	fun dp(context: Context, value: Int): Int = (value * context.resources.displayMetrics.density).toInt()

	/** The big line at the top of a screen. */
	fun heading(context: Context, text: String): TextView = text(context, text, 24f, Color.WHITE, Typeface.BOLD)

	/** A smaller line under a heading that says what the screen is for. */
	fun lede(context: Context, text: String): TextView = text(context, text, 14f, MUTED, Typeface.NORMAL).apply {
		setPadding(0, dp(context, 8), 0, 0)
	}

	/** A group label above a set of options. */
	fun sectionLabel(context: Context, text: String): TextView =
		text(context, text, 14f, Color.WHITE, Typeface.BOLD).apply {
			setPadding(0, dp(context, 26), 0, dp(context, 6))
		}

	fun body(context: Context, text: String): TextView = text(context, text, 14f, MUTED)

	/**
	 * Switch a control out without hiding it.
	 *
	 * The view stays in place and dimmed so the option list does not reshuffle under someone who was reading it, and
	 * `isEnabled` is what stops the click: a disabled View consumes its touches rather than calling the listener, so there
	 * is no second flag to keep in step. Alpha covers the whole subtree.
	 *
	 * Not for the picker's option tiles — those have to keep receiving taps so they can explain themselves, and dim the
	 * text column alone instead (`DISABLED_TEXT_ALPHA` in `WorkspaceSelectorActivity`).
	 */
	fun setEnabled(view: View, enabled: Boolean) {
		view.isEnabled = enabled
		view.alpha = if (enabled) 1f else DISABLED_ALPHA
	}

	/**
	 * The shape of a boxed control: filled with [CARD], edged in [BORDER], and rippled to its own corners rather than to
	 * the rectangle around it.
	 *
	 * Both boxed controls the app draws — the picker's Browse button and [backButton] — take their outline from here, so
	 * a change to the corner radius or the stroke lands on every one of them at once.
	 */
	fun boxedSurface(context: Context, radiusDp: Int = 10): Drawable {
		val box = GradientDrawable().apply {
			paintStops(this, Glitter.palette.tileFill(false))
			cornerRadius = dp(context, radiusDp).toFloat()
			setStroke(dp(context, 1), BORDER)
		}
		return RippleDrawable(ColorStateList.valueOf(RIPPLE), box, box)
	}

	/** A flat, link-coloured button — used for "Manage …" actions that leave the screen. */
	fun linkButton(context: Context, text: String, onClick: () -> Unit): Button =
		Button(context).apply {
			this.text = text
			isAllCaps = false
			background = null
			gravity = Gravity.START
			setTextColor(LINK)
			setOnClickListener { onClick() }
		}

	/**
	 * The compact action at the end of a group header — *Add*, *Manage*.
	 *
	 * A full-height `Button` in a header row costs 48dp of vertical space per group and made the picker read as a stack of
	 * toolbars, so this keeps the words but drops the box: link-coloured text with its own horizontal padding, still a real
	 * Button so the touch target and the focus order stay platform-native.
	 */
	fun headerAction(context: Context, text: String, onClick: () -> Unit): Button =
		Button(context).apply {
			this.text = text
			isAllCaps = false
			background = null
			minWidth = 0
			minHeight = 0
			setPadding(dp(context, 10), dp(context, 4), dp(context, 4), dp(context, 4))
			setTextColor(LINK)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.WRAP_CONTENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			)
			setOnClickListener { onClick() }
		}

	/** A 1dp rule. Used to separate a sticky footer from scrolling content without a second surface colour. */
	fun hairline(context: Context, color: Int = BORDER): View =
		View(context).apply {
			setBackgroundColor(color)
			layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(context, 1))
		}

	/**
	 * The background of a list row in the file screens: ripple only, no fill and no edge.
	 *
	 * A filled tile per row would turn a folder of a hundred entries into a hundred boxes; these screens list on the
	 * plain surface and let the touch alone say "this row is alive". [boxedSurface] stays for the controls that are
	 * controls, and [tileBackground] for the rows that can be *chosen* — this one is only ever tapped through.
	 */
	fun rowRipple(context: Context): Drawable =
		RippleDrawable(ColorStateList.valueOf(RIPPLE), null, null)

	/**
	 * The arrow that leaves a sub-screen back to the workspace picker.
	 *
	 * Icon-only on purpose: it sits above a heading that already names the screen, and three copies of "Back to workspace
	 * picker" would be noise — so [setContentDescription] carries the words instead, for TalkBack and for anything driving
	 * the screens from outside. Padding brings the touch target to 48dp, because a tap should not have to find a 24dp
	 * glyph; it takes the same outlined surface as the picker's Browse button so the two read as one family.
	 */
	fun backButton(context: Context, onBack: () -> Unit): ImageView =
		ImageView(context).apply {
			setImageResource(R.drawable.ic_arrow_back)
			imageTintList = ColorStateList.valueOf(LINK)
			contentDescription = "Back to workspace picker"
			isClickable = true
			isFocusable = true
			scaleType = ImageView.ScaleType.CENTER_INSIDE
			background = boxedSurface(context, 12)
			setPadding(dp(context, 12), dp(context, 12), dp(context, 12), dp(context, 12))
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.WRAP_CONTENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply { bottomMargin = dp(context, 16) }
			setOnClickListener { onBack() }
		}

	/**
	 * The shape of a raised panel: filled, edged, and *not* rippled.
	 *
	 * [boxedSurface] is for things you tap; this is for things that hold other things — a detail sheet, the code block in
	 * one — where a ripple would read as a control and the stroke alone is enough of an edge. Pass `0x00000000` for no
	 * stroke.
	 */
	fun roundedSurface(context: Context, radiusDp: Int, fill: Int, stroke: Int): Drawable =
		GradientDrawable().apply {
			setColor(fill)
			cornerRadius = dp(context, radiusDp).toFloat()
			setStroke(dp(context, 1), stroke)
		}

	/**
	 * The background of a selectable row: a bordered tile whose edge turns to the accent when it is the chosen one.
	 *
	 * Selection comes in as an argument rather than a `state_selected` entry in a state list because these rows are
	 * rebuilt wholesale whenever a probe answers (`WorkspaceSelectorActivity.renderOptions`) — the caller already knows
	 * which row is selected and re-applies this on every rebuild either way.
	 */
	fun tileBackground(context: Context, selected: Boolean): Drawable {
		val box = GradientDrawable().apply {
			paintStops(this, Glitter.palette.tileFill(selected))
			cornerRadius = dp(context, 12).toFloat()
			// Two strokes of the accent against one of the border colour: the chosen row has to read as chosen from
			// across the room, and a single line in a near-mid grey does not survive that.
			setStroke(dp(context, if (selected) 2 else 1), if (selected) LINK else BORDER)
		}
		return RippleDrawable(ColorStateList.valueOf(RIPPLE), box, box)
	}

	/**
	 * A borderless icon with a real touch target and the words for TalkBack.
	 *
	 * Padding, not glyph size, makes it tappable — the glyphs draw at ~20dp and a tap should never have to find that
	 * square. Every one carries a content description because the picture cannot say *"this row is greyed out because
	 * Termux was never opened"*; the sheet it opens can, so the description says what the tap will give.
	 */
	fun iconButton(
		context: Context,
		icon: Int,
		description: String,
		tint: Int = LINK,
		glyphDp: Int = 20,
		targetDp: Int = 44,
		onClick: (View) -> Unit,
	): ImageView =
		ImageView(context).apply {
			setImageResource(icon)
			imageTintList = ColorStateList.valueOf(tint)
			contentDescription = description
			scaleType = ImageView.ScaleType.CENTER_INSIDE
			isClickable = true
			isFocusable = true
			background = roundedSurface(context, 8, RIPPLE, 0x00000000)
			val side = dp(context, targetDp)
			layoutParams = LinearLayout.LayoutParams(side, side)
			// The glyph is centred by padding rather than by layout gravity, so it stays optically in the middle of a
			// square target instead of drifting toward the start edge of a wider box.
			val inset = (side - dp(context, glyphDp)) / 2
			setPadding(inset, inset, inset, inset)
			// The view itself comes back to the caller: a detail sheet needs the glyph it was opened from to anchor to.
			setOnClickListener { view -> onClick(view) }
		}

	/** A status glyph the user reads but does not tap — a tick for "this server took our key", and nothing else. */
	fun statusIcon(context: Context, icon: Int, tint: Int, description: String, sizeDp: Int = 20): ImageView =
		ImageView(context).apply {
			setImageResource(icon)
			imageTintList = ColorStateList.valueOf(tint)
			contentDescription = description
			scaleType = ImageView.ScaleType.CENTER_INSIDE
			layoutParams = LinearLayout.LayoutParams(dp(context, sizeDp), dp(context, sizeDp))
		}

	/** The small indeterminate spinner a group header shows while its own probe is in flight. */
	fun spinner(context: Context, tint: Int = MUTED, sizeDp: Int = 18): ProgressBar =
		ProgressBar(context, null, android.R.attr.progressBarStyleSmall).apply {
			indeterminateTintList = ColorStateList.valueOf(tint)
			isIndeterminate = true
			layoutParams = LinearLayout.LayoutParams(dp(context, sizeDp), dp(context, sizeDp))
		}

	fun field(context: Context, hint: String, inputType: Int = InputType.TYPE_CLASS_TEXT): EditText =
		EditText(context).apply {
			this.hint = hint
			setHintTextColor(MUTED)
			setTextColor(Color.WHITE)
			isSingleLine = true
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
			// Last on purpose. `setSingleLine` clears the transformation method, and the password field's masking *is*
			// its transformation — assigning the input type before it left the SSH password typed on screen in plain
			// text on a device. Anything that touches single-line/multiline state has to come before the input type.
			this.inputType = inputType
		}

	/**
	 * The one filled button on a screen.
	 *
	 * Everything else here is text on a dark surface, so the action that ends the screen — *Use this workspace*, *Copy and
	 * open Termux* — has to be the loudest thing in it. A platform `Button` on `Theme.AppCompat` renders as a grey raised
	 * slab beside these custom surfaces, which is most of why the old picker looked assembled from two kits.
	 *
	 * The subclass exists for one reason: a drawable of our own has no `state_enabled=false` variant, so a button that
	 * cannot be used rendered exactly as loud as one that can — the picker's *Use this workspace* stayed bright blue while
	 * the phone group was switched off. Dimming on `setEnabled` means every caller gets it without having to remember to.
	 */
	fun primaryButton(context: Context, label: String, onClick: () -> Unit): Button =
		object : Button(context) {
			override fun setEnabled(enabled: Boolean) {
				super.setEnabled(enabled)
				alpha = if (enabled) 1f else DISABLED_ALPHA
			}
		}.apply {
			text = label
			isAllCaps = false
			setTextColor(ON_ACCENT)
			typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
			background = GradientDrawable().apply {
				paintStops(this, Glitter.palette.accentFill())
				cornerRadius = dp(context, 12).toFloat()
			}
			// The platform's state-list animator lifts a button on press by animating elevation; against a flat drawable
			// of our own that reads as the label sliding off its own shadow.
			stateListAnimator = null
			minHeight = dp(context, 52)
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			)
			setOnClickListener { onClick() }
		}

	/**
	 * One unmet requirement as a pill: glyph, one-line summary, chevron. The full sentence, the command and the fix
	 * buttons live in [DetailSheet].
	 *
	 * A chip is on screen for exactly as long as its problem is — that something is wrong is never hidden, only shortened
	 * to what fits one line — because a pill costs one row where the card it replaces cost six, and six rows pushed the
	 * workspaces that do work below the fold.
	 */
	fun issueChip(context: Context, icon: Int, tone: Int, label: String, onClick: (View) -> Unit): LinearLayout {
		val chip = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			isClickable = true
			isFocusable = true
			background = roundedSurface(context, 999, CARD, BORDER)
			setPadding(dp(context, 12), dp(context, 9), dp(context, 8), dp(context, 9))
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply { topMargin = dp(context, 8) }
			setOnClickListener { view -> onClick(view) }
		}
		chip.addView(statusIcon(context, icon, tone, "", sizeDp = 18))
		chip.addView(
			body(context, label).apply {
				setTextColor(tone)
				maxLines = 1
				ellipsize = android.text.TextUtils.TruncateAt.END
				setPadding(dp(context, 8), 0, 0, 0)
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		chip.addView(statusIcon(context, R.drawable.ic_chevron_right, LINK, "", sizeDp = 18))
		// The summary alone is not enough for TalkBack: say what the tap gives.
		chip.contentDescription = "$label — double-tap for what to do about it"
		return chip
	}

	/** Put [value] on the clipboard and say so out loud; a silent copy reads as a button that did nothing. */
	fun copyToClipboard(context: Context, value: String, label: String = "Command") {
		val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
		if (clipboard == null) {
			Toast.makeText(context, value, Toast.LENGTH_LONG).show()
			return
		}
		clipboard.setPrimaryClip(ClipData.newPlainText(label, value))
		Toast.makeText(context, "$label copied.", Toast.LENGTH_SHORT).show()
	}

	private fun text(context: Context, value: String, size: Float, color: Int, style: Int = Typeface.NORMAL): TextView =
		TextView(context).apply {
			text = value
			setTextColor(color)
			setTypeface(typeface, style)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
		}
}
