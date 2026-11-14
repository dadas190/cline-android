package ai.cline.host

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import java.util.concurrent.ConcurrentHashMap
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
) {
	companion object {
		const val TERMUX_PACKAGE = "com.termux"
		const val RUN_COMMAND_SERVICE = "com.termux.app.RunCommandService"
		const val ACTION_RUN_COMMAND = "com.termux.RUN_COMMAND"
		const val EXTRA_COMMAND_PATH = "com.termux.RUN_COMMAND_PATH"
		const val EXTRA_ARGUMENTS = "com.termux.RUN_COMMAND_ARGUMENTS"
		const val EXTRA_WORKDIR = "com.termux.RUN_COMMAND_WORKDIR"
		const val EXTRA_PENDING_INTENT = "com.termux.RUN_COMMAND_PENDING_INTENT"
		const val PERMISSION_RUN_COMMAND = "com.termux.permission.RUN_COMMAND"

		// Result bundle keys (termux-shared ResultConfig defaults).
		const val RESULT_BUNDLE = "result"
		const val RESULT_STDOUT = "stdout"
		const val RESULT_STDERR = "stderr"
		const val RESULT_EXIT_CODE = "exitCode"
		const val RESULT_STDOUT_LENGTH = "stdout_original_length"
		const val RESULT_STDERR_LENGTH = "stderr_original_length"
		const val RESULT_ERR_CODE = "errCode"
		const val RESULT_ERRMSG = "errmsg"

		/** Extra this app puts on its own PendingIntent so the receiver can correlate the reply. */
		const val EXTRA_REQUEST_ID = "ai.cline.host.REQUEST_ID"

		const val BASH_PATH = "/data/data/com.termux/files/usr/bin/bash"
		const val DEFAULT_TIMEOUT_MS = 30_000L

		/** The host already wraps commands in `timeout`; this only catches a missing reply. */
		const val WATCHDOG_SLACK_MS = 15_000L

		/** Single-quotes a string for POSIX shells: `it's` becomes `'it'\''s'`. */
		fun shq(value: String): String = "'" + value.replace("'", "'\\''") + "'"
	}

	private val requestCode = AtomicInteger(1)
	private val mainHandler = Handler(Looper.getMainLooper())
	private val pendingIds = ConcurrentHashMap.newKeySet<String>()

	fun hasPermission(): Boolean =
		ContextCompat.checkSelfPermission(context, PERMISSION_RUN_COMMAND) == PackageManager.PERMISSION_GRANTED

	fun isTermuxInstalled(): Boolean = try {
		context.packageManager.getPackageInfo(TERMUX_PACKAGE, 0) != null
	} catch (error: PackageManager.NameNotFoundException) {
		false
	}

	/**
	 * @param requestJson a host `ShellChannelRequest`: `{ command, cwd?, env?, timeoutMs }`.
	 */
	fun beginCommand(id: String, requestJson: String) {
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
		return PendingIntent.getBroadcast(
			context,
			requestCode.getAndIncrement(),
			callback,
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
		)
	}

	private fun armWatchdog(id: String, timeoutMs: Long) {
		val budget = timeoutMs + WATCHDOG_SLACK_MS
		mainHandler.postDelayed({
			if (pendingIds.remove(id)) {
				settle(id, null, "Termux did not answer within ${budget}ms")
			}
		}, budget)
	}

	/** Called by [TermuxResultReceiver] on the main thread. */
	fun onResult(id: String, bundle: Bundle?) {
		if (!pendingIds.remove(id)) {
			return
		}
		if (bundle == null) {
			settle(id, null, "Termux returned no result bundle")
			return
		}

		val errCode = bundle.getInt(RESULT_ERR_CODE, 0)
		if (errCode != 0) {
			settle(id, null, bundle.getString(RESULT_ERRMSG) ?: "Termux reported error $errCode")
			return
		}

		val stdout = bundle.getString(RESULT_STDOUT) ?: ""
		val stderr = bundle.getString(RESULT_STDERR) ?: ""
		val payload = JSONObject()
		payload.put("stdout", stdout)
		payload.put("stderr", stderr)
		payload.put("exitCode", bundle.getInt(RESULT_EXIT_CODE, -1))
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

	private fun settle(id: String, resultJson: String?, error: String?) {
		postToHostThread(Runnable { onSettle(id, resultJson, error) })
	}
}
