package ai.cline.host

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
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
	private val launchSeq = AtomicInteger(1)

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

	/** What the installed Termux reports about itself; null when there is none. See [TermuxRunCommandClient.installed]. */
	val install: TermuxInstall? get() = client.installed()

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

	/**
	 * Start [script] in Termux and never wait for its answer: an interactive shell that dials a loopback
	 * socket back ([SocketShell]) runs until the tab closes it — the opposite of everything [run] is for.
	 * The one-at-a-time gate stays out of it, because nothing here is waiting on an answer, and Termux's
	 * own gates (installed, permission, external apps) answer on the result PendingIntent where nobody
	 * listens: a refusal surfaces the way it should — as the dial-in never arriving. Returns false only
	 * when Termux cannot be asked at all.
	 */
	fun launch(script: String): Boolean {
		if (!ready()) return false
		val id = "shell-launch-" + launchSeq.getAndIncrement()
		val request = JSONObject().put("command", script).put("timeoutMs", LAUNCH_TIMEOUT_MS).toString()
		return runCatching { client.beginCommand(id, request) }.isSuccess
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

		/** A launch's answer never arrives — the shell outlives every watchdog — so this only bounds how
		 *  long the pending id lingers before it is settled, invisibly, and forgotten. */
		private const val LAUNCH_TIMEOUT_MS = 60_000L

		/** Enough of a command's tail to diagnose a failure without filling the screen with a download log. */
		private const val MAX_DETAIL_LINES = 12

		// Nothing here installs anything: [Fix.COPY_COMMAND] hands `pkg install` and `proot-distro install` to the user
		// to run in Termux, so no screen waits on a multi-minute download and no long timeout is needed. Asking Android
		// for the grant lives in [RunCommandPermission], which both this app's Activities share: the request can be
		// answered without any dialog, and two screens asking each other is one of the ways that happens.
	}
}
