package ai.cline.host

import android.content.Context
import android.util.Log
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Delivers one command the host runtime composed, and settles it as JSON.
 *
 * The JS side does not know or care where its script runs: it hands `{ command, cwd?, env?, timeoutMs }` across the
 * bridge and later reads back `{ stdout, stderr, exitCode, truncated? }`. Two things satisfy that — Termux's
 * `RUN_COMMAND` service ([TermuxRunCommandClient]) and this app's own SSH client ([NativeSshCommandClient]) — and the
 * engine picks one at boot from the workspace target, so an agent working on a remote project never asks Termux for
 * anything.
 */
interface CommandClient {
	/** Start [command] and answer through the settle callback when it finishes or its budget runs out. */
	fun beginCommand(id: String, requestJson: String)

	/**
	 * Start [command] and wait for it, capped at [waitMs].
	 *
	 * The caller is the V8 host thread parked inside a synchronous `node:fs` call, so this must always return within the
	 * ceiling — a target that never answers has to degrade into "this path is not readable", not a frozen UI.
	 */
	fun runSync(requestJson: String, waitMs: Long): Pair<String?, String?>

	/** Release whatever the delivery holds (receiver, threads). Idempotent. */
	fun dispose()
}

/**
 * A [CommandClient] that runs on a remote host through [NativeSsh].
 *
 * Same contract as Termux's, without Termux: no `$PREFIX` to be missing, no `allow-external-apps` gate, no Binder-sized
 * output cap, and nothing installed on the phone. The composed script arrives exactly as `nativeSshTransport` in
 * `android/host/src/exec/target-transport.ts` produced it — `sh -c '<script>'`, with the workspace `cd` and exports
 * already folded into the inner layer — so this class only has to keep the JSON contract and the clock.
 *
 * Unlike Termux there is no external process to hand a PendingIntent to, so results are settled on this client's own
 * worker thread. That is safe here and was not an option for Termux: the engine's settle path posts into the host
 * thread rather than entering V8 from the caller, which is what keeps a reply from racing the evaluation parked in
 * [runSync].
 */
class NativeSshCommandClient(
	context: Context,
	private val connection: SshConnection,
	private val onSettle: (id: String, resultJson: String?, error: String?) -> Unit,
) : CommandClient {

	private val appContext = context.applicationContext
	/** One command at a time per connection: they share a session, and piling them up only trades one timeout for several. */
	private val executor = Executors.newSingleThreadExecutor { runnable ->
		Thread(runnable, "cline-ssh-commands").apply { isDaemon = true }
	}
	private var disposed = false

	override fun beginCommand(id: String, requestJson: String) {
		val prepared = prepare(requestJson)
		if (prepared.error != null) {
			onSettle(id, null, prepared.error)
			return
		}
		try {
			executor.execute {
				if (disposed) {
					return@execute
				}
				val result = NativeSsh.run(appContext, connection, prepared.command, prepared.timeoutMs)
				// Every tool call the agent makes on a remote workspace lands here, so a line per command is what makes
				// "did it actually run over there?" answerable from logcat instead of from the model's description of it.
				Log.i(TAG, "${NativeSsh.describe(connection)} exit=${result.exitCode} out=${result.stdout.length} " +
					"cmd=\"${prepared.command.take(140)}\"")
				onSettle(id, result.toJson(), null)
			}
		} catch (error: Exception) {
			onSettle(id, null, "the ssh command could not be started: ${error.message}")
		}
	}

	override fun runSync(requestJson: String, waitMs: Long): Pair<String?, String?> {
		val prepared = prepare(requestJson)
		if (prepared.error != null) {
			return null to prepared.error
		}
		var future: Future<String?>? = null
		try {
			future = executor.submit(Callable {
				NativeSsh.run(appContext, connection, prepared.command, prepared.timeoutMs).toJson()
			})
			return future.get(waitMs, TimeUnit.MILLISECONDS) to null
		} catch (error: Exception) {
			// A JSch call that ignored its own timeout must not park the host thread a second longer than it was asked to.
			future?.cancel(true)
			val reason = when {
				error is InterruptedException -> {
					Thread.currentThread().interrupt()
					"the synchronous command was interrupted after ${waitMs}ms"
				}
				error is java.util.concurrent.TimeoutException -> "the ssh command did not answer within ${waitMs}ms"
				else -> "ssh command failed: ${error.message ?: error.javaClass.simpleName}"
			}
			return null to reason
		}
	}

	override fun dispose() {
		disposed = true
		executor.shutdownNow()
	}

	/** What the host asked for, or why it cannot run. Never throws: a malformed request is an error string, not an exception. */
	private class Prepared(val command: String, val timeoutMs: Long, val error: String?)

	private fun prepare(requestJson: String): Prepared {
		val request = try {
			JSONObject(requestJson)
		} catch (error: Exception) {
			return Prepared("", 0, "malformed command request: ${error.message}")
		}
		val command = request.optString("command", "")
		if (command.isEmpty()) {
			return Prepared("", 0, "command request had no command")
		}
		// The ssh transport folds cwd and env into the script itself, so this normally adds nothing. It is here for a
		// caller that hands them as fields instead — which is what Termux's channel does — because dropping them would
		// run the command in the login directory rather than the workspace the agent believes it is in.
		val script = buildString {
			request.optJSONObject("env")?.let { env ->
				env.keys().forEach { key ->
					append("export ").append(key).append("=").append(TermuxRunCommandClient.shq(env.optString(key))).append("; ")
				}
			}
			request.optString("cwd").takeIf { it.isNotEmpty() }?.let { cwd ->
				append("cd ").append(TermuxRunCommandClient.shq(cwd)).append(" || exit ").append(CWD_UNREACHABLE_EXIT).append("; ")
			}
			append(command)
		}
		return Prepared(script, request.optLong("timeoutMs", TermuxRunCommandClient.DEFAULT_TIMEOUT_MS.toLong()), null)
	}

	private companion object {
		const val TAG = "ClineSshCommands"

		/** Matches `CWD_UNREACHABLE_EXIT` in the host's transport: "this workspace path is wrong". */
		const val CWD_UNREACHABLE_EXIT = 68

		/** The payload JS reads back; `truncated` only appears when output was actually cut. */
		private fun SshCommandResult.toJson(): String {
			val payload = JSONObject()
			payload.put("stdout", stdout)
			payload.put("stderr", stderr + if (truncated) "\ncline: the output exceeded the capture limit and was cut." else "")
			payload.put("exitCode", exitCode)
			if (truncated) {
				payload.put("truncated", true)
			}
			return payload.toString()
		}
	}
}
