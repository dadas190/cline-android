package ai.cline.host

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
import android.widget.TextView

/**
 * The handful of widgets the native screens share, in code rather than XML.
 *
 * The app carries no layout files and no Material dependency — [MainActivity] is one WebView, and these screens exist
 * because they have to run before that WebView's host does. Plain appcompat widgets on a dark surface are what fits;
 * centralising them keeps the three screens from each inventing their own shade of grey.
 */
object ScreenUi {
	const val SURFACE = 0xFF1F1F1F.toInt()
	const val MUTED = 0xFFB0B0B0.toInt()
	const val ERROR = 0xFFFF8A80.toInt()
	const val OK = 0xFF9ECE9A.toInt()
	const val LINK = 0xFF7FB2FF.toInt()

	/** The stroke around a boxed control — enough to read as an edge against [SURFACE] without competing with text. */
	const val BORDER = 0xFF5A5A5A.toInt()

	/** A greyed-out row is still readable — it has to explain itself — but plainly not the thing to tap. */
	private const val DISABLED_ALPHA = 0.4f

	/** Slightly lifted from [SURFACE]: the inset note behind a requirement card, and behind a boxed control. */
	const val CARD = 0xFF2A2A2A.toInt()

	/** A translucent highlight over [CARD] — the theme's own ripple is tuned for a light surface. */
	private const val RIPPLE = 0x33FFFFFF.toInt()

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
	 * The small line under a greyed-out option that says what would make it usable.
	 *
	 * A disabled control with no reason next to it reads as a broken app, so every row this screen switches off gets one
	 * of these — and it repeats the reason in terms of the action that fixes it, not the mechanism that failed.
	 */
	fun hint(context: Context, text: String, color: Int = MUTED): TextView = text(context, text, 13f, color).apply {
		setPadding(dp(context, 6), dp(context, 2), 0, dp(context, 8))
	}

	/**
	 * Switch a control out without hiding it.
	 *
	 * The row stays in place and dimmed so the option list does not reshuffle under someone who was reading it, and
	 * `isEnabled` is what stops the click: a disabled View consumes its touches rather than calling the listener, so there
	 * is no second flag to keep in step. Alpha covers the whole subtree, radio button included.
	 */
	fun setEnabled(view: View, enabled: Boolean) {
		view.isEnabled = enabled
		view.alpha = if (enabled) 1f else DISABLED_ALPHA
	}

	/** A boxed group of views: one problem and its fixes read as a unit rather than as loose text on the screen. */
	fun card(context: Context): LinearLayout = LinearLayout(context).apply {
		orientation = LinearLayout.VERTICAL
		setBackgroundColor(CARD)
		setPadding(dp(context, 14), dp(context, 12), dp(context, 14), dp(context, 12))
		layoutParams = LinearLayout.LayoutParams(
			LinearLayout.LayoutParams.MATCH_PARENT,
			LinearLayout.LayoutParams.WRAP_CONTENT,
		).apply { topMargin = dp(context, 10) }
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
			setColor(CARD)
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

	private fun text(context: Context, value: String, size: Float, color: Int, style: Int = Typeface.NORMAL): TextView =
		TextView(context).apply {
			text = value
			setTextColor(color)
			setTypeface(typeface, style)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
		}
}
