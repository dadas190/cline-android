package ai.cline.host

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.Base64
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * A launch precondition that polling cannot fix — permission not granted, Termux not installed, the daemon script
 * unreadable. [TermuxChannelConnection.ensureConnection] answers these immediately instead of burning the connect
 * budget, because relaunching ten thousand times would not conjure a permission.
 */
internal class TermuxChannelUnavailable(reason: String) : IllegalStateException(reason)

/**
 * The phone workspace's command channel, on the wire.
 *
 * The old route was one Termux `RUN_COMMAND` task per command: every tool call paid task startup, a finished task's
 * tree was fair game for Doze, and there was no session to keep — cwd and env had to ride every request. This is the
 * shape [NativeSsh] already gives a remote workspace and [McpPipeServer] gives a stdio MCP server: **this app binds a
 * loopback socket, and Termux dials into it.**
 *
 * One `RUN_COMMAND` task launches the bundled `termux-channel-daemon.sh` (see
 * `android/app/src/main/assets/host/`), which dials `127.0.0.1:<port>`, writes a one-shot token as its first line —
 * any app can dial a loopback port, so the token is what makes this listener trustworthy, the same rule
 * [LoopbackSockets] states for the other listeners — and then serves commands for the life of the workspace. The task
 * never completes, which is also what keeps the daemon in Termux's foreground cgroup while the screen is off.
 *
 * The wire is one line each way, base64-framed so no byte of a command or an answer can be confused for a boundary:
 *
 * ```text
 * request   "<id> <timeoutMs> <base64 of the script>\n"
 * answer    "<id> <exitCode> <truncated 0|1> <base64 stdout> <base64 stderr>\n"
 * ```
 *
 * Commands are serialized on one connection, deliberately: Termux serialized `RUN_COMMAND` tasks anyway, the runtime
 * issues tool calls in bursts that benefit from a single ordered queue, and one writer plus one reader is the only
 * combination a line protocol survives. Everything after a request is on the wire fails honestly instead of retrying
 * — a retry could run a command twice — while a failure that provably never reached the daemon (a broken write) does
 * retry once, over a relaunched daemon.
 *
 * Closing the socket is the whole teardown: the daemon's read loop ends on the EOF and its trap removes the work dir.
 */
internal class TermuxChannelConnection(
	private val launchDaemon: (script: String) -> Unit,
	private val daemonTemplate: () -> String,
	private val connectBudgetMs: Long = CONNECT_BUDGET_MS,
	private val readGraceMs: Long = READ_GRACE_MS,
) {
	/** Wire constants, shared with the daemon script asset and pinned by `TermuxChannelClientTest`. */
	internal companion object {
		const val TAG = "ClineTermuxChannel"

		/** Token length in bytes; hex-encoded, it rides a command line Termux and logcat can read. */
		const val TOKEN_BYTES = 16

		/** A handshake line this size is not a token; close instead of buffering somebody else's flood. */
		const val HANDSHAKE_MAX_BYTES = 256

		/** How long a dial-in gets to present its token before the handshake is abandoned. */
		const val HANDSHAKE_TIMEOUT_MS = 15_000

		/** Per-stream output ceiling; the daemon cuts here and reports `truncated`, matching the host's JSON contract. */
		const val MAX_OUTPUT_BYTES = 1_000_000

		/**
		 * Absolute ceiling on one answer line, stdout and stderr combined after base64. The host's own read budget
		 * (`capabilities.maxOutputBytes` in `android/host/src/exec/termux.ts`) pages well below this; the cap exists
		 * so a runaway command cannot grow the response without bound.
		 */
		const val MAX_RESPONSE_BYTES = 4 * 1024 * 1024

		/** Grace over a command's own timeout before the answer is written off as never coming. */
		const val READ_GRACE_MS = 15_000L

		/** How long a command waits for the daemon to be reachable before it fails. */
		const val CONNECT_BUDGET_MS = 15_000L

		/**
		 * Minimum spacing between daemon launches. The listener outlives any one daemon, so a daemon that dies
		 * mid-relaunch cannot cause a launch storm; but neither can a fast crash loop spawn tasks faster than
		 * Termux can run them.
		 */
		const val RELAUNCH_INTERVAL_MS = 2_000L

		/** Poll interval while waiting for a dial-in. */
		const val POLL_MS = 100L

		/**
		 * The request line: id, the command's own timeout, and the script base64-encoded so the only bytes that can
		 * end a line are the ones this side puts there.
		 */
		internal fun encodeRequest(wireId: String, timeoutMs: Long, script: String): String {
			val payload = Base64.getEncoder().encodeToString(script.toByteArray(Charsets.UTF_8))
			return "$wireId $timeoutMs $payload\n"
		}

		/**
		 * The answer line back into a payload — or null when it is not one for [wireId]: a wrong field count, a
		 * non-numeric exit code, or another command's id. Base64 fields are decoded leniently (the MIME decoder
		 * skips anything that is not base64); the id echo is the real integrity check, and a line that gets here at
		 * all already survived the socket's framing.
		 */
		internal fun parseOutcome(line: String, wireId: String): ChannelOutcome.Success? {
			val parts = line.split(' ')
			if (parts.size != 5 || parts[0] != wireId) return null
			val exitCode = parts[1].toIntOrNull() ?: return null
			val truncated = parts[2] == "1"
			val decoder = Base64.getMimeDecoder()
			return ChannelOutcome.Success(
				stdout = String(decoder.decode(parts[3]), Charsets.UTF_8),
				stderr = String(decoder.decode(parts[4]), Charsets.UTF_8),
				exitCode = exitCode,
				truncated = truncated,
			)
		}

		/**
		 * The daemon script with this channel's port, token and output ceiling folded in. The placeholders are
		 * required: an asset edited to lose one would otherwise launch a daemon dialing the wrong place, silently.
		 */
		internal fun daemonScript(template: String, port: Int, token: String): String {
			require(template.contains("__PORT__")) { "the daemon script asset is missing its __PORT__ placeholder" }
			require(template.contains("__TOKEN__")) { "the daemon script asset is missing its __TOKEN__ placeholder" }
			require(template.contains("__MAX_OUTPUT__")) {
				"the daemon script asset is missing its __MAX_OUTPUT__ placeholder"
			}
			return template
				.replace("__PORT__", port.toString())
				.replace("__TOKEN__", token)
				.replace("__MAX_OUTPUT__", MAX_OUTPUT_BYTES.toString())
		}
	}

	private val token = LoopbackSockets.token(TOKEN_BYTES)

	@Volatile private var listening: ServerSocket? = null

	/** The daemon's current connection, or null between a death and the next dial-in. */
	@Volatile private var link: DaemonLink? = null

	@Volatile private var disposed = false

	/** When the last launch was attempted, so a crash loop cannot outpace the relaunch interval. */
	private val lastLaunchAt = AtomicLong(0)

	/** Held for the whole of one command: write, read, and the relaunch a failed write may need. */
	private val commandLock = Any()

	private class DaemonLink(val socket: Socket, val input: BufferedInputStream)

	/**
	 * Bind the channel and start the accept loop, then make one best-effort attempt at launching the daemon so the
	 * first command of a session finds a warm channel. Returns the sentence saying why the bind failed, or null.
	 *
	 * A launch failure is deliberately *not* returned: the listener is up and healthy, and the daemon may simply not
	 * be launchable yet (permission dialog pending, Termux mid-update). Every command reports that through
	 * [ensureConnection], which is where a caller can act on it.
	 */
	fun open(): String? {
		return try {
			val bound = LoopbackSockets.bind()
			listening = bound
			Thread({ acceptLoop() }, "cline-termux-channel").apply { isDaemon = true; start() }
			Log.i(TAG, "the command channel is listening on ${LoopbackSockets.LOOPBACK}:${bound.localPort}")
			try {
				relaunch()
			} catch (error: Exception) {
				Log.w(TAG, "could not launch the command daemon yet: ${error.message}")
			}
			null
		} catch (error: Exception) {
			"could not bind the Termux command channel: ${error.message ?: error.javaClass.simpleName}"
		}
	}
	private fun acceptLoop() {
		while (!disposed) {
			val accepted = try {
				listening?.accept() ?: return
			} catch (error: IOException) {
				if (disposed) return
				Log.w(TAG, "the command channel's listener failed: ${error.message}")
				return
			}
			// The loopback-only invariant, per LoopbackSockets: a peer that is not on 127.0.0.1 is closed without a
			// word of the protocol. (On loopback the bind cannot produce such a peer, so this is belt-and-braces —
			// but the invariant is one diff to audit when it is written down once per listener.)
			if (!LoopbackSockets.isLoopback(accepted.inetAddress)) {
				runCatching { accepted.close() }
				Log.w(TAG, "refused a dial-in that was not on loopback")
				continue
			}
			Thread({ handleDialIn(accepted) }, "cline-termux-channel-dial").apply { isDaemon = true; start() }
		}
	}

	private fun handleDialIn(accepted: Socket) {
		try {
			accepted.soTimeout = HANDSHAKE_TIMEOUT_MS
			val presented = readTokenLine(accepted.getInputStream())
			if (presented == null || presented != token) {
				// Not our daemon, or not anymore: no word of the protocol, just the close.
				runCatching { accepted.close() }
				Log.w(TAG, "refused a dial-in that did not present the channel token")
				return
			}
			accepted.soTimeout = 0
			val newLink = DaemonLink(accepted, BufferedInputStream(accepted.getInputStream(), 64 * 1024))
			val old = link
			link = newLink
			if (old != null) {
				// A relaunch after a crash can leave the previous dial-in open for a few more ms. No command is in
				// flight — [execute] holds [commandLock] and only reads `link` inside it — so closing it is safe.
				runCatching { old.socket.close() }
			}
			Log.i(TAG, "the command daemon dialled in")
		} catch (error: IOException) {
			runCatching { accepted.close() }
			Log.w(TAG, "a dial-in broke during the handshake: ${error.message}")
		}
	}

	/** The token line, bounded: a flood is not a token. Null on overflow or EOF before a newline. */
	private fun readTokenLine(input: java.io.InputStream): String? {
		val buffer = ByteArrayOutputStream(HANDSHAKE_MAX_BYTES + 1)
		while (true) {
			val byte = input.read()
			if (byte == -1) return null
			if (byte == '\n'.code) return buffer.toString("UTF-8").trim()
			buffer.write(byte)
			if (buffer.size() > HANDSHAKE_MAX_BYTES) return null
		}
	}
	/**
	 * Wait until a daemon is reachable, launching one if none is — or if [force] says the daemon this side was
	 * talking to is proven broken. Returns null when connected, or the sentence saying why not.
	 *
	 * Launch preconditions that polling cannot fix (see [TermuxChannelUnavailable]) answer immediately: a command
	 * should not sit for the whole budget to learn that a permission was never granted.
	 */
	private fun ensureConnection(force: Boolean): String? {
		var lastError: String? = null
		val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(connectBudgetMs)
		while (true) {
			if (link != null) return null
			if (disposed) return "the command channel is closed"
			val now = System.nanoTime()
			if (now >= deadline) break
			if (force || now - lastLaunchAt.get() >= TimeUnit.MILLISECONDS.toNanos(RELAUNCH_INTERVAL_MS)) {
				try {
					relaunch()
					lastError = null
				} catch (error: TermuxChannelUnavailable) {
					return error.message
				} catch (error: Exception) {
					lastError = error.message ?: error.javaClass.simpleName
				}
			}
			try {
				Thread.sleep(POLL_MS)
			} catch (error: InterruptedException) {
				Thread.currentThread().interrupt()
				return "waiting for the command daemon was interrupted"
			}
		}
		return if (lastError != null) {
			"could not launch the command daemon: $lastError"
		} else {
			"the command daemon never dialled in within ${connectBudgetMs}ms — ${TermuxRunCommandClient.NO_ANSWER_HINT}"
		}
	}

	private fun relaunch() {
		val bound = listening ?: throw TermuxChannelUnavailable("the command channel is not listening")
		// Every launch stamps the interval here, not at the call sites: `open()` launches once too, and a launch it
		// made a moment ago must still keep `ensureConnection` from firing a second daemon behind it.
		lastLaunchAt.set(System.nanoTime())
		try {
			launchDaemon(daemonScript(daemonTemplate(), bound.localPort, token))
		} catch (error: TermuxChannelUnavailable) {
			// The launch never reached Termux — a missing permission, Termux not installed — so there is no task to
			// rate-limit. Roll the stamp back: the next command should hear the same sentence immediately instead of
			// waiting out the interval, and a user who just fixed the precondition is not made to wait either.
			// A *generic* failure (an unreadable asset) keeps the stamp: those poll at the calm interval instead.
			lastLaunchAt.set(0)
			throw error
		}
	}

	/**
	 * One command, start to answer. Serialized by [commandLock]; see the class KDoc for why a post-send failure
	 * never retries.
	 */
	fun execute(wireId: String, script: String, timeoutMs: Long): ChannelOutcome {
		if (disposed) return ChannelOutcome.Failure("the command channel is closed")
		synchronized(commandLock) {
			val connectError = ensureConnection(force = false)
			if (connectError != null) return ChannelOutcome.Failure(connectError)
			var writeLink = link ?: return ChannelOutcome.Failure("the command channel is closed")
			var wrote = try {
				writeRequest(writeLink, wireId, timeoutMs, script)
				true
			} catch (error: IOException) {
				Log.w(TAG, "writing the command to the daemon failed: ${error.message}")
				discard("the command was never sent: the channel broke on the write")
				false
			}
			if (!wrote) {
				// The daemon never saw a complete request line, so retrying cannot run the command twice.
				val retryError = ensureConnection(force = true)
				val retryLink = link
				if (retryError != null || retryLink == null) {
					return ChannelOutcome.Failure(retryError ?: "could not reach the command daemon")
				}
				wrote = try {
					writeRequest(retryLink, wireId, timeoutMs, script)
					true
				} catch (error: IOException) {
					discard("the command was never sent: the channel broke on the write after a relaunch")
					false
				}
				if (!wrote) {
					return ChannelOutcome.Failure(
						"could not send the command to the Termux daemon — ${TermuxRunCommandClient.NO_ANSWER_HINT}",
					)
				}
			}
			// From here the request is on the wire: the command may or may not have run, and the only honest answer
			// says so. A retry could execute it twice.
			val readLink = link ?: return ChannelOutcome.Failure("the command channel broke before the answer arrived")
			return try {
				readOutcome(readLink, wireId, timeoutMs)
			} catch (error: SocketTimeoutException) {
				val budget = timeoutMs + readGraceMs
				discard(
					"the daemon did not answer within ${budget}ms; dropping the connection so a late answer cannot " +
						"land on the next command",
				)
				ChannelOutcome.Failure(
					"the command daemon did not answer within ${budget}ms — the command may still be running; " +
						TermuxRunCommandClient.NO_ANSWER_HINT,
				)
			} catch (error: IOException) {
				discard("the channel broke while reading the answer")
				ChannelOutcome.Failure(
					"the command channel broke after the command was sent (${error.message}); the command may or may not have run",
				)
			}
		}
	}
	private fun writeRequest(link: DaemonLink, wireId: String, timeoutMs: Long, script: String) {
		val request = encodeRequest(wireId, timeoutMs, script)
		val out = link.socket.getOutputStream()
		out.write(request.toByteArray(Charsets.UTF_8))
		out.flush()
	}

	private fun readOutcome(link: DaemonLink, wireId: String, timeoutMs: Long): ChannelOutcome.Success {
		// The command's own budget plus grace; a daemon that runs the command to its ceiling still answers inside it.
		link.socket.soTimeout = (timeoutMs + readGraceMs).toInt()
		val line = readLineBounded(link.input, MAX_RESPONSE_BYTES)
			?: throw IOException("the daemon closed the connection mid-answer")
		return parseOutcome(line, wireId)
			?: throw IOException("the daemon answered with something that was not a command result")
	}

	/** One newline-terminated line, or null on EOF or a line past [cap] (a framing violation, not a buffer to win). */
	private fun readLineBounded(input: BufferedInputStream, cap: Int): String? {
		val buffer = ByteArrayOutputStream(1024)
		while (true) {
			val byte = input.read()
			if (byte == -1) return null
			if (byte == '\n'.code) return buffer.toString("UTF-8")
			buffer.write(byte)
			if (buffer.size() > cap) return null
		}
	}

	/** Forget the current daemon and close its socket: the daemon's read loop ends, and a late answer goes nowhere. */
	private fun discard(reason: String) {
		Log.w(TAG, reason)
		val dead = link ?: return
		link = null
		runCatching { dead.socket.close() }
	}

	fun dispose() {
		disposed = true
		runCatching { listening?.close() }
		discard("the command channel was disposed; the daemon's read loop ends on this EOF")
	}
}

/** One command's answer: the payload the host's JSON contract carries, or the sentence saying why there is none. */
internal sealed class ChannelOutcome {
	data class Success(val stdout: String, val stderr: String, val exitCode: Int, val truncated: Boolean) :
		ChannelOutcome()

	data class Failure(val message: String) : ChannelOutcome()
}

/** The payload JS reads back; `truncated` only appears when output was actually cut, and the stderr note matches SSH's. */
internal fun ChannelOutcome.Success.toJson(): String {
	val payload = JSONObject()
	payload.put("stdout", stdout)
	payload.put("stderr", stderr + if (truncated) "\ncline: the output exceeded the capture limit and was cut." else "")
	payload.put("exitCode", exitCode)
	if (truncated) {
		payload.put("truncated", true)
	}
	return payload.toString()
}
/**
 * The [CommandClient] for a workspace that runs on the phone.
 *
 * Where [TermuxRunCommandClient] spent one Termux `RUN_COMMAND` task — and one task startup, one Binder result, and
 * one Doze-exposed process tree — per command, this holds a single persistent channel for the session: one task
 * launches the daemon (see [TermuxChannelConnection]), and every command thereafter is a line on an already-open
 * socket. What does *not* change is the contract: [NativeSshCommandClient.prepare] still composes the script (cwd and
 * env folded in), the settle JSON is still `{ stdout, stderr, exitCode, truncated? }`, and the screens keep their own
 * one-shot client for the probes that run before any engine exists.
 *
 * The daemon task itself is a `RUN_COMMAND` task like any other, so its result arrives at the app's single
 * [TermuxResultReceiver] and the engine routes it here through [onDaemonResult] — that is how a daemon that dies
 * (killed, Dozed, crashed) gets logged with its exit code instead of vanishing, and it is the only thing this class
 * needs the receiver for. Commands themselves never wait on it.
 */
class TermuxChannelClient(
	context: Context,
	private val onSettle: (id: String, resultJson: String?, error: String?) -> Unit,
	/**
	 * Settles an SFTP transfer instead of a command — `__clineSettleSftp` on the JS side. A channel workspace has no
	 * ssh session to transfer over (bulk moves go through the loopback route instead), so this answers `unsupported`
	 * rather than staying silent: the host's caller awaits a promise, and a request that never settles hangs the turn.
	 */
	private val onSettleTransfer: (id: String, resultJson: String?, error: String?) -> Unit =
		{ id, _, error -> onSettle(id, null, error ?: "this build has no sftp transfer route") },
) : CommandClient {
	private val appContext = context.applicationContext

	/** One command at a time: the channel is a single ordered queue, and piling up only trades one timeout for several. */
	private val executor = Executors.newSingleThreadExecutor { runnable ->
		Thread(runnable, "cline-termux-channel-client").apply { isDaemon = true }
	}

	private val connection = TermuxChannelConnection(
		launchDaemon = ::launchDaemonTask,
		daemonTemplate = ::daemonTemplate,
	)

	/** Daemon task ids this client launched, with the elapsed-realtime they were launched at, for the log line. */
	private val daemonTasks = ConcurrentHashMap<String, Long>()
	private val daemonSeq = AtomicInteger(1)
	private val daemonRequestCode = AtomicInteger(10_000)
	private val syncSeq = AtomicInteger(1)

	@Volatile private var disposed = false

	/**
	 * Bind the channel and make the first launch attempt. Failures are logged, not thrown: the listener being up is
	 * what matters, and every command reports a daemon that never arrived through its own settle.
	 */
	fun open() {
		val error = connection.open()
		if (error != null) Log.w(TAG, error)
	}

	override fun beginCommand(id: String, requestJson: String) {
		val prepared = NativeSshCommandClient.prepare(requestJson)
		if (prepared.error != null) {
			onSettle(id, null, prepared.error)
			return
		}
		// The id rides the wire and echoes back, so it must survive the daemon's line splitting untouched. Boot mints
		// decimal counters, but a caller that ever mints something else gets an answer instead of a corrupted protocol.
		if (!WIRE_ID.matches(id)) {
			onSettle(id, null, "command id \"$id\" cannot ride the command channel")
			return
		}
		val script = prepared.command
		val timeoutMs = prepared.timeoutMs
		try {
			executor.execute {
				if (disposed) {
					onSettle(id, null, "the command channel closed before the command ran")
					return@execute
				}
				Thread.interrupted()
				when (val outcome = connection.execute(id, script, timeoutMs)) {
					is ChannelOutcome.Success -> {
						// Every tool call the agent makes on a phone workspace lands here, so a line per command is
						// what makes "did it actually run?" answerable from logcat, as it is for the SSH client.
						Log.i(TAG, "channel exit=${outcome.exitCode} out=${outcome.stdout.length} cmd=\"${script.take(COMMAND_LOG_LIMIT)}\"")
						onSettle(id, outcome.toJson(), null)
					}
					is ChannelOutcome.Failure -> {
						Log.w(TAG, "command $id failed: ${outcome.message}")
						onSettle(id, null, outcome.message)
					}
				}
			}
		} catch (error: Exception) {
			// The executor rejected the task (disposed between the check and the submit): settle rather than park.
			onSettle(id, null, "the command could not be started: ${error.message}")
		}
	}
	override fun runSync(requestJson: String, waitMs: Long): Pair<String?, String?> {
		val prepared = NativeSshCommandClient.prepare(requestJson)
		if (prepared.error != null) {
			return null to prepared.error
		}
		var future: Future<Pair<String?, String?>>? = null
		try {
			future = executor.submit(Callable {
				if (disposed) {
					return@Callable null to "the command channel closed before the command ran"
				}
				Thread.interrupted()
				when (val outcome = connection.execute("s${syncSeq.incrementAndGet()}", prepared.command, prepared.timeoutMs)) {
					is ChannelOutcome.Success -> outcome.toJson() to null
					is ChannelOutcome.Failure -> null to outcome.message
				}
			})
			return future.get(waitMs, TimeUnit.MILLISECONDS)
		} catch (error: Exception) {
			// A command that ignored its own ceiling must not park the V8 host thread a second longer than asked.
			future?.cancel(true)
			val reason = when {
				error is InterruptedException -> {
					Thread.currentThread().interrupt()
					"the synchronous command was interrupted after ${waitMs}ms"
				}
				error is java.util.concurrent.TimeoutException -> "the command channel did not answer within ${waitMs}ms"
				else -> "the command failed: ${error.message ?: error.javaClass.simpleName}"
			}
			return null to reason
		}
	}

	override fun beginSftp(id: String, requestJson: String) {
		onSettleTransfer(
			id,
			sftpErrorJson(
				"unsupported",
				"this workspace runs its commands through Termux's command channel, so the app has no ssh session to " +
					"transfer over; bulk file moves go through the loopback route instead",
			),
			null,
		)
	}

	/**
	 * The daemon task's result, as [TermuxResultReceiver] delivers it on the main thread: true when [requestId] was
	 * one of this client's launches. The daemon is designed never to answer, so a result here means it died — and
	 * the exit code and stderr are the whole post-mortem, which is why it is logged rather than swallowed.
	 */
	fun onDaemonResult(requestId: String, bundle: Bundle?): Boolean {
		val startedAt = daemonTasks.remove(requestId) ?: return false
		val seconds = (SystemClock.elapsedRealtime() - startedAt) / 1000
		val exit = if (bundle?.containsKey(TermuxRunCommandClient.RESULT_EXIT_CODE) == true) {
			bundle.getInt(TermuxRunCommandClient.RESULT_EXIT_CODE)
		} else {
			null
		}
		val errmsg = bundle?.getString(TermuxRunCommandClient.RESULT_ERRMSG)?.trim()?.take(200)
		val stderr = bundle?.getString(TermuxRunCommandClient.RESULT_STDERR)?.trim()?.take(200)
		val detail = StringBuilder("the command daemon (task $requestId) ended after ${seconds}s")
		exit?.let { detail.append(" with exit $it") }
		errmsg?.let { detail.append(", errmsg=\"$it\"") }
		stderr?.let { detail.append(", stderr=\"$it\"") }
		Log.i(TAG, detail.toString())
		return true
	}

	override fun dispose() {
		disposed = true
		connection.dispose()
		executor.shutdownNow()
		daemonTasks.clear()
	}
	/** The bundled daemon script, re-read per launch: launches are rare, and an edited asset takes effect on relaunch. */
	private fun daemonTemplate(): String =
		appContext.assets.open(DAEMON_ASSET).bufferedReader(Charsets.UTF_8).use { it.readText() }

	/**
	 * Launch one daemon task. Everything that polling cannot fix is a [TermuxChannelUnavailable] with the sentence
	 * a person can act on, so the first command says *why* instead of waiting out a budget.
	 */
	private fun launchDaemonTask(script: String) {
		if (ContextCompat.checkSelfPermission(appContext, TermuxRunCommandClient.PERMISSION_RUN_COMMAND) !=
			PackageManager.PERMISSION_GRANTED
		) {
			throw TermuxChannelUnavailable(
				"Termux RUN_COMMAND permission has not been granted — open the workspace picker and grant it",
			)
		}
		val installed = try {
			appContext.packageManager.getPackageInfo(TermuxRunCommandClient.TERMUX_PACKAGE, 0) != null
		} catch (error: PackageManager.NameNotFoundException) {
			false
		}
		if (!installed) {
			throw TermuxChannelUnavailable("Termux (${TermuxRunCommandClient.TERMUX_PACKAGE}) is not installed")
		}
		val id = "daemon-" + daemonSeq.getAndIncrement()
		val intent = Intent(TermuxRunCommandClient.ACTION_RUN_COMMAND)
			.setClassName(TermuxRunCommandClient.TERMUX_PACKAGE, TermuxRunCommandClient.RUN_COMMAND_SERVICE)
		intent.putExtra(TermuxRunCommandClient.EXTRA_COMMAND_PATH, TermuxRunCommandClient.BASH_PATH)
		intent.putExtra(TermuxRunCommandClient.EXTRA_ARGUMENTS, arrayOf("-lc", script))
		intent.putExtra(TermuxRunCommandClient.EXTRA_PENDING_INTENT, daemonPendingIntent(id))
		intent.putExtra(TermuxRunCommandClient.EXTRA_BACKGROUND, true)
		daemonTasks[id] = SystemClock.elapsedRealtime()
		try {
			ContextCompat.startForegroundService(appContext, intent)
		} catch (error: Exception) {
			daemonTasks.remove(id)
			throw TermuxChannelUnavailable("could not start the command daemon: ${error.message}")
		}
		Log.i(TAG, "launched the command daemon (task $id)")
	}

	/**
	 * The result PendingIntent for a daemon task. Mutable on S+ for the same reason Termux's client keeps it that
	 * way: Termux delivers its result by calling `pendingIntent.send(context, RESULT_OK, fillIn)` with the bundle on
	 * the *fill-in* intent, and an immutable PendingIntent refuses fill-in extras — the receiver would wake with only
	 * its own REQUEST_ID and every daemon result would read as empty. The base intent still names this app's
	 * non-exported receiver, so what Termux can change is the extras.
	 */
	private fun daemonPendingIntent(id: String): PendingIntent {
		val callback = Intent(appContext, TermuxResultReceiver::class.java)
		callback.putExtra(TermuxRunCommandClient.EXTRA_REQUEST_ID, id)
		val mutability =
			if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
		return PendingIntent.getBroadcast(
			appContext,
			daemonRequestCode.getAndIncrement(),
			callback,
			PendingIntent.FLAG_UPDATE_CURRENT or mutability,
		)
	}

	companion object {
		private const val TAG = "ClineTermuxChannel"

		/** The daemon script, packaged beside `boot.js`; placeholders are folded in per launch. */
		private const val DAEMON_ASSET = "host/termux-channel-daemon.sh"

		private const val COMMAND_LOG_LIMIT = 140

		/** What a command id may contain to ride the wire and echo back byte-identical. */
		private val WIRE_ID = Regex("[A-Za-z0-9_-]{1,64}")
	}
}