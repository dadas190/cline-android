package ai.cline.host

import android.content.Context
import android.view.Gravity
import android.widget.FrameLayout
import android.widget.LinearLayout

/**
 * What the screen says when [MainActivity] has stopped rebuilding a dead renderer (see `MAX_RENDERER_REBUILDS`).
 *
 * Giving up silently is the one outcome worse than the crash itself: the WebView keeps its dark background, the chat
 * looks like it never loaded, and there is nothing on screen to explain it or offer a way out. This overlay is that
 * way out — the session itself is fine (the Javet runtime, the transcript and any in-flight turn live in the app
 * process, not in the renderer that died), so the message says so and the button starts the recovery: a fresh page
 * boots against the still-running host and the chat comes back with its state.
 *
 * Built in code from [ScreenUi]'s widgets like every other native screen — no layout files, no Material — and shown
 * over the WebView inside the activity's root container, so it covers the page and nothing else.
 */
class RendererCrashOverlay(context: Context) : FrameLayout(context) {

	/** Invoked when the user taps the recovery button; [MainActivity] resets the rebuild counter and reloads. */
	var onReload: (() -> Unit)? = null

	init {
		setBackgroundColor(ScreenUi.SURFACE)
		val column = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			gravity = Gravity.CENTER_HORIZONTAL
			val pad = ScreenUi.dp(context, 32)
			setPadding(pad, pad, pad, pad)
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				gravity = Gravity.CENTER
			}
		}
		// Spacing works the way the picker's cards do it: a top margin on the view below the gap it belongs to, so
		// the column reads top-down without a spacer view per break.
		column.addView(ScreenUi.statusIcon(context, R.drawable.ic_alert, ScreenUi.ERROR, "", sizeDp = 44))
		column.addView(
			ScreenUi.heading(context, "The chat page keeps crashing").apply {
				setPadding(0, ScreenUi.dp(context, 16), 0, 0)
			},
		)
		column.addView(
			ScreenUi.body(context, BODY_TEXT).apply {
				setPadding(0, ScreenUi.dp(context, 8), 0, 0)
			},
		)
		column.addView(
			ScreenUi.primaryButton(context, "Reload the page") { onReload?.invoke() }.apply {
				(layoutParams as? LinearLayout.LayoutParams)?.topMargin = ScreenUi.dp(context, 24)
			},
		)
		addView(column)
	}

	private companion object {
		/**
		 * Says the three things a person staring at a grey screen needs: what happened, that the work survived, and
		 * that pressing the button is safe to do.
		 */
		const val BODY_TEXT =
			"The page that displays your chat stopped responding, so the app stopped trying to rebuild it on its own. " +
			"Your session is safe — the conversation and anything running keep going on the app side. " +
			"Pressing reload opens a fresh page and restores the chat."
	}
}