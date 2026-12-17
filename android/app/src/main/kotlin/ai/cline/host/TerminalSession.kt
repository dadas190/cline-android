package ai.cline.host

import android.content.Context
import android.util.Log
import java.io.OutputStream
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One interactive terminal session: a shell channel over a pty — an SSH one ([NativeSsh.openStandaloneTerminal])
 * or a loopback socket one ([SocketShell]) — its stdin, and a watcher that reports when the far side hangs up.
 *
 * **Why this is not [McpSshPipeServer].** That class carries MCP traffic — JSON-RPC frames, base64 over a JS bridge,
 * a refusal when a write lands before the channel is up. A terminal wants the opposite of all of that: raw bytes in
 * both directions as fast as they move, a keystroke flushed the instant it is typed, and a close reported as a
 * sentence a person can read. The shape is the same — open on a worker, push output as it lands, poll for the hangup
 * — because that shape is what JSch's channel actually supports; the plumbing around it is not worth sharing.
 *
 * **The far end is a [TerminalHandle], not a bare channel.** The terminal rides a session of its own — an
 * SSH one ([NativeSsh.openStandaloneTerminal]), whose hangup closes the socket underneath the channel too —
 * while the loopback socket shell rides one connection of its own ([SocketShell]). Either way the handle
 * carries that hangup, and this class never touches a transport type directly.
 */

/**
 * One open terminal: the way to ask whether the far side is gone, how to resize it, the stream it is written with,
 * and the hangup that ends it.
 *
 * The handle exists so [TerminalSession] never touches a JSch channel directly — and so a terminal on a
 * session of its own can carry the session down with it: [disconnect] closes the channel *and* the socket
 * underneath, which is the whole of what "close the shell" means when the shell owns its own connection.
 *
 * **Why probes and not a channel.** The obvious liveness flag — the channel's own `isClosed` — only flips on a
 * proper channel-close exchange, and a transport that dies mid-path (a phone's Wi-Fi handing off, a NAT dropping
 * the mapping) never sends one: the flag reads "open" for as long as anyone watches, which is exactly how a shell
 * came to sit at "ready" while every write to it failed. So [isClosedProbe] is the wiring's decision — the
 * production probe is the channel's flag *or* the session's — and this class stays a seam the tests can drive.
 */
class TerminalHandle internal constructor(
	private val isClosedProbe: () -> Boolean,
	private val resizeProbe: (cols: Int, rows: Int) -> Unit,
	private val streamProvider: () -> OutputStream,
	private val release: () -> Unit,
) {
	fun isClosed(): Boolean = isClosedProbe()

	/**
	 * Fetched once and held: the provider builds a *new* buffering stream on every call, and two of them would
	 * each hold half a keystroke — the same trap [McpSshPipeServer] documents.
	 */
	fun outputStream(): OutputStream = streamProvider()

	fun resize(cols: Int, rows: Int) = runCatching { resizeProbe(cols, rows) }

	fun disconnect() = release()
}
class TerminalSession(
	private val destination: String,
	/**
	 * Starts the channel and says where its output goes. A parameter rather than a call into [NativeSsh] for the
	 * reason [McpSshPipeServer] takes one: the lifecycle around the channel — the hangup, the write that lands
	 * before the channel is up — is what can quietly break here, and none of it needs a device to test.
	 */
	private val channelOpener: (cols: Int, rows: Int, onOutput: (ByteArray, Int, Int) -> Unit) -> Pair<TerminalHandle?, String?>,
	private val onOutput: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
	private val onState: (State) -> Unit,
) {

	/** What the page shows: connecting, the far side's prompt, or the sentence for why it is gone. */
	sealed class State {
		data object Connecting : State()
		data object Ready : State()
		data class Ended(val reason: String) : State()
	}

	/** One connection attempt: the open terminal, the stream it is written with, how hard we are stopping it,
	 *  and whether its death has already been reported. */
	private class Attempt {
		@Volatile var handle: TerminalHandle? = null
		@Volatile var output: OutputStream? = null
		@Volatile var stopping = false

		/** The watcher and a failed write can discover the same death at the same moment; a reconnect must be
		 *  scheduled exactly once, so the report is claimed with a compare-and-set. */
		val deathReported = AtomicBoolean(false)
	}

	@Volatile private var current: Attempt? = null

	/** What the writer owes the far side: keystrokes in the order they were typed, and the occasional resize.
	 *  Both are channel requests — socket writes — and both are asked for from the UI thread. */
	private sealed class Outbound {
		abstract val attempt: Attempt
		class Bytes(override val attempt: Attempt, val data: ByteArray) : Outbound()
		class Resize(override val attempt: Attempt, val cols: Int, val rows: Int) : Outbound()
	}

	private val outbound = LinkedBlockingQueue<Outbound>()

	@Volatile private var writerRunning = true

	/**
	 * The one thread that owns every socket write the terminal makes.
	 *
	 * **Why this thread exists.** JSch's channel write is a socket write, and Android refuses socket writes
	 * from the main thread — `NetworkOnMainThreadException`, every keystroke, on every release. That is the
	 * "connected, prompt visible, typing does nothing" bug in its entirety: the input path was always correct,
	 * the bytes simply never left the phone. (The diagnostic line showed `Already closed` instead, because that
	 * was the *last* failure — on a dead session JSch's own closed check throws before the socket write is ever
	 * reached — and the healthy-session exception it overwrote was the real story.)
	 *
	 * So the UI enqueues and this thread flushes. One thread keeps the bytes in order without any locking
	 * beyond the queue itself, and a write that fails still ends the session exactly as before — only discovered
	 * a queue-cycle later, which for reconnect purposes is the same thing. The resize rides along because
	 * `setPtySize` is the same kind of socket write the same caller was asking for.
	 */
	private val writerThread = Thread(
		{
			while (writerRunning) {
				val item = outbound.poll(WRITER_POLL_MS, TimeUnit.MILLISECONDS) ?: continue
				val attempt = item.attempt
				if (attempt.stopping) continue
				if (item is Outbound.Bytes && attempt.output == null) continue
				try {
					when (item) {
						is Outbound.Bytes -> {
							val output = attempt.output ?: continue
							output.write(item.data)
							// Mandatory, not defensive: JSch accumulates what it is handed and only puts a packet
							// on the wire when the buffer fills or `flush` is called — a lone keystroke would
							// otherwise sit here until enough typed behind it.
							output.flush()
						}

						is Outbound.Resize -> attempt.handle?.resize(item.cols, item.rows)
					}
				} catch (error: Exception) {
					Log.d(TAG, "terminal write failed: ${error.message}")
					// A write that could not even be handed to JSch is the most honest liveness probe there is.
					// The watcher's flags can keep reading "alive" for minutes after the transport is gone — the
					// channel's closed flag waits for a close exchange a mid-path death never sends, and the
					// session's own flag only flips when its read loop happens to wake — so the keystroke that
					// failed is what ends the session here, once, and the shell's auto-reconnect picks up the
					// pieces.
					reportEnded(attempt, "the session ended — the last write failed: ${error.message}")
				}
			}
		},
		"cline-terminal-writer",
	).apply {
		isDaemon = true
		start()
	}

	/**
	 * Open the channel and report through [onState] as the connection comes up or fails. The open itself is a TCP
	 * connection and a key exchange — seconds on a cold phone — so it happens on a worker and the caller gets the
	 * [State.Connecting] immediately, the same seam [McpSshPipeServer.open] uses.
	 */
	fun connect(cols: Int, rows: Int) {
		close()
		val attempt = Attempt()
		current = attempt
		onState(State.Connecting)
		val worker = Thread(
			{
				val (handle, reason) = channelOpener(cols, rows) { bytes, offset, length ->
					// A slice of a buffer JSch reuses on the next packet: the consumer copies what it keeps.
					if (!attempt.stopping) onOutput(bytes, offset, length)
				}
				attempt.handle = handle
				if (handle == null) {
					if (current === attempt) onState(State.Ended(reason ?: "could not open a terminal to $destination"))
					return@Thread
				}
				attempt.output = try {
					handle.outputStream()
				} catch (error: Exception) {
					null
				}
				if (attempt.stopping) {
					handle.disconnect()
					return@Thread
				}
				if (attempt.output == null) {
					handle.disconnect()
					if (current === attempt) {
						onState(State.Ended("the terminal to $destination opened but cannot be written to"))
					}
					return@Thread
				}
				Log.i(TAG, "terminal open on $destination")
				if (current === attempt) onState(State.Ready)
				watch(attempt)
			},
			"cline-terminal-$destination",
		)
		worker.isDaemon = true
		worker.start()
	}

	/**
	 * Report the channel going away, once. Polling rather than a callback because JSch publishes no channel-close
	 * event — the same quarter-second latency [McpSshPipeServer] accepts, and the write path finds out sooner
	 * whenever there is anything to type.
	 */
	private fun watch(attempt: Attempt) {
		val handle = attempt.handle ?: return
		Thread(
			{
				while (!attempt.stopping && !handle.isClosed()) {
					try {
						Thread.sleep(WATCH_INTERVAL_MS)
					} catch (error: InterruptedException) {
						Thread.currentThread().interrupt()
						return@Thread
					}
				}
				if (attempt.stopping) return@Thread
				reportEnded(attempt, "the session ended")
			},
			"cline-terminal-watch",
		).apply {
			isDaemon = true
			start()
		}
	}

	/** Hand bytes to the writer for the far side. `""` means the writer took them; anything else is why they
	 *  were not taken. A write that later fails on the wire is not merely reported — it is treated as the death
	 *  it is: the session ends, and the shell reconnects. */
	fun write(bytes: ByteArray): String {
		val attempt = current ?: return "the terminal is not connected"
		attempt.output ?: return "the terminal is not connected"
		if (!writerRunning) return "the terminal is closed"
		outbound.add(Outbound.Bytes(attempt, bytes))
		return ""
	}

	/** Tell the far side the window changed shape — the SIGWINCH `top`, `vim` and bash's redraw wait for. Queued
	 *  to the writer like every other byte: `setPtySize` is a channel request, which is a socket write, and the
	 *  caller is the UI thread. */
	fun resize(cols: Int, rows: Int) {
		val attempt = current ?: return
		if (!writerRunning) return
		outbound.add(Outbound.Resize(attempt, cols, rows))
	}

	/** Report [State.Ended] for [attempt] exactly once, and only while it is still the current attempt — the
	 *  watcher's poll and a failed write are two witnesses to one death, and the shell must reconnect once. */
	private fun reportEnded(attempt: Attempt, reason: String) {
		if (current !== attempt) return
		if (!attempt.deathReported.compareAndSet(false, true)) return
		onState(State.Ended(reason))
	}

	/** Hang up — channel and session together, through the handle. Idempotent, and safe to call before anything connected. */
	fun close() {
		current?.let { attempt ->
			attempt.stopping = true
			runCatching { attempt.handle?.disconnect() }
		}
		current = null
	}

	/** Stop for good: the writer thread exits at its next poll and the queue is dropped. Use when a tab closes
	 *  for the last time — a reconnect keeps the same writer, because the session outlives its attempts. */
	fun shutdown() {
		close()
		writerRunning = false
		outbound.clear()
	}

	companion object {
		private const val TAG = "ClineTerminal"

		/** How often the watcher notices the channel is gone. */
		private const val WATCH_INTERVAL_MS = 250L

		/** How long the writer sleeps between queue polls when idle — also how quickly [shutdown] takes effect. */
		private const val WRITER_POLL_MS = 250L
	}
}

/** The production wiring: a session whose terminal opens through [NativeSsh.openStandaloneTerminal] — a
 *  session of the terminal's own, off the cache the agent's commands churn. */
fun terminalSessionFor(
	context: Context,
	connection: SshConnection,
	onOutput: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
	onState: (TerminalSession.State) -> Unit,
): TerminalSession = TerminalSession(
	destination = NativeSsh.describe(connection),
	channelOpener = { cols, rows, sink -> NativeSsh.openStandaloneTerminal(context, connection, cols, rows, sink) },
	onOutput = onOutput,
	onState = onState,
)