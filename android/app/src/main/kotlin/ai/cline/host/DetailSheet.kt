package ai.cline.host

import android.animation.ArgbEvaluator
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import kotlin.math.min

/** One button inside a [DetailSheet]. The sheet closes itself before the action runs. */
data class SheetAction(val label: String, val run: () -> Unit)

/**
 * The popup that holds what a glyph stood for.
 *
 * These screens used to say their problems inline: a requirement card was a bold title, a six-line paragraph, the command
 * to paste and up to three stacked buttons — permanently on screen, in the space the workspaces the user came to choose
 * should occupy. So the long text moved here, and what stays visible is one line and an icon ([ScreenUi.issueChip]).
 * That is a trade, not a free win: details behind a tap are details someone may never tap. It holds up because the *fact*
 * of a blocker never moves into the sheet — only its explanation does — and because a row a blocker disables opens this
 * same sheet when tapped, so the dead end is itself the way out.
 *
 * A popup rather than an inline expander for one structural reason: these screens rebuild their whole option list
 * whenever a probe answers (`WorkspaceSelectorActivity.renderOptions`), including on the two-second poll that runs only
 * while a blocker is showing. An expanding panel would reshuffle under someone mid-sentence; a sheet floats above the
 * churn, and the screen defers its repaints until the sheet closes.
 */
object DetailSheet {

	/** The sheet never eats the screen: two thirds of its height, so the row that opened it stays visible beside it. */
	private const val MAX_HEIGHT_FRACTION = 0.66f

	/** One border-colour sweep per pass; three passes with REVERSE settle on the accent. */
	private const val PULSE_MS = 240L

	/**
	 * Open a sheet against [anchor] — below it when there is room, above when the anchor sits near the bottom edge.
	 *
	 * The returned window belongs to the caller and must be dismissed on `onPause`: a popup whose Activity window has gone
	 * throws rather than vanishing quietly. Pass [onDismiss] to learn when it went away by itself (outside tap, Back),
	 * which is how a screen that deferred its repaints catches up.
	 */
	fun show(
		anchor: View,
		title: String,
		body: String,
		icon: Int = R.drawable.ic_info,
		tone: Int = ScreenUi.LINK,
		code: String? = null,
		actions: List<SheetAction> = emptyList(),
		onDismiss: () -> Unit = {},
	): PopupWindow {
		val context = anchor.context
		val margin = ScreenUi.dp(context, 10)
		val windowWidth = anchor.rootView.width.takeIf { it > 0 } ?: context.resources.displayMetrics.widthPixels
		val width = min(windowWidth - 2 * margin, ScreenUi.dp(context, 420))
		val windowHeight = anchor.rootView.height.takeIf { it > 0 } ?: context.resources.displayMetrics.heightPixels
		val maxHeight = (windowHeight * MAX_HEIGHT_FRACTION).toInt()

		val panel = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			background = ScreenUi.roundedSurface(context, 14, ScreenUi.CARD, ScreenUi.BORDER)
			setPadding(
				ScreenUi.dp(context, 16),
				ScreenUi.dp(context, 14),
				ScreenUi.dp(context, 16),
				ScreenUi.dp(context, 10),
			)
		}

		val header = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
		}
		header.addView(ScreenUi.statusIcon(context, icon, tone, "", sizeDp = 20))
		header.addView(
			TextView(context).apply {
				text = title
				setTextColor(Color.WHITE)
				setTypeface(typeface, android.graphics.Typeface.BOLD)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
				setPadding(ScreenUi.dp(context, 8), 0, 0, 0)
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		panel.addView(header)

		if (body.isNotBlank()) {
			panel.addView(
				TextView(context).apply {
					text = body
					setTextColor(ScreenUi.MUTED)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
					// Selectable so a sentence can be carried to someone else: these are the instructions people paste
					// into a chat when they ask for help with Termux.
					setTextIsSelectable(true)
					setPadding(0, ScreenUi.dp(context, 8), 0, 0)
				},
			)
		}

		code?.takeIf { it.isNotBlank() }?.let { command -> panel.addView(commandBlock(context, command)) }

		// Built here, wired below: a fix button has to close the sheet before it leaves the app, and the window does not
		// exist until everything above it has been measured — so their listeners go on once it does.
		val actionButtons = mutableListOf<Pair<Button, SheetAction>>()
		if (actions.isNotEmpty()) {
			val stack = LinearLayout(context).apply {
				orientation = LinearLayout.VERTICAL
				setPadding(0, ScreenUi.dp(context, 6), 0, 0)
			}
			for (action in actions) {
				val button = Button(context).apply {
					text = action.label
					isAllCaps = false
					background = null
					gravity = Gravity.START
					setTextColor(ScreenUi.LINK)
				}
				stack.addView(button)
				actionButtons.add(button to action)
			}
			panel.addView(stack)
		}

		val scroll = BoundedScrollView(context, maxHeight).apply {
			addView(panel)
			isVerticalScrollBarEnabled = true
		}

		// Measured before it is shown so the placement below decides with the real height: showing first and correcting
		// afterwards visibly jumps the sheet, which reads like a bug on a screen already full of warnings.
		scroll.measure(
			View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
			View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
		)
		val height = min(maxOf(scroll.measuredHeight, ScreenUi.dp(context, 120)), maxHeight)

		val sheet = PopupWindow(scroll, width, height, true).apply {
			isOutsideTouchable = true
			isFocusable = true // Back dismisses it, and text selection inside needs the focus.
			// Transparent on purpose: a popup draws its shadow from its background drawable, and handing it our rounded one
			// produces a rectangular halo around the corners. The stroke is the edge here.
			setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
			setOnDismissListener { onDismiss() }
			position(anchor, this, width, height, margin)
		}
		for ((button, action) in actionButtons) {
			button.setOnClickListener {
				// Close first: most of these leave the app — Termux, Settings, a browser — and a sheet left floating over the
				// returning screen reads as a second problem.
				sheet.dismiss()
				action.run()
			}
		}
		return sheet
	}

	/** Close [sheet] if there is one. Screens call this before they rebuild anything. */
	fun dismiss(sheet: PopupWindow?) {
		sheet?.takeIf { it.isShowing }?.dismiss()
	}

	/**
	 * The command as it will be copied — monospaced, horizontally scrollable, selectable, with a copy control beside it.
	 *
	 * `Requirements` documents that a handed-over command has to be readable before it is pasted; the distro screen used
	 * to copy silently. Displayed string and copied string must be the same value, or the preview is theatre — which is
	 * why callers hand this the exact text they will put on the clipboard rather than a description of it.
	 */
	private fun commandBlock(context: Context, command: String): View {
		val row = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			setPadding(0, ScreenUi.dp(context, 10), 0, 0)
		}
		row.addView(
			HorizontalScrollView(context).apply {
				isHorizontalScrollBarEnabled = true
				background = ScreenUi.roundedSurface(context, 8, ScreenUi.CODE_SURFACE, ScreenUi.BORDER)
				addView(
					TextView(context).apply {
						text = command
						setTextColor(Color.WHITE)
						typeface = android.graphics.Typeface.MONOSPACE
						setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
						setTextIsSelectable(true)
						setPadding(
							ScreenUi.dp(context, 10),
							ScreenUi.dp(context, 8),
							ScreenUi.dp(context, 10),
							ScreenUi.dp(context, 8),
						)
					},
				)
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		// Muted, not accent: this copies only. The sheet's own button is the one that also opens Termux, and two loud
		// controls doing nearly the same thing is how someone copies without meaning to leave.
		row.addView(
			ScreenUi.iconButton(context, R.drawable.ic_copy, "Copy the command", tint = ScreenUi.MUTED) { _ ->
				ScreenUi.copyToClipboard(context, command)
			},
			LinearLayout.LayoutParams(ScreenUi.dp(context, 44), ScreenUi.dp(context, 44)).apply {
				leftMargin = ScreenUi.dp(context, 4)
			},
		)
		return row
	}

	/**
	 * Place [popup] against [anchor]: below when there is room, above when the anchor sits near the bottom edge, hugging
	 * the bottom otherwise — the sheet scrolls, so being short of room costs a thumb movement and nothing else.
	 */
	private fun position(anchor: View, popup: PopupWindow, width: Int, height: Int, margin: Int) {
		val context = anchor.context
		val windowWidth = anchor.rootView.width.takeIf { it > 0 } ?: context.resources.displayMetrics.widthPixels
		val windowHeight = anchor.rootView.height.takeIf { it > 0 } ?: context.resources.displayMetrics.heightPixels
		val at = IntArray(2)
		anchor.getLocationInWindow(at)
		val gap = ScreenUi.dp(context, 6)
		val x = at[0].coerceAtMost(windowWidth - margin - width).coerceAtLeast(margin)
		val roomBelow = windowHeight - (at[1] + anchor.height) - margin - gap
		val y = when {
			roomBelow >= height -> at[1] + anchor.height + gap
			at[1] - margin - gap >= height -> at[1] - gap - height
			else -> (windowHeight - margin - height).coerceAtLeast(margin)
		}
		popup.showAtLocation(anchor, Gravity.TOP or Gravity.START, x, y)
	}

	/**
	 * Bring [target] into view inside [scroll] and mark it as the thing that just appeared.
	 *
	 * Two things this has to get right, both of which bit the first cut of the distro screen:
	 *
	 *  - The scroll happens in a `post`, because a panel flipped from `GONE` to `VISIBLE` still measures at the top of its
	 *    parent until layout runs — scrolling beside the visibility change aims somewhere near y=0 and visibly does nothing.
	 *  - The offset is converted through window coordinates rather than read from `View.top`, which is relative to the
	 *    *immediate* parent. These panels sit under another layer of layout, so the raw value is short by exactly that
	 *    wrapper's offset.
	 */
	fun revealAndEmphasize(scroll: ScrollView, content: View, target: View) {
		target.post {
			if (!target.isShown) {
				return@post
			}
			val context = target.context
			val targetAt = IntArray(2)
			target.getLocationInWindow(targetAt)
			val contentAt = IntArray(2)
			content.getLocationInWindow(contentAt)
			val scrollAt = IntArray(2)
			scroll.getLocationInWindow(scrollAt)
			val viewportTop = scrollAt[1] + scroll.paddingTop
			val viewportBottom = scrollAt[1] + scroll.height - scroll.paddingBottom
			if (targetAt[1] < viewportTop || targetAt[1] + target.height > viewportBottom) {
				val offsetInContent = targetAt[1] - contentAt[1]
				scroll.smoothScrollTo(0, (offsetInContent - ScreenUi.dp(context, 12)).coerceAtLeast(0))
			}
			emphasize(target)
		}
	}

	/**
	 * Pulse [target]'s border to the accent and leave it there.
	 *
	 * Settling matters more than pulsing: this marks *"the panel holding what you just chose"*, and a highlight that fades
	 * back to grey marks nothing two seconds later. The system's animation-scale switch is honoured — at zero, the state is
	 * applied without the sweep rather than skipped, because the marker carries information and the motion does not.
	 */
	fun emphasize(target: View) {
		val context = target.context
		val shape = gradientOf(target.background) ?: return
		val stroke = ScreenUi.dp(context, 2)
		if (Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f) {
			shape.setStroke(stroke, ScreenUi.LINK)
			return
		}
		ValueAnimator.ofObject(ArgbEvaluator(), ScreenUi.BORDER, ScreenUi.LINK).apply {
			duration = PULSE_MS
			// Three passes with REVERSE end on the accent (border → accent → border → accent). Any other count settles
			// back to plain grey, which would leave nothing pointing at the command that is about to be copied.
			repeatCount = 2
			repeatMode = ValueAnimator.REVERSE
			addUpdateListener { shape.setStroke(stroke, it.animatedValue as Int) }
			start()
		}
	}

	/** The shape inside a background, through the ripple wrapper [ScreenUi.tileBackground] puts around it. */
	private fun gradientOf(background: Drawable?): GradientDrawable? = when (background) {
		is GradientDrawable -> background
		// Layer 0 of a `RippleDrawable` built with (hotspot, content, mask) is the content we gave it.
		is RippleDrawable -> background.getDrawable(0) as? GradientDrawable
		else -> null
	}

	/** A ScrollView that caps itself, so a wrapped-height [PopupWindow] cannot run off the screen. Internal so the Changes page's branch sheet rides the same cap. */
	internal class BoundedScrollView(context: Context, private val maxHeight: Int) : ScrollView(context) {

		override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
			super.onMeasure(widthMeasureSpec, View.MeasureSpec.makeMeasureSpec(maxHeight, View.MeasureSpec.AT_MOST))
		}
	}
}
