package ai.cline.host

import android.util.Log
import com.jcraft.jsch.ChannelExec
import java.io.IOException
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONObject

/** A channel's bytes as JSch's reader thread hands them over: the slice, its offset, and its length. */
internal typealias ChannelSink = (ByteArray, Int, Int) -> Unit

/**
 * Exec channels that carry MCP traffic between a stdio server running on a remote host and the host runtime.
 *
 * **Why this exists alongside [McpPipeServer].** That class binds a loopback socket and waits for the server to dial
 * into it, which works exactly as long as the server can reach `127.0.0.1` on the phone. On an SSH workspace it never
 * can — the server is on someone else's machine — so the pipe runs the other way round: this app already holds an SSH
 * session for the workspace, and an exec channel on that session *is* the server's stdin and stdout.
 *
 * ```text
 * app : session.openChannel("exec") -> sh -c 'cd <cwd>; exec node server.js'
 *       stdout pushed in as it arrives, stdin written as the host sends it
 * ```
 *
 * **No port, no token, no dial-in.** The loopback arrangement needs both because the direction is inward and any app
 * on the phone can dial another app's loopback port. Here the connection is outward, over a session already
 * authenticated with a key in this app's private storage, so there is nothing to prove and nothing to bind.
 *
 * **Opening is asynchronous, and that is the point.** A channel is a TCP connection and a key exchange — seconds on a
 * cold phone — and the caller is the host thread that also carries webview frames. So [open] answers at once and the
 * channel is opened on a worker; a server that never arrives is reported through [closer], the same seam a dial-in
 * that never arrives already uses. Until the channel is up [write] answers non-empty — the same sentence the loopback
 * path gives — and `exec/pipe.ts` reads any refusal that lands before the first successful write as "try again shortly",
 * so the bytes stay queued instead of being dropped.
 *
 * **stderr arrives on the channel, not in a file.** The loopback path has to point stderr at a log because bash needs
 * somewhere to put it and stdout belongs to the protocol. An exec channel has a second stream, so it is kept here as
 * a tail and quoted in the close reason — which answers "why did this server die" without a file anyone has to go and
 * open on a machine they may not have a shell on.
 *
 * **Closing the channel is the kill**, exactly as closing the socket is: sshd tears down the process when the channel
 * goes. A server that ignores it outlives us only until the session ends.
 */
class McpSshPipeServer(
	/** Where the far side is — the machine a server died on is half of every sentence worth reporting. */
	private val destination: String,
	/**
	 * Starts the command on a channel and says where its two streams go. Returns the connected channel, or the reason one
	 * could not be opened.
	 *
	 * A parameter rather than a call into [NativeSsh] so this class can be pinned **without an Android Context**, the way
	 * [JsonRecords] and [SshConnectionStore] are: the channel itself needs a device, a reachable host and a key in private
	 * storage, and none of that is what can quietly break here. What can is the lifecycle around it: a write that arrives
	 * before the channel is up has to be answered with a refusal, and never with an empty string. The queue in
	 * `exec/pipe.ts` reads the first success as "connected" and stops retrying, so a bare "" here would mark the pipe
	 * live and hand the SDK an `initialize` that went nowhere — the far side waits for a request nobody sent, and nothing
	 * on either side of the wall says so.
	 */
	private val channelOpener: (String, ChannelSink, ChannelSink) -> Pair<ChannelExec?, String?>,
) {

	/** One channel: the exec channel itself, the stream it is written with, and how hard we are stopping it. */
	private class Pipe(val id: String) {
		@Volatile var channel: ChannelExec? = null

		/**
		 * Fetched once and held. `ChannelExec.getOutputStream()` builds a **new** buffering stream on every call, and
		 * two of them would each hold half a JSON-RPC frame and interleave both halves onto the wire.
		 */
		@Volatile var output: java.io.OutputStream? = null

		@Volatile var stopping = false

		/** The far side's stderr, kept as a tail — see the class comment for why it is not a file. */
		private val stderr = StderrTail(STDERR_TAIL_CHARS)

		fun rememberStderr(chunk: String) {
			stderr.append(chunk)
		}

		fun stderrTail(): String = stderr.value()
	}

	private val pipes = ConcurrentHashMap<String, Pipe>()

	/** Hands bytes / the close back to JS. Set by [ClineHostEngine] once a runtime exists to call into. */
	@Volatile
	var sink: ((id: String, base64: String) -> Unit)? = null

	@Volatile
	var closer: ((id: String, reason: String) -> Unit)? = null

	/**
	 * Start `requestJson`'s command on a channel and answer `{channel: true}` — or `{error}` when the request is unusable.
	 *
	 * Synchronous, but only for the answer: opening a channel is a TCP connection and a key exchange, so it happens on a
	 * worker and a failure arrives through [closer] like a server that never dialled in. Blocking here would stall the host
	 * thread that carries webview frames for as long as the far side takes to accept.
	 */
	fun open(id: String, requestJson: String): String {
		close(id)
		val request = try {
			JSONObject(requestJson)
		} catch (error: Exception) {
			return errorJson("malformed pipe request for $id: ${error.message}")
		}
		val command = request.optString("command")
		if (command.isBlank()) {
			return errorJson("a remote stdio pipe needs a command to run")
		}
		val pipe = Pipe(id)
		pipes[id] = pipe
		val worker = Thread({ connect(pipe, command) }, "cline-mcp-ssh-$id")
		worker.isDaemon = true
		worker.start()
		Log.i(TAG, "$id will run on $destination")
		// No port and no token: there is nothing to dial into and nobody to authenticate to. JS only needs to know the pipe
		// exists — the bytes arrive on `__clineMcpPipeData` whenever the channel is up.
		return JSONObject().put("channel", true).toString()
	}

	private fun connect(pipe: Pipe, command: String) {
		val (channel, reason) = channelOpener(
			command,
			{ bytes, offset, length ->
				// A pipe already being torn down has nobody to send to, and encoding its last bytes would only hand JS a
				// server that is a beat from being closed anyway.
				if (!pipe.stopping) {
					sink?.invoke(pipe.id, ENCODER.encodeToString(bytes.copyOfRange(offset, offset + length)))
				}
			},
			{ bytes, offset, length ->
				pipe.rememberStderr(String(bytes, offset, length, Charsets.UTF_8))
			},
		)
		if (channel == null) {
			fail(pipe, reason ?: "could not open a channel to $destination")
			return
		}
		if (pipe.stopping) {
			// Closed while the channel was being opened. The request is already gone, so tear it down rather than leave a
			// server running that nobody will ever talk to.
			runCatching { channel.disconnect() }
			return
		}
		pipe.channel = channel
		pipe.output = try {
			channel.outputStream
		} catch (error: Exception) {
			Log.w(TAG, "${pipe.id}: the channel opened but has no writable stream", error)
			null
		}
		if (pipe.output == null) {
			fail(pipe, "the channel to $destination opened but cannot be written to")
			return
		}
		Log.i(TAG, "${pipe.id}: channel open on $destination")
		watch(pipe, channel)
	}

	/**
	 * Report a pipe that never came up, and drop it — but only while it is still the one registered under its id.
	 *
	 * Re-opening an id replaces the entry, and a worker from the first attempt can still be on its way here; removing by
	 * name at that point would drop the *new* pipe and leave the host told "no pipe named x" about a channel that is open and
	 * working. The same guard `McpPipeServer.acceptLoop` uses.
	 */
	private fun fail(pipe: Pipe, reason: String) {
		if (pipes[pipe.id] !== pipe) {
			return
		}
		pipes.remove(pipe.id)
		Log.w(TAG, "${pipe.id}: $reason")
		closer?.invoke(pipe.id, reason)
	}

	/**
	 * Report the channel going away, once, with the far side's own words.
	 *
	 * Polling rather than a callback because JSch publishes no channel-close event, and the alternative — inferring it from
	 * our output stream being closed — is a detail of `IO.out_close` rather than a promise. A quarter second of latency on
	 * noticing a dead server is nothing: the write path finds out sooner whenever the host has anything to say, and this is
	 * what tells it when the server simply finished.
	 */
	private fun watch(pipe: Pipe, channel: ChannelExec) {
		Thread({
			while (!pipe.stopping && !channel.isClosed) {
				try {
					Thread.sleep(WATCH_INTERVAL_MS)
				} catch (error: InterruptedException) {
					Thread.currentThread().interrupt()
					return@Thread
				}
			}
			if (pipe.stopping) {
				return@Thread
			}
			val status = channel.exitStatus
			val tail = pipe.stderrTail()
			fail(
				pipe,
				when {
					status >= 0 && tail.isNotEmpty() -> "the server exited with code $status: $tail"
					status >= 0 -> "the server exited with code $status"
					tail.isNotEmpty() -> "the server closed the connection: $tail"
					else -> "the server closed the connection"
				},
			)
		}, "cline-mcp-ssh-watch-${pipe.id}").apply {
			isDaemon = true
			start()
		}
	}

	/**
	 * Queue base64 for the server. "" means the bytes went out; anything else is why they did not. The wording is shared
	 * with [McpPipeServer] so a failure reads the same on either transport: `exec/pipe.ts` retries it while nothing has
	 * landed yet, and treats it as fatal once something has.
	 */
	fun write(id: String, base64: String): String {
		val pipe = pipes[id] ?: return "no pipe named $id"
		val output = pipe.output ?: return "nothing has connected to $id yet"
		return try {
			output.write(DECODER.decode(base64))
			// Mandatory, not defensive. JSch accumulates what it is handed and only puts a packet on the wire when the
			// buffer fills or `flush` is called, so an unflushed request would sit here until enough bytes piled up behind it
			// — which for a lone `initialize` is never.
			output.flush()
			""
		} catch (error: IOException) {
			Log.d(TAG, "$id write failed: ${error.message}")
			"writing to $id failed: ${error.message}"
		} catch (error: IllegalArgumentException) {
			"the payload for $id was not base64"
		}
	}

	/** Hang up. Idempotent, and safe for an id that never existed. */
	fun close(id: String) {
		pipes.remove(id)?.let { pipe ->
			pipe.stopping = true
			runCatching { pipe.channel?.disconnect() }
		}
	}

	/** Close everything — engine teardown. */
	fun shutdown() {
		// Snapshot through the array form of the entry set rather than walking `pipes.keys`: a concurrent map's
		// iterators are weakly consistent, and a worker thread removing its own pipe mid-walk can invalidate the
		// walk outright — a `NoSuchElementException` out of `KeyIterator.next`, seen for real in teardown when a
		// gated worker was still closing its pipe. The array conversion does not iterate, and `close` on an
		// already-gone id is a no-op, so the snapshot going stale in the meantime is harmless.
		for (id in HashMap(pipes).keys) close(id)
	}

	private fun errorJson(message: String): String = JSONObject().put("error", message).toString()

	private companion object {
		private const val TAG = "ClineMcpSshPipe"

		/**
		 * The JDK codec rather than `android.util.Base64`, for the reason [McpPipeServer] gives: both exist on device but
		 * only this one works in a JVM unit test, where `android.util.Base64` is a stub that answers null.
		 */
		private val ENCODER: Base64.Encoder = Base64.getEncoder()
		private val DECODER: Base64.Decoder = Base64.getMimeDecoder()

		/** How often the watcher notices the channel is gone. */
		private const val WATCH_INTERVAL_MS = 250L

		/** How much of the far side's stderr is kept to answer "why did this die". */
		private const val STDERR_TAIL_CHARS = 4_000
	}
}

/**
 * The last `cap` characters of a stream.
 *
 * A tail and not a head, because the interesting part of a server's stderr is what killed it: the startup banner is the
 * first thing written and the least useful, and keeping the first N characters would drop exactly the line the close reason
 * has to quote. Trimming from the front is O(cap) per append, which at a few kilobytes is nothing next to the JSON-RPC it
 * is guarding — and it is bounded, which is the whole point: this is the only copy of the far side's complaints, and an
 * unbounded one on a phone is how a chatty server fills storage.
 */
internal class StderrTail(private val cap: Int) {
	private val text = StringBuilder()

	@Synchronized
	fun append(chunk: String) {
		text.append(chunk)
		if (text.length > cap) {
			text.delete(0, text.length - cap)
		}
	}

	@Synchronized
	fun value(): String = text.toString().trim()
}
