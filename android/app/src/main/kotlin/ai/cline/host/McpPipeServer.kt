package ai.cline.host

import android.util.Log
import java.io.IOException
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONObject

/**
 * Loopback sockets that carry MCP traffic between a stdio server and the host runtime.
 *
 * **Why this exists.** A stdio MCP server speaks JSON-RPC on stdin/stdout, forever, in both directions. The app cannot
 * fork one (the sandbox forbids executing binaries), and Termux's `RUN_COMMAND` is one-way and buffered — output arrives
 * once, when the process exits. So the pipe runs the other way: this class binds a socket on `127.0.0.1`, and the server
 * is launched (by the host, through the normal command channel) with its stdin/stdout attached to a connection *to* us:
 *
 * ```text
 * bash -lc 'exec 3<>/dev/tcp/127.0.0.1/<port>; printf <token> >&3; exec node server.js <&3 >&3'
 * ```
 *
 * **One listener per server, on the kernel's port.** `ServerSocket(0)` plus `localPort`: Android's ephemeral range is
 * already 32768-60999, so probing a number inside it races every other socket on the device, and picking a fixed one lets
 * any app that binds it first deny service. Binding before the launch is what lets port and token ride into the command
 * line, and `close()` of that one socket is the whole teardown.
 *
 * **The token gates the connection.** Any app on the device can dial another app's loopback port, so the peer must send
 * the expected token as its first line before a single protocol byte is honored; otherwise the socket is closed unread.
 * The token travels in the command line, which Termux can see — the same trust boundary a desktop stdio server already
 * lives inside: whatever can run your commands can read what they pipe.
 *
 * **Closing the socket is the kill.** EOF is how a stdio server is normally asked to stop; `close()` disconnects and
 * closes the listener, and nothing else is tracked. A server that ignores EOF outlives us only until Termux tears its
 * session down — deliberately not solved with pid files or `pkill`, which would mean killing processes this app cannot
 * prove it started.
 */
class McpPipeServer {

	/** One accepted connection: the listener, the socket, and how hard we are trying to stop reading it. */
	private class Pipe(val id: String, val listening: ServerSocket, val token: String) {
		@Volatile var socket: Socket? = null

		@Volatile var stopping = false

		@Synchronized
		fun close() {
			stopping = true
			runCatching { socket?.close() }
			runCatching { listening.close() }
		}
	}

	private val pipes = ConcurrentHashMap<String, Pipe>()
	private val random = SecureRandom()

	/** Hands bytes / the close back to JS. Set by [ClineHostEngine] once a runtime exists to call into. */
	@Volatile
	var sink: ((id: String, base64: String) -> Unit)? = null

	@Volatile
	var closer: ((id: String, reason: String) -> Unit)? = null

	/**
	 * Bind a listener for `id` and answer `{port, token}` — or `{error}` when loopback cannot be bound at all (a VPN or
	 * firewall profile that owns it). Synchronous on purpose: binding is instant, and the caller needs the port and token
	 * to build the command that dials in.
	 */
	fun open(id: String): String {
		close(id)
		return try {
			val listening = ServerSocket(0, 4, InetAddress.getByName(LOOPBACK))
			val pipe = Pipe(id, listening, token())
			pipes[id] = pipe
			Thread({ acceptLoop(pipe) }, "cline-mcp-$id").apply {
				isDaemon = true
				start()
			}
			Log.i(TAG, "$id listening on 127.0.0.1:${listening.localPort}")
			JSONObject().put("port", listening.localPort).put("token", pipe.token).toString()
		} catch (error: IOException) {
			Log.w(TAG, "$id cannot bind a loopback listener", error)
			errorJson("could not bind a loopback socket for $id: ${error.message}")
		}
	}

	/** Queue base64 for the peer. "" on success; anything else is why it failed, which is why JS then closes the pipe. */
	fun write(id: String, base64: String): String {
		val pipe = pipes[id] ?: return "no pipe named $id"
		val connection = pipe.socket ?: return "nothing has connected to $id yet"
		return try {
			connection.getOutputStream().write(DECODER.decode(base64))
			connection.getOutputStream().flush()
			""
		} catch (error: IOException) {
			Log.d(TAG, "$id write failed: ${error.message}")
			"writing to $id failed: ${error.message}"
		} catch (error: IllegalArgumentException) {
			"the payload for $id was not base64"
		}
	}

	/** Drop the connection and the listener. Idempotent, and safe for an id that never existed. */
	fun close(id: String) {
		pipes.remove(id)?.close()
	}

	/** Close everything — engine teardown. */
	fun shutdown() {
		for (id in pipes.keys.toList()) close(id)
	}

	private fun acceptLoop(pipe: Pipe) {
		val connection = try {
			pipe.listening.accept()
		} catch (error: IOException) {
			if (!pipe.stopping) Log.d(TAG, "${pipe.id}: nobody dialled in (${error.message})")
			// Only this pipe's own slot. Re-opening an id closes the previous listener, whose accept thread wakes here a beat
			// later — removing by name at that point would drop the *new* pipe that is now registered under it, and the host
			// would be told "no pipe named x" for a socket that is listening fine.
			if (pipes[pipe.id] === pipe) {
				pipes.remove(pipe.id)
			}
			return
		}
		try {
			val peer = connection.inetAddress
			if (peer == null || !peer.isLoopbackAddress) {
				Log.w(TAG, "${pipe.id}: refused a dial-in from ${peer?.hostAddress}")
				return
			}
			// A peer that never proves the token gets nothing back and no more of its time: it is not this server.
			connection.soTimeout = HANDSHAKE_TIMEOUT_MS
			val offered = connection.getInputStream().readTokenLine()
			if (offered?.trim() != pipe.token) {
				Log.w(TAG, "${pipe.id}: dial-in did not present the token; closing")
				return
			}
			connection.soTimeout = 0
			pipe.socket = connection
			Log.i(TAG, "${pipe.id}: connected (peer port ${connection.port})")
			readLoop(pipe, connection)
		} catch (error: Exception) {
			Log.d(TAG, "${pipe.id}: handshake failed: ${error.message}")
		} finally {
			runCatching { connection.close() }
			if (pipes[pipe.id] === pipe) {
				pipes.remove(pipe.id)
				closer?.invoke(pipe.id, "the server closed the connection")
			}
		}
	}

	private fun readLoop(pipe: Pipe, connection: Socket) {
		val input = connection.getInputStream()
		val chunk = ByteArray(READ_CHUNK_BYTES)
		while (!pipe.stopping) {
			val read = try {
				input.read(chunk)
			} catch (error: InterruptedIOException) {
				continue
			} catch (error: IOException) {
				return
			}
			if (read < 0) {
				return
			}
			if (read > 0) {
				sink?.invoke(pipe.id, ENCODER.encodeToString(chunk.copyOfRange(0, read)))
			}
		}
	}

	private fun token(): String {
		val bytes = ByteArray(TOKEN_BYTES)
		random.nextBytes(bytes)
		return bytes.joinToString("") { "%02x".format(it) }
	}

	/**
	 * Read the token line without a [java.io.BufferedReader], which would swallow the protocol bytes that follow it into
	 * its own buffer and hand the JSON-RPC stream to nobody.
	 */
	private fun java.io.InputStream.readTokenLine(): String? {
		val buffer = ByteArray(HANDSHAKE_MAX_BYTES + 1)
		var length = 0
		while (length < HANDSHAKE_MAX_BYTES) {
			val byte = read()
			if (byte == -1) {
				return if (length == 0) null else String(buffer, 0, length, Charsets.UTF_8)
			}
			if (byte == '\n'.code) {
				return String(buffer, 0, length, Charsets.UTF_8)
			}
			buffer[length++] = byte.toByte()
		}
		return String(buffer, 0, length, Charsets.UTF_8)
	}

	private fun errorJson(message: String): String = JSONObject().put("error", message).toString()

	private companion object {
		private const val TAG = "ClineMcpPipe"
		private const val LOOPBACK = "127.0.0.1"

		/**
		 * The JDK codec rather than `android.util.Base64`. Both exist on device (`minSdk` 26), but only this one works in a
		 * JVM unit test: `android.util.Base64` is a stub in the test android.jar and answers null, which would make every
		 * assertion about bytes travelling through a pipe vacuous. The encoder does not wrap lines, which is what
		 * `Base64.NO_WRAP` meant; the decoder is the tolerant MIME variant so a peer that pads or wraps still lands.
		 */
		private val ENCODER: Base64.Encoder = Base64.getEncoder()
		private val DECODER: Base64.Decoder = Base64.getMimeDecoder()

		/** A dial-in that has not offered the token this fast is not our server. */
		private const val HANDSHAKE_TIMEOUT_MS = 15_000
		private const val HANDSHAKE_MAX_BYTES = 256
		private const val TOKEN_BYTES = 16
		private const val READ_CHUNK_BYTES = 16 * 1024
	}
}
