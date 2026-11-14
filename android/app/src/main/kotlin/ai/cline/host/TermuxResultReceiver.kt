package ai.cline.host

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle

/**
 * Receives the [android.app.PendingIntent] result Termux sends back for each `RUN_COMMAND`.
 *
 * The receiver is not exported: the PendingIntent is created by this app and only this app can send
 * it. Everything here stays on the main thread and hands off immediately — correlating a reply with
 * a JavaScript promise must happen on the host thread, not here.
 */
class TermuxResultReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) {
		val requestId = intent.getStringExtra(TermuxRunCommandClient.EXTRA_REQUEST_ID) ?: return
		ClineHostEngine.routeTermuxResult(
			requestId,
			intent.getBundleExtra(TermuxRunCommandClient.RESULT_BUNDLE),
		)
	}
}
