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
 * bridge and later reads back `{ stdout, stderr, exitCode, truncated? }`. Three things satisfy that — the persistent
 * Termux command channel for a phone workspace ([TermuxChannelClient], whose daemon is launched by a single
 * `RUN_COMMAND` task and stays open for the session), this app's own SSH client ([NativeSshCommandClient]), and the
 * one-shot [TermuxRunCommandClient] the screens still use for the probes that run before any engine exists — and the
 * engine picks its client at boot from the workspace target, so an agent working on a remote project never asks
 * Termux for anything.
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

	/**
	 * Move bytes to or from the workspace over SFTP and settle [id] with the answer.
	 *
	 * Only a client that holds an ssh session can do this — which is exactly one of the engine's choices. The others
	 * answer `{"error":{"code":"unsupported", …}}` rather than staying silent: the host's caller awaits a promise, and
	 * a request that never settles hangs the turn that asked for it.
	 *
	 * Request shape (`boot.js` → [NativeSshCommandClient]): `{op: "read"|"write", path, maxBytes?, dataBase64?}`. A read
	 * settles `{sizeBytes, dataBase64}`, a write `{bytesWritten}`.
	 */
	fun beginSftp(id: String, requestJson: String)

	/** Release whatever the delivery holds (receiver, threads). Idempotent. */
	fun dispose()
}

/**
 * The failure shape `exec/sftp.ts` reads: a code it can turn into advice, and a message a person can read.
 *
 * Structured rather than a bare error string on purpose — "the server has no sftp subsystem" and "that file is not there"
 * need different fixes, and a transport-level `errorMessage` carries no way to tell them apart.
 */
internal fun sftpErrorJson(code: String, message: String): String =
	JSONObject().put("error", JSONObject().put("code", code).put("message", message)).toString()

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
	/**
	 * Settles an SFTP transfer instead of a command — `__clineSettleSftp` on the JS side.
	 *
	 * Defaults to reporting a failure through [onSettle] so an engine built before transfers existed cannot leave the
	 * host awaiting a promise nothing will answer.
	 */
	private val onSettleTransfer: (id: String, resultJson: String?, error: String?) -> Unit =
		{ id, _, error -> onSettle(id, null, error ?: "this build has no sftp transfer route") },
	/**
	 * Bulk-transfer progress, as `(bytes on the wire, total, file name or null)`. Optional and throttled by the
	 * caller (the engine frames it at a human rate); `null` leaves SFTP transfers exactly as silent as they always
	 * were. The name is what a fetch carries, so the page can point a progress bar at the tap that started it.
	 */
	private val onTransferProgress: ((sent: Long, total: Long, fileName: String?) -> Unit)? = null,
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

	override fun beginSftp(id: String, requestJson: String) {
		val request = try {
			JSONObject(requestJson)
		} catch (error: Exception) {
			onSettleTransfer(id, sftpErrorJson("failed", "malformed sftp request: ${error.message}"), null)
			return
		}
		val op = request.optString("op")
		if ((op != "read" && op != "write" && op != "fetch" && op != "writeFile") || request.optString("path").isEmpty()) {
			onSettleTransfer(id, sftpErrorJson("failed", "an sftp request needs op=read|write|fetch|writeFile and a path"), null)
			return
		}
		try {
			executor.execute {
				if (disposed) {
					// `beginSftp` answers, always: JS holds a promise per transfer and nothing else settles it. Every dispose
					// today is followed by the isolate going away, so an abandoned request died with its waiter — but that is a
					// property of this teardown, not of the contract, and a switch that kept the runtime would turn a silent
					// return into a tool call waiting forever.
					onSettleTransfer(
						id,
						sftpErrorJson("unsupported", "the ssh client for this workspace closed before the transfer ran"),
						null,
					)
					return@execute
				}
				val startedAt = android.os.SystemClock.elapsedRealtime()
				val resultJson = try {
					runTransfer(op, request)
				} catch (error: Throwable) {
					// Not every abort is an Exception: turning 32 MB into base64 can exhaust a phone's heap, and an Error
					// escaping here would kill the worker with the promise still outstanding. That is the failure mode this
					// runtime punishes hardest — a turn that simply stops saying anything — so it comes back as a failure.
					Log.e(SFTP_TAG, "${NativeSsh.describe(connection)} $op ${request.optString("path")} aborted", error)
					sftpErrorJson(abortCode(error, op), "the transfer aborted: ${error.message ?: error.javaClass.simpleName}")
				}
				// Never the payload: a megabyte of base64 in Logcat would bury everything around it and could carry
				// whatever the workspace file held. Path, size and elapsed time are what makes a slow transfer visible.
				Log.i(
					SFTP_TAG,
					"${NativeSsh.describe(connection)} $op ${request.optString("path")} in " +
						"${android.os.SystemClock.elapsedRealtime() - startedAt}ms -> ${resultJson.take(120)}",
				)
				onSettleTransfer(id, resultJson, null)
			}
		} catch (error: Exception) {
			onSettleTransfer(id, sftpErrorJson("failed", "the sftp transfer could not be started: ${error.message}"), null)
		}
	}

	/** One sftp operation, answered in the JSON shape `boot.js` resolves or rejects its promise with. */
	private fun runTransfer(op: String, request: JSONObject): String {
		val path = request.optString("path")
		val timeoutMs = request.optLong("timeoutMs", NativeSsh.SFTP_TIMEOUT_MS)
		return if (op == "read") {
			val maxBytes = request.optLong("maxBytes", NativeSsh.MAX_SFTP_TRANSFER_BYTES)
			val (read, failure) = NativeSsh.sftpRead(appContext, connection, path, maxBytes, timeoutMs)
			if (read == null) {
				sftpErrorJson(failure?.code ?: "failed", failure?.message ?: "the transfer failed")
			} else {
				JSONObject().put("sizeBytes", read.sizeBytes).put("dataBase64", read.dataBase64).toString()
			}
		} else if (op == "fetch") {
			// Streamed, so there is no size ceiling to check: the bytes never wait in memory as a whole, and the
			// destination is a file the phone already created for this session.
			val dest = request.optString("destPath")
			if (dest.isEmpty()) {
				sftpErrorJson("failed", "a fetch request needs a destPath to stream into")
			} else {
				// The name travels with the request so progress frames can be pointed at the tap that started
				// the fetch, the way a sink slot carries it.
				val fileName = request.optString("fileName").ifEmpty { null }
				val (written, failure) =
					NativeSsh.sftpFetchToFile(appContext, connection, path, java.io.File(dest), timeoutMs) { sent, total ->
						onTransferProgress?.invoke(sent, total, fileName)
					}
				if (written == null) {
					sftpErrorJson(failure?.code ?: "failed", failure?.message ?: "the transfer failed")
				} else {
					JSONObject().put("bytesWritten", written).toString()
				}
			}
		} else if (op == "writeFile") {
			// The move leg of a chunked upload: the payload already sits on the phone's disk (the attachment-stream
			// store accumulated it there), so this streams from that file — no base64 and no in-memory ceiling on
			// either side. The promote command that finishes it is the same `sftpPromoteScript` a `write` ends with.
			val localPath = request.optString("localPath")
			if (localPath.isEmpty()) {
				sftpErrorJson("failed", "a writeFile request needs a localPath to stream from")
			} else {
				val (written, failure) =
					NativeSsh.sftpPutFromFile(appContext, connection, localPath, path, timeoutMs) { sent, total ->
						onTransferProgress?.invoke(sent, total, null)
					}
				if (written == null) {
					sftpErrorJson(failure?.code ?: "failed", failure?.message ?: "the transfer failed")
				} else {
					JSONObject().put("bytesWritten", written).toString()
				}
			}
		} else {
			val (written, failure) = NativeSsh.sftpWriteTemp(
				appContext,
				connection,
				path,
				request.optString("dataBase64"),
				timeoutMs,
				onTransferProgress?.let { progress -> { sent, total -> progress(sent, total, null) } },
			)
			if (written == null) {
				sftpErrorJson(failure?.code ?: "failed", failure?.message ?: "the transfer failed")
			} else {
				JSONObject().put("bytesWritten", written).toString()
			}
		}
	}

	/**
	 * The code for an abort that never reached the wire.
	 *
	 * A heap that cannot hold 32 MB of base64 is neither a slow server nor a refusing one, and "the file is larger than the
	 * read limit" would send someone to look at `sshd_config` over a problem that belongs to this phone.
	 */
	private fun abortCode(error: Throwable, op: String): String = when {
		error !is OutOfMemoryError -> "failed"
		op == "write" -> "payload_too_large"
		else -> "too_large"
	}

	override fun dispose() {
		disposed = true
		executor.shutdownNow()
	}

	/**
	 * `internal` rather than `private` so [CommandClientTest] can pin the composition without an ssh server to talk to;
	 * nothing outside this module can see it either way.
	 */
	internal companion object {
		const val TAG = "ClineSshCommands"

		/** Separate from the command tag so `logcat -s ClineSftp` answers "how fast did that file move?". */
		const val SFTP_TAG = "ClineSftp"

		/** Matches `CWD_UNREACHABLE_EXIT` in the host's transport: "this workspace path is wrong". */
		const val CWD_UNREACHABLE_EXIT = 68

		/** What the host asked for, or why it cannot run. Never throws: a malformed request is an error string, not an exception. */
		internal class Prepared(val command: String, val timeoutMs: Long, val error: String?)

		/**
		 * The request JSON into the script that will run — or the sentence saying why it cannot run.
		 *
		 * Stateless, so it lives in the companion: this is the whole composition contract of a remote command (cwd and
		 * env folded in, every interpolation quoted exactly once), and the one part of this client that can be verified
		 * without an ssh server to talk to.
		 */
		internal fun prepare(requestJson: String): Prepared {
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
						append("export ").append(key).append("=").append(shq(env.optString(key))).append("; ")
					}
				}
				request.optString("cwd").takeIf { it.isNotEmpty() }?.let { cwd ->
					append("cd ").append(shq(cwd)).append(" || exit ").append(CWD_UNREACHABLE_EXIT).append("; ")
				}
				append(command)
			}
			return Prepared(script, request.optLong("timeoutMs", DEFAULT_COMMAND_TIMEOUT_MS), null)
		}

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

/**
 * Quote a string for POSIX shells: `it's` becomes `'it'\''s'`.
 *
 * Shared by every [CommandClient] that folds caller-supplied values into a script line, and by
 * the screens that compose probe commands. [NativeSshCommandClient.prepare] — the composition the
 * Termux command channel reuses, not just the SSH client — and [LocalProotCommandClient] go through
 * it.
 */
internal fun shq(value: String): String = "'" + value.replace("'", "'\\''") + "'"

/** The default command budget in milliseconds — the number every client falls back to. */
internal const val DEFAULT_COMMAND_TIMEOUT_MS = 30_000L

/**
 * Did this request ask for fire-and-forget — a launch whose answer belongs to nobody?
 *
 * The host marks them (`exec/channel.ts`'s `launchDetachedOn`, `exec/pipe.ts`'s `dialInRequest`) with
 * `background: true`, and `ClineHostEngine` routes them around [TermuxChannelClient]: the persistent command channel
 * enforces every request's `timeoutMs` as a real `timeout` kill and answers one command at a time, so a launch that
 * rode it would both die on its budget and stall every command behind it. A one-shot [TermuxRunCommandClient] task is
 * the shape measured on device to carry a job past the call that started it: the job becomes the task's own program,
 * so it outlives every shell that introduced it and keeps Termux in its foreground cgroup while it runs.
 *
 * A malformed request or an absent flag is simply not a launch — such a request runs the way it always has.
 */
internal fun isFireAndForgetRequest(requestJson: String): Boolean =
	try {
		JSONObject(requestJson).optBoolean("background", false)
	} catch (error: Exception) {
		false
	}
