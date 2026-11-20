package ai.cline.host

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject

/**
 * Runs one shell command on the phone's Termux through its `RUN_COMMAND` service.
 *
 * The contract is read from Termux itself (termux-shared `TermuxConstants`, `RunCommandService`,
 * `ResultSender`) rather than guessed:
 *
 *  - `com.termux.RUN_COMMAND` is a *service* intent (`com.termux.app.RunCommandService`), not a
 *    broadcast, and it needs `com.termux.permission.RUN_COMMAND`, which Termux declares dangerous;
 *  - the executable must be a real file inside Termux, so commands go in as `bash -lc '<script>'`
 *    — there is no "run this string" extra;
 *  - the result comes back through the [PendingIntent] we hand over, as a Bundle under `result`
 *    with `stdout`, `stderr`, `exitCode`, plus the pre-truncation lengths. Termux clips stdout and
 *    stderr to fit a Binder transaction, so those lengths are how we know output was cut — exactly
 *    the `truncated` flag the host's `ShellChannelResponse` wants.
 *
 * A started command cannot be cancelled, so a watchdog settles anything Termux never answers
 * (killed task, revoked permission). Without it the agent would await forever.
 */
class TermuxRunCommandClient(
	private val context: Context,
	private val postToHostThread: (Runnable) -> Unit,
	private val onSettle: (id: String, resultJson: String?, error: String?) -> Unit,
	/** Settles an SFTP request. This client can never satisfy one; it only ever reports why. */
	private val onSettleTransfer: (id: String, resultJson: String?, error: String?) -> Unit =
		{ id, _, error -> onSettle(id, null, error ?: "this build has no sftp transfer route") },
) : CommandClient {
	companion object {
		const val TERMUX_PACKAGE = "com.termux"
		const val RUN_COMMAND_SERVICE = "com.termux.app.RunCommandService"
		const val ACTION_RUN_COMMAND = "com.termux.RUN_COMMAND"
		const val EXTRA_COMMAND_PATH = "com.termux.RUN_COMMAND_PATH"
		const val EXTRA_ARGUMENTS = "com.termux.RUN_COMMAND_ARGUMENTS"
		const val EXTRA_WORKDIR = "com.termux.RUN_COMMAND_WORKDIR"
		const val EXTRA_PENDING_INTENT = "com.termux.RUN_COMMAND_PENDING_INTENT"
		const val PERMISSION_RUN_COMMAND = "com.termux.permission.RUN_COMMAND"

		/**
		 * Run without attaching to Termux's visible terminal session (`TermuxConstants`
		 * `RUN_COMMAND_SERVICE.EXTRA_BACKGROUND`). Without it the command opens Termux's UI on the device and its
		 * terminal trailer — "[Process completed - press Enter]" — arrives inside captured stdout, which every
		 * command would then hand to the model as if it were program output. Background mode is the documented
		 * path for a caller that waits on a PendingIntent result, which is exactly what this client does.
		 */
		const val EXTRA_BACKGROUND = "com.termux.RUN_COMMAND_BACKGROUND"

		/**
		 * What to say when Termux never answers at all. Distinct from a refused or failed command: with no
		 * reply there is nothing to quote, so the message has to name what is usually missing — Termux was
		 * installed but never opened, so its `$PREFIX` (`files/usr`) does not exist yet and there is no shell
		 * to run. Verified on an API 35 emulator: `run-as com.termux ls files` showed only `home`.
		 */
		const val NO_ANSWER_HINT =
			"Termux never answered; is Termux installed, and has it been opened once so it can finish setting up?"

		/**
		 * Termux's policy gate on callers from outside its own process: `allow-external-apps` in
		 * `~/.termux/termux.properties`, default `false`. Granting `com.termux.permission.RUN_COMMAND` does
		 * not open it, and there is no per-app switch in Termux's settings UI — so a refusal that only quotes
		 * Termux's sentence leaves the user with a failing tool call and nowhere to act. Name the command.
		 */
		const val ALLOW_EXTERNAL_APPS_HINT =
			" To allow it, open Termux and run: mkdir -p ~/.termux && echo 'allow-external-apps=true' >> ~/.termux/termux.properties && termux-reload-settings (or restart Termux)."

		/** Termux sometimes answers with nothing but a number — seen as `Error Code: \`150\`` when `$PREFIX` is missing. */
		private val OPAQUE_ERROR_CODE = Regex("^Error Code:\\s*`?\\d+`?$")

		const val OPAQUE_REFUSAL_HINT =
			" Termux refused before running anything. The two usual reasons: Termux has never been opened, so its prefix (files/usr) and bash do not exist yet; or allow-external-apps is false in ~/.termux/termux.properties."

		/** Quote Termux's refusal, and add the fix when it is its external-apps policy or a bare error code. */
		fun describeRefusal(errmsg: String): String {
			val trimmed = errmsg.trim()
			return when {
				trimmed.contains("allow-external-apps") -> errmsg + ALLOW_EXTERNAL_APPS_HINT
				OPAQUE_ERROR_CODE.matches(trimmed) -> errmsg + OPAQUE_REFUSAL_HINT
				else -> errmsg
			}
		}

		// Result bundle keys, read off Termux 0.118.3 (`TermuxConstants.EXTRA_PLUGIN_RESULT_BUNDLE*`) and then
		// confirmed against a live `RunCommandService` log at verbose level, which prints every key it uses:
		// "Result Err Code Key: `err`". The error code key is **`err`**, not `errCode` — reading the wrong key
		// made every refused command look like a successful empty one (exit code absent, stdout empty), which is
		// how a broken Termux setup passed for a working one.
		const val RESULT_BUNDLE = "result"
		const val RESULT_STDOUT = "stdout"
		const val RESULT_STDERR = "stderr"
		const val RESULT_EXIT_CODE = "exitCode"
		const val RESULT_STDOUT_LENGTH = "stdout_original_length"
		const val RESULT_STDERR_LENGTH = "stderr_original_length"
		const val RESULT_ERR_CODE = "err"
		const val RESULT_ERRMSG = "errmsg"

		/**
		 * Termux's success value for [RESULT_ERR_CODE]: termux-shared builds it from `Activity.RESULT_OK`, which
		 * is **-1** in Android (`RESULT_CANCELED` is 0). Testing `err != 0` therefore reads every successful
		 * command as a failure, and with no `errmsg` on a success the message degenerates to "error -1". Nothing
		 * here depends on the number — success is decided by an exit code being present.
		 */
		const val RESULT_ERR_OK = Activity.RESULT_OK

		/** Extra this app puts on its own PendingIntent so the receiver can correlate the reply. */
		const val EXTRA_REQUEST_ID = "ai.cline.host.REQUEST_ID"

		const val BASH_PATH = "/data/data/com.termux/files/usr/bin/bash"
		const val DEFAULT_TIMEOUT_MS = 30_000L

		/** The host already wraps commands in `timeout`; this only catches a missing reply. */
		const val WATCHDOG_SLACK_MS = 15_000L

		/** Quote a string for POSIX shells: `it's` becomes `'it'\''s'`. */
		fun shq(value: String): String = "'" + value.replace("'", "'\\''") + "'"

		/**
		 * Clients created by a screen instead of by the host engine, and the fan-out that reaches them.
		 *
		 * Termux answers exactly one BroadcastReceiver ([TermuxResultReceiver]), which has no way to know whether the
		 * engine or — say — the workspace picker asked for the output, and the picker runs before any engine exists at
		 * all. Broadcasting to every live client is safe because each one owns its own command ids: the issuer removes
		 * the id from `pendingIds` and settles it, everyone else sees an unknown id and returns without touching it.
		 */
		private val screenClients = CopyOnWriteArraySet<TermuxRunCommandClient>()

		fun registerScreenClient(client: TermuxRunCommandClient) {
			screenClients.add(client)
		}

		fun unregisterScreenClient(client: TermuxRunCommandClient) {
			screenClients.remove(client)
		}

		/** Deliver a reply to the screen client that issued it; called for every result, next to the engine's routing. */
		fun routeToScreenClients(requestId: String, bundle: Bundle?) {
			screenClients.forEach { it.onResult(requestId, bundle) }
		}
	}

	private val requestCode = AtomicInteger(1)
	private val mainHandler = Handler(Looper.getMainLooper())
	private val pendingIds = ConcurrentHashMap.newKeySet<String>()
	private val syncSeq = AtomicInteger(1)

	/** A caller parked on [runSync], waiting for the result that arrives on the main thread. */
	private class SyncWaiter {
		val latch = CountDownLatch(1)
		var resultJson: String? = null
		var error: String? = null
	}

	private val syncWaiters = ConcurrentHashMap<String, SyncWaiter>()

	/**
	 * Run a command and wait for its result on the **calling** thread.
	 *
	 * Only ever correct from the host thread, and only because [settle] hands a sync waiter its result directly on
	 * whichever thread Termux answered on (the main thread, via the PendingIntent receiver) instead of posting it to the
	 * host thread that is parked here. The watchdog is posted to the main looper too, so a command that never answers is
	 * still bounded — and this call adds its own [waitMs] ceiling on top, because a caller that cannot await anything
	 * also cannot afford to discover at 15 seconds that Termux is gone.
	 *
	 * @return `resultJson` on success, or `null` with the reason. Never throws.
	 */
	override fun runSync(requestJson: String, waitMs: Long): Pair<String?, String?> {
		val id = "sync-" + syncSeq.getAndIncrement()
		val waiter = SyncWaiter()
		syncWaiters[id] = waiter
		try {
			beginCommand(id, requestJson)
			val answered = try {
				waiter.latch.await(waitMs, TimeUnit.MILLISECONDS)
			} catch (error: InterruptedException) {
				Thread.currentThread().interrupt()
				false
			}
			if (!answered) {
				return null to "Termux did not answer the synchronous command within ${waitMs}ms"
			}
			return waiter.resultJson to waiter.error
		} finally {
			syncWaiters.remove(id)
		}
	}

	fun hasPermission(): Boolean =
		ContextCompat.checkSelfPermission(context, PERMISSION_RUN_COMMAND) == PackageManager.PERMISSION_GRANTED

	fun isTermuxInstalled(): Boolean = try {
		context.packageManager.getPackageInfo(TERMUX_PACKAGE, 0) != null
	} catch (error: PackageManager.NameNotFoundException) {
		false
	}

	/**
	 * What the installed `com.termux` says about itself, or null when there is none.
	 *
	 * Read live, like every other flag here, because it settles a question a screen cannot otherwise answer. When the
	 * Termux on the phone predates what Cline needs, the advice is "install a current build" — and that install can fail
	 * without the installer making itself clear: Android refuses an update whose signing key differs from the installed
	 * package's (the Play build versus the GitHub/F-Droid one), keeps the old app, and says very little. Version plus
	 * timestamp is what the user can compare against, and what tells the card whether anything changed since it last looked.
	 */
	fun installed(): TermuxInstall? = try {
		val info = context.packageManager.getPackageInfo(TERMUX_PACKAGE, 0)
		TermuxInstall(versionName = info.versionName ?: "unknown", lastUpdateAt = info.lastUpdateTime)
	} catch (error: PackageManager.NameNotFoundException) {
		null
	}

	/**
	 * @param requestJson a host `ShellChannelRequest`: `{ command, cwd?, env?, timeoutMs }`.
	 */
	override fun beginCommand(id: String, requestJson: String) {
		if (!hasPermission()) {
			settle(id, null, "Termux RUN_COMMAND permission has not been granted")
			return
		}
		if (!isTermuxInstalled()) {
			settle(id, null, "Termux ($TERMUX_PACKAGE) is not installed")
			return
		}

		val request = try {
			JSONObject(requestJson)
		} catch (error: Exception) {
			settle(id, null, "malformed command request: ${error.message}")
			return
		}

		val command = request.optString("command", "")
		if (command.isEmpty()) {
			settle(id, null, "command request had no command")
			return
		}

		// RUN_COMMAND has no environment extra, so exports go in front of the script.
		val script = buildString {
			request.optJSONObject("env")?.let { env ->
				env.keys().forEach { key ->
					append("export ").append(key).append("=").append(shq(env.optString(key))).append("; ")
				}
			}
			append(command)
		}

		if (!pendingIds.add(id)) {
			settle(id, null, "command id $id is already running")
			return
		}

		try {
			val intent = Intent(ACTION_RUN_COMMAND).setClassName(TERMUX_PACKAGE, RUN_COMMAND_SERVICE)
			intent.putExtra(EXTRA_COMMAND_PATH, BASH_PATH)
			intent.putExtra(EXTRA_ARGUMENTS, arrayOf("-lc", script))
			request.optString("cwd").takeIf { it.isNotEmpty() }?.let { intent.putExtra(EXTRA_WORKDIR, it) }
			intent.putExtra(EXTRA_PENDING_INTENT, resultPendingIntent(id))
			intent.putExtra(EXTRA_BACKGROUND, true)
			ContextCompat.startForegroundService(context, intent)
			armWatchdog(id, request.optLong("timeoutMs", DEFAULT_TIMEOUT_MS.toLong()))
		} catch (error: Exception) {
			pendingIds.remove(id)
			settle(id, null, "could not start the Termux command: ${error.message}")
		}
	}

	private fun resultPendingIntent(id: String): PendingIntent {
		val callback = Intent(context, TermuxResultReceiver::class.java)
		callback.putExtra(EXTRA_REQUEST_ID, id)
		// Mutable on purpose. Termux delivers the result by calling `pendingIntent.send(context, RESULT_OK,
		// resultIntent)` with the `result` bundle on that *fill-in* intent (termux-shared `ResultSender`), and
		// since Android 12 an immutable PendingIntent refuses fill-in extras: our receiver wakes with only its
		// own REQUEST_ID and no result, so every command — including a successful one — comes back empty. The
		// base intent still names this app's non-exported receiver, so what Termux can change is the extras.
		val mutability =
			if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
		return PendingIntent.getBroadcast(
			context,
			requestCode.getAndIncrement(),
			callback,
			PendingIntent.FLAG_UPDATE_CURRENT or mutability,
		)
	}

	private fun armWatchdog(id: String, timeoutMs: Long) {
		val budget = timeoutMs + WATCHDOG_SLACK_MS
		mainHandler.postDelayed({
			if (pendingIds.remove(id)) {
				settle(id, null, "Termux did not answer within ${budget}ms — $NO_ANSWER_HINT")
			}
		}, budget)
	}

	/** Called by [TermuxResultReceiver] on the main thread. */
	fun onResult(id: String, bundle: Bundle?) {
		if (!pendingIds.remove(id)) {
			return
		}
		if (bundle == null) {
			settle(
				id,
				null,
				"Termux answered without a result bundle, so there is no stdout or exit code to report — $NO_ANSWER_HINT",
			)
			return
		}

		// A command that ran has an exit code; a command Termux refused never starts one and instead carries an
		// `errmsg` written for humans (a missing executable, a directory it will not enter, a policy it
		// enforces). Those two facts decide success — not the `err` number, whose "success" value is -1.
		val errmsg = bundle.getString(RESULT_ERRMSG)?.takeIf { it.isNotBlank() }
		val exitCode = if (bundle.containsKey(RESULT_EXIT_CODE)) bundle.getInt(RESULT_EXIT_CODE, -1) else null
		if (exitCode == null || errmsg != null) {
			settle(
				id,
				null,
				"Termux: " + describeRefusal(errmsg ?: "the result had no exit code and no error message (err=${bundle.getInt(RESULT_ERR_CODE, RESULT_ERR_OK)})"),
			)
			return
		}

		val stdout = bundle.getString(RESULT_STDOUT) ?: ""
		val stderr = bundle.getString(RESULT_STDERR) ?: ""
		val payload = JSONObject()
		payload.put("stdout", stdout)
		payload.put("stderr", stderr)
		payload.put("exitCode", exitCode)
		// Termux clips output to fit a Binder transaction and reports the pre-clip length; that is
		// the only way the host learns the tail is missing.
		if (wasClipped(stdout, bundle.getString(RESULT_STDOUT_LENGTH)) ||
			wasClipped(stderr, bundle.getString(RESULT_STDERR_LENGTH))
		) {
			payload.put("truncated", true)
		}
		settle(id, payload.toString(), null)
	}

	private fun wasClipped(value: String, originalLength: String?): Boolean {
		val declared = originalLength?.toIntOrNull() ?: return false
		return declared > value.length
	}

	/**
	 * Forget commands still outstanding.
	 *
	 * There is no service connection to close — results arrive at the app's single [TermuxResultReceiver], which finds
	 * this client through the ids it still owns. Dropping those ids is enough: a late result then matches nothing and is
	 * discarded, and anything parked on [runSync] is released with a reason instead of waiting out its ceiling.
	 */
	override fun dispose() {
		pendingIds.clear()
		syncWaiters.values.forEach { waiter ->
			waiter.error = "the command client was disposed before Termux answered"
			waiter.latch.countDown()
		}
		syncWaiters.clear()
	}

	/**
	 * There is nothing to sftp here, and that has to be an answer rather than silence.
	 *
	 * A Termux workspace's commands reach a remote host through Termux's own `ssh` binary, so the app holds no session to
	 * open a subsystem on. The host reads `unsupported` as "no bulk route", keeps paging bytes through the command channel
	 * exactly as it always did, and — unlike a request that never settled — the turn that asked is not left waiting.
	 */
	override fun beginSftp(id: String, requestJson: String) {
		postToHostThread(
			Runnable {
				onSettleTransfer(
					id,
					sftpErrorJson("unsupported", "this workspace runs its commands through Termux, so the app has no ssh session to transfer over"),
					null,
				)
			},
		)
	}

	private fun settle(id: String, resultJson: String?, error: String?) {
		// A parked caller must be woken here, on the thread that answered. Posting to the host thread instead would
		// queue behind the very call that is waiting for it.
		syncWaiters[id]?.let { waiter ->
			waiter.resultJson = resultJson
			waiter.error = error
			waiter.latch.countDown()
			return
		}
		postToHostThread(Runnable { onSettle(id, resultJson, error) })
	}
}

/**
 * The two facts about an installed Termux that answer "did my update actually land?".
 *
 * `[lastUpdateAt]` is Android's own `PackageInfo.lastUpdateTime`, so it moves the moment an install replaces the package —
 * which is precisely what does not happen when the new APK is signed with a different key.
 */
data class TermuxInstall(val versionName: String, val lastUpdateAt: Long)
