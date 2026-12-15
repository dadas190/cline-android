package ai.cline.host

import android.content.Context
import android.util.Log
import com.jcraft.jsch.ChannelShell
import java.io.OutputStream

/**
 * One interactive terminal session over SSH: a pty-backed shell channel, its stdin, and a watcher that reports when
 * the far side hangs up.
 *
 * **Why this is not [McpSshPipeServer].** That class carries MCP traffic — JSON-RPC frames, base64 over a JS bridge,
 * a refusal when a write lands before the channel is up. A terminal wants the opposite of all of that: raw bytes in
 * both directions as fast as they move, a keystroke flushed the instant it is typed, and a close reported as a
 * sentence a person can read. The shape is the same — open on a worker, push output as it lands, poll for the hangup
 * — because that shape is what JSch's channel actually supports; the plumbing around it is not worth sharing.
 *
 * **The far end is a [TerminalHandle], not a bare channel.** The terminal rides a session of its own
 * ([NativeSsh.openStandaloneTerminal]), so closing it means closing the socket underneath the channel too —
 * the handle carries that hangup, and this class never touches a JSch type directly.
 */

/**
 * One open terminal: the channel to write to and watch, and the hangup that ends it.
 *
 * The handle exists so [TerminalSession] never touches a JSch channel directly — and so a terminal on a
 * session of its own can carry the session down with it: [disconnect] closes the channel *and* the socket
 * underneath, which is the whole of what "close the shell" means when the shell owns its own connection.
 */
class TerminalHandle internal constructor(
	private val channel: ChannelShell,
	private val release: () -> Unit,
) {
	fun isClosed(): Boolean = channel.isClosed

	/**
	 * Fetched once and held: `Channel.getOutputStream()` builds a *new* buffering stream on every call, and two
	 * of them would each hold half a keystroke — the same trap [McpSshPipeServer] documents.
	 */
	fun outputStream(): OutputStream = channel.outputStream

	fun resize(cols: Int, rows: Int) = runCatching { channel.setPtySize(cols, rows, 0, 0) }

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

	/** One connection attempt: the open terminal, the stream it is written with, and how hard we are stopping it. */
	private class Attempt {
		@Volatile var handle: TerminalHandle? = null
		@Volatile var output: OutputStream? = null
		@Volatile var stopping = false
	}

	@Volatile private var current: Attempt? = null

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
				if (current === attempt) onState(State.Ended("the session ended"))
			},
			"cline-terminal-watch",
		).apply {
			isDaemon = true
			start()
		}
	}

	/** Queue bytes for the far side. `""` means they went out; anything else is why they did not. */
	fun write(bytes: ByteArray): String {
		val output = current?.output ?: return "the terminal is not connected"
		return try {
			output.write(bytes)
			// Mandatory, not defensive: JSch accumulates what it is handed and only puts a packet on the wire when
			// the buffer fills or `flush` is called — a lone keystroke would otherwise sit here until enough typed
			// behind it.
			output.flush()
			""
		} catch (error: Exception) {
			Log.d(TAG, "terminal write failed: ${error.message}")
			"writing to the terminal failed: ${error.message}"
		}
	}

	/** Tell the far side the window changed shape — the SIGWINCH `top`, `vim` and bash's redraw wait for. */
	fun resize(cols: Int, rows: Int) {
		current?.handle?.resize(cols, rows)
	}

	/** Hang up — channel and session together, through the handle. Idempotent, and safe to call before anything connected. */
	fun close() {
		current?.let { attempt ->
			attempt.stopping = true
			runCatching { attempt.handle?.disconnect() }
		}
		current = null
	}

	companion object {
		private const val TAG = "ClineTerminal"

		/** How often the watcher notices the channel is gone. */
		private const val WATCH_INTERVAL_MS = 250L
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