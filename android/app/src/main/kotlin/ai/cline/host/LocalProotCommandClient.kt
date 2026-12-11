package ai.cline.host

import android.content.Context
import android.util.Log
import java.io.File
import java.io.InputStream
import java.util.Base64
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * A [CommandClient] that runs commands inside an in-app proot distro — no Termux, no ssh.
 *
 * Same contract as the two clients before it: the composed script arrives from the host's
 * `proot` transport in `android/host/src/exec/target-transport.ts` exactly as it arrives for
 * `nativeSshTransport` (cwd and env already folded in, `prepare` re-folds them for callers that
 * pass fields instead), and the answer is `{stdout, stderr, exitCode, truncated?}`.
 *
 * What is different, and why it matters:
 *
 *  - **The command is a real child process of this app.** Not a PendingIntent to another app's
 *    service, not an ssh channel — a [Process] this class holds, can signal, and reaps. Cancellation
 *    is `destroy()`, a timeout is `destroyForcibly()` after a grace period, and the exit code is
 *    the guest's own, so a job the agent starts is a job the agent can stop. (The plan's Phase 5
 *    `JobRegistry` will build on exactly these handles.)
 *  - **The output cap is ours.** Termux's answers came through a Binder transaction that clipped
 *    them and reported the pre-clip length; here [LocalProotCommandClient] reads the pipes itself
 *    and decides where the cut is, so `truncated` means what it says.
 *  - **`beginSftp` is file IO.** The rootfs is app-private storage, so a read or a write is a
 *    [File] operation inside it — the base64-paging route exists only because a remote host is
 *    not on this filesystem. The path is still confined to the rootfs ([resolveInRootfs]).
 *  - **The environment is the guest's, not the app's.** [ProotRuntime.guestEnv] replaces it
 *    wholesale; measured on device, an inherited Android PATH makes every external command inside
 *    the guest "not found" while shell builtins keep working.
 */
class LocalProotCommandClient(
	context: Context,
	private val runtime: ProotRuntime,
	/** The container's `rootfs/` — the guest's `/`. Owned by [DistroStore]; this class only reads it. */
	private val rootfs: File,
	private val onSettle: (id: String, resultJson: String?, error: String?) -> Unit,
	/**
	 * Settles a file transfer instead of a command — `__clineSettleSftp` on the JS side. Same
	 * default-reporting contract as [NativeSshCommandClient]'s.
	 */
	private val onSettleTransfer: (id: String, resultJson: String?, error: String?) -> Unit =
		{ id, _, error -> onSettle(id, null, error ?: "this build has no transfer route") },
) : CommandClient {

	private val appContext = context.applicationContext

	/**
	 * One command at a time, like the ssh client: proot processes are cheap but the agent's tools
	 * overlap in ways that only make interleaved framed output worse, and a single worker keeps
	 * `runSync`'s "the caller is parked" semantics identical across clients.
	 */
	private val executor = Executors.newSingleThreadExecutor { runnable ->
		Thread(runnable, "cline-proot-commands").apply { isDaemon = true }
	}

	@Volatile private var disposed = false

	/** The process [run] is waiting on, so `dispose`/`runSync` cancellation can kill exactly that one. */
	@Volatile private var current: Process? = null

	override fun beginCommand(id: String, requestJson: String) {
		val prepared = prepareRequest(requestJson)
		if (prepared.error != null) {
			onSettle(id, null, prepared.error)
			return
		}
		try {
			executor.execute {
				if (disposed) {
					return@execute
				}
				// run() throws when the process could not be started; an exception escaping the
				// worker would be swallowed by the pool and leave `id` awaiting a promise nothing
				// will settle — the failure mode this runtime punishes hardest.
				val result = try {
					run(prepared.command, prepared.timeoutMs)
				} catch (error: Throwable) {
					Log.e(TAG, "the proot command could not be run", error)
					onSettle(id, null, "the proot command could not be run: ${error.message ?: error.javaClass.simpleName}")
					return@execute
				}
				// One line per command, for the same reason the ssh client logs one: "did it
				// actually run in the distro?" must be answerable from logcat.
				Log.i(TAG, "proot exit=${result.exitCode} out=${result.stdout.length} cmd=\"${prepared.command.take(140)}\"")
				onSettle(id, result.toJson(), null)
			}
		} catch (error: Exception) {
			onSettle(id, null, "the proot command could not be started: ${error.message}")
		}
	}

	override fun runSync(requestJson: String, waitMs: Long): Pair<String?, String?> {
		val prepared = prepareRequest(requestJson)
		if (prepared.error != null) {
			return null to prepared.error
		}
		var future: Future<String?>? = null
		try {
			future = executor.submit(Callable { run(prepared.command, prepared.timeoutMs).toJson() })
			return future.get(waitMs, TimeUnit.MILLISECONDS) to null
		} catch (error: Exception) {
			// A process that ignored its own budget must not park the host thread a second longer
			// than it was asked to — and must not outlive the call that gave up on it.
			future?.cancel(true)
			current?.destroyForcibly()
			val reason = when {
				error is InterruptedException -> {
					Thread.currentThread().interrupt()
					"the synchronous command was interrupted after ${waitMs}ms"
				}
				error is java.util.concurrent.TimeoutException -> "the proot command did not answer within ${waitMs}ms"
				else -> "proot command failed: ${error.message ?: error.javaClass.simpleName}"
			}
			return null to reason
		}
	}

	/**
	 * The composition every path goes through: the ssh client's `prepare` (identical contract —
	 * exports and the cwd guard folded into one script), plus the one precondition only this
	 * client has: a staged binary to run it with.
	 *
	 * The result is this file's own small type rather than [NativeSshCommandClient]'s `Prepared`:
	 * that class lives in an internal companion, and the contract worth reusing here is the JSON
	 * shape `prepare` accepts and returns, not the class name.
	 */
	private data class ProotPrepared(val command: String, val timeoutMs: Long, val error: String?)

	private fun prepareRequest(requestJson: String): ProotPrepared {
		val prepared = NativeSshCommandClient.prepare(requestJson)
		if (prepared.error != null) {
			return ProotPrepared("", 0, prepared.error)
		}
		if (runtime.binary() == null) {
			return ProotPrepared(
				"",
				0,
				"the in-app proot runtime has no build for this device's ABI (${android.os.Build.SUPPORTED_ABIS.joinToString()})",
			)
		}
		return ProotPrepared(prepared.command, prepared.timeoutMs, null)
	}

	/** One finished command, in the shape the host reads back. */
	private data class RunResult(val stdout: String, val stderr: String, val exitCode: Int, val truncated: Boolean) {
		fun toJson(): String {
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

	/**
	 * Run one command to completion and answer with its result. Throws when the command could not
	 * be started at all — callers turn that into a settled error, never into silence.
	 */
	private fun run(command: String, timeoutMs: Long): RunResult {
		val proot = runtime.binary() ?: error("the in-app proot runtime is not available on this device")
		val tmp = runtime.tmpDir()
		val builder = ProcessBuilder(
			ProotRuntime.buildArgv(proot.absolutePath, rootfs.absolutePath, null, command),
		)
		// Clean environment on purpose: see ProotRuntime.guestEnv — the app's own env is not just
		// useless inside the guest, its PATH actively breaks command lookup there.
		builder.environment().clear()
		builder.environment().putAll(ProotRuntime.guestEnv(tmp))

		val process = builder.start()
		current = process
		try {
			val stdout = BoundedCapture(process.inputStream)
			val stderr = BoundedCapture(process.errorStream)
			val outThread = Thread(stdout, "cline-proot-stdout").apply { isDaemon = true; start() }
			val errThread = Thread(stderr, "cline-proot-stderr").apply { isDaemon = true; start() }

			val finished = try {
				process.waitFor(timeoutMs.coerceAtLeast(1L), TimeUnit.MILLISECONDS)
			} catch (interrupted: InterruptedException) {
				// runSync gave up on this call: the process must not outlive the promise.
				Thread.currentThread().interrupt()
				process.destroyForcibly()
				throw interrupted
			}
			if (!finished) {
				process.destroy()
				if (!process.waitFor(DESTROY_GRACE_MS, TimeUnit.MILLISECONDS)) {
					process.destroyForcibly()
				}
				outThread.join(JOIN_GRACE_MS)
				errThread.join(JOIN_GRACE_MS)
				val note = "\ncline: the command did not finish within its ${timeoutMs}ms budget and was killed."
				return RunResult(stdout.text(), stderr.text() + note, NativeSsh.TIMEOUT_EXIT, stdout.truncated || stderr.truncated)
			}
			outThread.join(JOIN_GRACE_MS)
			errThread.join(JOIN_GRACE_MS)
			return RunResult(stdout.text(), stderr.text(), process.exitValue(), stdout.truncated || stderr.truncated)
		} finally {
			current = null
			runCatching { process.inputStream.close() }
			runCatching { process.errorStream.close() }
		}
	}

	/**
	 * Drains one pipe into memory, up to [MAX_OUTPUT_BYTES], flagging everything past the cut.
	 *
	 * The drain never stops, truncated or not: a child blocked on a full pipe would otherwise sit
	 * until the timeout kills it, turning "the command printed a lot" into "the command hung".
	 */
	private class BoundedCapture(private val input: InputStream) : Runnable {
		private val buffer = java.io.ByteArrayOutputStream()

		@Volatile
		var truncated = false
			private set

		override fun run() {
			val chunk = ByteArray(16 * 1024)
			try {
				while (true) {
					val read = input.read(chunk)
					if (read < 0) break
					if (buffer.size() < MAX_OUTPUT_BYTES) {
						val allowed = minOf(read, MAX_OUTPUT_BYTES - buffer.size())
						buffer.write(chunk, 0, allowed)
						if (allowed < read) {
							truncated = true
						}
					} else {
						truncated = true
					}
				}
			} catch (_: Exception) {
				// The process was destroyed mid-read and the stream closed under us — a normal end.
			}
		}

		fun text(): String = String(buffer.toByteArray(), Charsets.UTF_8)
	}

	/**
	 * Move bytes to or from the workspace — directly, because the workspace *is* local storage.
	 *
	 * The request shape is [CommandClient.beginSftp]'s (`{op: "read"|"write", path, maxBytes?,
	 * dataBase64?}`) and the answers are the ssh client's (`{sizeBytes, dataBase64}` /
	 * `{bytesWritten}`), so the host's transfer layer cannot tell which client it is talking to.
	 * The difference is underneath: no session, no paging — a [File] inside the rootfs, confined
	 * by [resolveInRootfs].
	 */
	override fun beginSftp(id: String, requestJson: String) {
		val request = try {
			JSONObject(requestJson)
		} catch (error: Exception) {
			onSettleTransfer(id, sftpErrorJson("failed", "malformed transfer request: ${error.message}"), null)
			return
		}
		val op = request.optString("op")
		if ((op != "read" && op != "write") || request.optString("path").isEmpty()) {
			onSettleTransfer(id, sftpErrorJson("failed", "a transfer request needs op=read|write and a path"), null)
			return
		}
		try {
			executor.execute {
				if (disposed) {
					// Same reasoning as the ssh client's: every transfer awaits a promise that
					// nothing else will settle, so a disposed client answers with a refusal.
					onSettleTransfer(
						id,
						sftpErrorJson("unsupported", "the proot client for this workspace closed before the transfer ran"),
						null,
					)
					return@execute
				}
				val startedAt = android.os.SystemClock.elapsedRealtime()
				val resultJson = try {
					runTransfer(op, request)
				} catch (error: Throwable) {
					Log.e(SFTP_TAG, "$op ${request.optString("path")} aborted", error)
					sftpErrorJson(abortCode(error, op), "the transfer aborted: ${error.message ?: error.javaClass.simpleName}")
				}
				// Never the payload: base64 of a megabyte would bury logcat. Path, size, elapsed.
				Log.i(SFTP_TAG, "$op ${request.optString("path")} in ${android.os.SystemClock.elapsedRealtime() - startedAt}ms -> ${resultJson.take(120)}")
				onSettleTransfer(id, resultJson, null)
			}
		} catch (error: Exception) {
			onSettleTransfer(id, sftpErrorJson("failed", "the transfer could not be started: ${error.message}"), null)
		}
	}

	private fun runTransfer(op: String, request: JSONObject): String {
		val path = request.optString("path")
		val file = resolveInRootfs(rootfs, path)
			?: return sftpErrorJson("failed", "\"$path\" is not inside this workspace's distro filesystem")
		return if (op == "read") {
			val maxBytes = request.optLong("maxBytes", NativeSsh.MAX_SFTP_TRANSFER_BYTES)
			val limit = minOf(maxBytes.coerceAtLeast(1L), NativeSsh.MAX_SFTP_TRANSFER_BYTES)
			when {
				!file.isFile -> sftpErrorJson("not_found", "no such file: $path")
				file.length() > limit -> sftpErrorJson("too_large", "the file is larger than the read limit ($limit bytes)")
				else -> {
					val bytes = file.readBytes()
					JSONObject()
						.put("sizeBytes", bytes.size)
						.put("dataBase64", Base64.getEncoder().encodeToString(bytes))
						.toString()
				}
			}
		} else {
			val data = request.optString("dataBase64")
			val bytes = try {
				Base64.getDecoder().decode(data)
			} catch (error: IllegalArgumentException) {
				return sftpErrorJson("failed", "the write payload was not valid base64")
			}
			file.parentFile?.mkdirs()
			// Write-then-rename, like the ssh client's sftp write: a half-written file at the real
			// path is the one outcome a caller cannot recover from by retrying.
			val temp = File(file.parentFile, "${file.name}.cline-tmp")
			temp.writeBytes(bytes)
			if (!temp.renameTo(file)) {
				temp.delete()
				return sftpErrorJson("failed", "the file could not be written in place")
			}
			JSONObject().put("bytesWritten", bytes.size).toString()
		}
	}

	/** The code for an abort that never reached the disk — mirrors the ssh client's shape. */
	private fun abortCode(error: Throwable, op: String): String = when {
		error !is OutOfMemoryError -> "failed"
		op == "write" -> "payload_too_large"
		else -> "too_large"
	}

	override fun dispose() {
		disposed = true
		// A command still running belongs to a workspace that is going away: kill it, do not orphan it.
		current?.destroyForcibly()
		executor.shutdownNow()
	}

	companion object {
		const val TAG = "ClineProotCommands"

		/** Separate from the command tag so `logcat -s ClineProotSftp` answers "how fast did that file move?". */
		const val SFTP_TAG = "ClineProotSftp"

		/** Mirrors `NativeSsh.MAX_OUTPUT_CHARS`: past this, output is cut and flagged, never buffered whole. */
		const val MAX_OUTPUT_BYTES = 1_000_000

		/** SIGTERM grace before SIGKILL — a guest build gets a moment to clean up its own children. */
		const val DESTROY_GRACE_MS = 2_000L

		/** How long the capture threads get to drain after the process is gone. */
		const val JOIN_GRACE_MS = 1_000L

		/**
		 * [guestPath] → the file it names inside [base], or null when it names anything else.
		 *
		 * Guest paths are absolute and inside the rootfs; `..` segments that climb out, absolute
		 * re-anchoring and symlinks that resolve outside are all refused, because `canonicalFile`
		 * settles every one of them against the real tree. Pure on [base] so the guard is
		 * unit-testable without a container.
		 */
		internal fun resolveInRootfs(base: File, guestPath: String): File? {
			if (!guestPath.startsWith("/")) return null
			val baseCanonical = base.canonicalFile
			val candidate = File(baseCanonical, guestPath.trimStart('/')).canonicalFile
			return if (candidate == baseCanonical || candidate.path.startsWith(baseCanonical.path + File.separator)) {
				candidate
			} else {
				null
			}
		}
	}
}


