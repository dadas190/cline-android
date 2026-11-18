package ai.cline.host

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/**
 * Runs one shell command for a screen — the distro list in the picker, the distro and SSH managers — and delivers the
 * answer back on the main thread.
 *
 * [TermuxRunCommandClient.runSync] parks the calling thread until Termux answers. That is correct on the host's Javet
 * thread and an ANR on the UI thread, so every call here goes through a worker first. The client is built with a no-op
 * async handler because these screens never use the asynchronous path: nothing here has a host thread to post back to.
 *
 * One command at a time. These are tap-driven screens, and two overlapping `proot-distro install` runs would fight over
 * the same download cache, so a second request is refused rather than queued — the caller keeps its buttons disabled
 * until [isBusy] clears anyway.
 */
class TermuxUiRunner(context: Context) {

	/** What Termux came back with. [failure] replaces the exit code when the command never ran at all. */
	data class Output(val stdout: String, val stderr: String, val exitCode: Int?, val failure: String?) {
		val ok: Boolean get() = failure == null && exitCode == 0

		/** The most useful thing to show a human about a failed command: Termux writes its diagnostics to stderr. */
		fun detail(): String =
			listOf(failure.orEmpty(), stderr.trim(), stdout.trim())
				.firstOrNull { it.isNotBlank() }
				?.lines()
				?.filter { it.isNotBlank() }
				?.takeLast(MAX_DETAIL_LINES)
				?.joinToString("\n")
				.orEmpty()
	}

	private val appContext = context.applicationContext
	private val mainHandler = Handler(Looper.getMainLooper())
	private val busy = AtomicBoolean(false)

	/**
	 * Created eagerly and registered so [TermuxResultReceiver] can find it — Termux answers one receiver for the whole
	 * app, and nothing else routes a reply to a screen. Released in [dispose].
	 */
	private val client = TermuxRunCommandClient(appContext, { runnable -> runnable.run() }, { _, _, _ -> }).also {
		TermuxRunCommandClient.registerScreenClient(it)
	}

	/** Call from `Activity.onDestroy`: a screen that is gone must not keep answering commands. */
	fun dispose() {
		TermuxRunCommandClient.unregisterScreenClient(client)
	}

	val isBusy: Boolean get() = busy.get()

	/**
	 * Whether a command could run at all. Screens show this as an explanation instead of an empty list: with Termux not
	 * installed or the permission not granted, "no distros installed" would be a lie. See [TermuxRunCommandClient] for
	 * the third gate — `allow-external-apps` in Termux's own settings — which only shows up as a refusal.
	 *
	 * Prefer [Requirements]' split view in screens that gate their controls on it: this answers "can I try", not "what is
	 * missing", and a greyed-out row has to say which of the four gates it hit.
	 */
	fun ready(): Boolean = client.isTermuxInstalled() && client.hasPermission()

	/** Kept apart from [ready] because the two have different fixes — install Termux, or approve Cline in a dialog. */
	val termuxInstalled: Boolean get() = client.isTermuxInstalled()

	/** See [termuxInstalled]. Also the flag to re-read from `onRequestPermissionsResult` after a grant. */
	val permissionGranted: Boolean get() = client.hasPermission()

	/** Runs [script] in Termux's login shell and calls [onDone] on the main thread with whatever came back. */
	fun run(script: String, timeoutMs: Long = DEFAULT_TIMEOUT_MS, onDone: (Output) -> Unit) {
		if (!busy.compareAndSet(false, true)) {
			mainHandler.post { onDone(Output("", "", null, "Another command is still running.")) }
			return
		}
		Thread({
			val output = try {
				val request = JSONObject().put("command", script).put("timeoutMs", timeoutMs).toString()
				// Outlast both Termux's own watchdog (timeout + slack) and this ceiling, or the call returns "no answer"
				// while the command is still going and a later reply has nowhere to go.
				val (resultJson, error) = client.runSync(request, timeoutMs + 2 * TermuxRunCommandClient.WATCHDOG_SLACK_MS)
				when {
					error != null -> Output("", "", null, error)
					resultJson == null -> Output("", "", null, "Termux returned no result")
					else -> parse(resultJson)
				}
			} catch (error: Exception) {
				Output("", "", null, "could not run the command: ${error.message}")
			}
			busy.set(false)
			mainHandler.post { onDone(output) }
		}, "cline-ui-termux").start()
	}

	private fun parse(resultJson: String): Output = try {
		val json = JSONObject(resultJson)
		Output(
			stdout = json.optString("stdout"),
			stderr = json.optString("stderr"),
			exitCode = if (json.has("exitCode")) json.optInt("exitCode") else null,
			failure = null,
		)
	} catch (error: Exception) {
		Output("", "", null, "Termux's result could not be read: ${error.message}")
	}

	companion object {
		const val DEFAULT_TIMEOUT_MS = 30_000L

		/** `proot-distro install` pulls an image over the network; nothing else here needs more than the default. */
		const val INSTALL_TIMEOUT_MS = 20L * 60L * 1000L

		/** Enough of a command's tail to diagnose a failure without filling the screen with a download log. */
		private const val MAX_DETAIL_LINES = 12

		private const val PERMISSION_REQUEST = 4711

		/**
		 * Ask for Termux's RUN_COMMAND permission when we do not have it yet.
		 *
		 * [MainActivity] requests it too, but the picker can be the app's first screen — before any engine exists — and
		 * these screens are reachable from there. Without the grant every command settles immediately with "permission
		 * has not been granted", which reads like a broken feature rather than something the user can fix.
		 */
		fun ensurePermission(activity: Activity) {
			if (ContextCompat.checkSelfPermission(activity, TermuxRunCommandClient.PERMISSION_RUN_COMMAND) !=
				PackageManager.PERMISSION_GRANTED
			) {
				ActivityCompat.requestPermissions(
					activity,
					arrayOf(TermuxRunCommandClient.PERMISSION_RUN_COMMAND),
					PERMISSION_REQUEST,
				)
			}
		}
	}
}
