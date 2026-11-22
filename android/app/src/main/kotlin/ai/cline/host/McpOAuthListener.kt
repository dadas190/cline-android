package ai.cline.host

import android.util.Log
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * A loopback HTTP listener for one MCP OAuth redirect.
 *
 * **Why this exists.** Signing in to a remote MCP server is a browser dance: the provider redirects back to
 * `http://127.0.0.1:<port>/mcp/oauth/callback?code=…&state=…`, and whoever is signing in must be listening when that happens.
 * Every other Cline host listens with `node:http`. The host runtime here is a Javet isolate — libuv never runs, so
 * `http.createServer().listen()` binds nothing and the flow would wait out its five-minute timeout while the user looks at a
 * browser page that cannot connect. Kotlin has real threads, so this class holds the socket and hands the query parameters to
 * JS through `__clineSettleMcpOAuth`, where `mcp/oauth-listener.ts` turns them into the payload core expects.
 *
 * **What it deliberately does not do:** nothing of the protocol. Discovery, dynamic client registration, PKCE, the state
 * value, the token exchange and where tokens get written all stay in `@cline/core`. This is a socket with a parser in front of
 * it, and its response rules mirror core's own server so a provider behaves the same here as on a desktop: anything off the
 * callback path (a favicon probe, which Chrome sends constantly) answers 404 and the flow keeps waiting; a request with no
 * code, or a state that does not match, answers 400 and also keeps waiting; only a usable callback settles and closes.
 *
 * **Loopback only, one flow at a time, and it always dies.** A peer that is not on 127.0.0.1 is closed unread. Each listener
 * serves one settle then closes, and a watchdog closes it after the flow's own budget so a browser tab left open forever — or
 * an isolate that died mid-flow — cannot strand a bound port for the life of the process.
 */
class McpOAuthListener {

	/** One in-flight sign-in: its socket, where the redirect must land, and how hard we are trying to stop. */
	private class Listening(
		val id: String,
		val server: ServerSocket,
		val callbackPath: String,
		val expectedState: String?,
	) {
		@Volatile
		var stopping = false

		@Synchronized
		fun close() {
			stopping = true
			runCatching { server.close() }
		}
	}

	private val listeners = ConcurrentHashMap<String, Listening>()
	private val workers = Executors.newCachedThreadPool()
	private val watchdogs: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()

	/** Hands the redirect's query parameters back to JS. Set by [ClineHostEngine] once a runtime exists. */
	@Volatile
	var deliver: ((id: String, payloadJson: String) -> Unit)? = null

	/**
	 * Bind a listener for `id` and answer `{port}` — or `{error}` when loopback cannot be bound at all (a work-profile VPN or
	 * firewall app that owns it). Synchronous because binding is instant and JS needs the port to build the redirect URI
	 * before it opens the browser.
	 *
	 * Request: `{ports: [1456, …], callbackPath: "/mcp/oauth/callback", expectedState?: string, timeoutMs?: number}`.
	 */
	fun open(id: String, requestJson: String): String {
		close(id)
		val request = try {
			JSONObject(requestJson)
		} catch (error: Exception) {
			return errorJson("the sign-in request could not be read: ${error.message}")
		}
		val callbackPath = request.optString("callbackPath", DEFAULT_CALLBACK_PATH)
		val expectedState = request.optString("expectedState").takeIf { it.isNotEmpty() }
		val timeoutMs = request.optLong("timeoutMs", DEFAULT_TIMEOUT_MS.toLong())
		val ports = ArrayList<Int>()
		val requested = request.optJSONArray("ports")
		if (requested != null) {
			for (index in 0 until requested.length()) {
				val port = requested.optInt(index)
				if (port in 1..65535) {
					ports.add(port)
				}
			}
		}
		if (ports.isEmpty()) {
			ports.add(0)
		}

		var bound: Listening? = null
		var lastError: Exception? = null
		for (port in ports) {
			try {
				bound = Listening(id, ServerSocket(port, 4, InetAddress.getByName(LOOPBACK)), callbackPath, expectedState)
				break
			} catch (error: Exception) {
				lastError = error
			}
		}
		if (bound == null) {
			return errorJson(
				"Could not bind a loopback port for the sign-in (${lastError?.message}). A VPN or firewall app that owns " +
					"loopback reads like this; put an access token in this server's headers instead of signing in.",
			)
		}
		val listening = bound
		listeners[id] = listening
		Log.i(TAG, "$id: listening on http://$LOOPBACK:${listening.server.localPort}$callbackPath")
		workers.execute { acceptLoop(listening) }

		if (timeoutMs > 0) {
			watchdogs.schedule({
				if (listeners[id] === listening) {
					Log.i(TAG, "$id: gave up waiting for the redirect; closing the listener")
					close(id)
				}
			}, timeoutMs, TimeUnit.MILLISECONDS)
		}
		return JSONObject().put("port", listening.server.localPort).toString()
	}

	/** Release a listener. Idempotent, and safe for one that already settled. */
	@Synchronized
	fun close(id: String) {
		listeners.remove(id)?.close()
	}

	/** Close everything — the app is going away. */
	fun shutdown() {
		for (id in listeners.keys.toList()) {
			close(id)
		}
		watchdogs.shutdownNow()
		workers.shutdownNow()
	}

	private fun acceptLoop(listening: Listening) {
		while (!listening.stopping) {
			val connection = try {
				listening.server.accept()
			} catch (error: IOException) {
				// The normal exit: `close()` closed the socket under a blocking accept.
				return
			}
			handle(listening, connection)
			if (listeners[listening.id] !== listening) {
				return
			}
		}
	}

	/**
	 * Serve one request on one connection.
	 *
	 * Chrome sends a favicon request alongside the redirect and may retry the page, so a request that is not this flow's
	 * callback is answered and dismissed rather than treated as an outcome. The socket is always closed after replying: the
	 * response says `Connection: close`, and leaving it open would let a keep-alive connection deliver a *later* flow's
	 * redirect to a listener that has already finished.
	 */
	private fun handle(listening: Listening, connection: Socket) {
		try {
			val peer = connection.inetAddress
			if (peer == null || !peer.isLoopbackAddress) {
				Log.w(TAG, "${listening.id}: refused a redirect from ${peer?.hostAddress}")
				return
			}
			connection.soTimeout = REQUEST_TIMEOUT_MS
			val requestLine = connection.inputStream.readRequestLine() ?: return
			val parts = requestLine.split(' ')
			if (parts.size < 2) {
				Log.d(TAG, "${listening.id}: not an HTTP request line; ignoring")
				return
			}
			val target = parts[1]
			val path = target.substringBefore('?')
			if (path != listening.callbackPath) {
				// A favicon probe or a stray navigation. Answering keeps Chrome from showing an error page over a flow that
				// is still perfectly good.
				respond(connection.outputStream, 404, "text/plain; charset=utf-8", "Not found")
				return
			}

			val query = parseQuery(target.substringAfter('?', ""))
			val code = query["code"]
			val state = query["state"]
			val provider = query["provider"]
			val failure = query["error"]

			if (!failure.isNullOrEmpty()) {
				// The user declined, or the provider refused. Both are an answer: keeping the wait running would only end in
				// a timeout that says less than this does.
				respond(connection.outputStream, 400, "text/plain; charset=utf-8", "Authentication failed: $failure")
				deliver?.invoke(listening.id, JSONObject().put("error", failure).toString())
				close(listening.id)
				return
			}
			if (code.isNullOrEmpty()) {
				respond(connection.outputStream, 400, "text/plain; charset=utf-8", "Missing authorization code")
				return
			}
			if (listening.expectedState != null && state != listening.expectedState) {
				respond(connection.outputStream, 400, "text/plain; charset=utf-8", "State mismatch")
				Log.w(TAG, "${listening.id}: callback arrived with the wrong state; ignoring")
				return
			}

			respond(connection.outputStream, 200, "text/html; charset=utf-8", SUCCESS_HTML)
			val payload = JSONObject().put("code", code)
			if (!state.isNullOrEmpty()) {
				payload.put("state", state)
			}
			if (!provider.isNullOrEmpty()) {
				payload.put("provider", provider)
			}
			Log.i(TAG, "${listening.id}: got the redirect; handing it to the runtime")
			deliver?.invoke(listening.id, payload.toString())
			close(listening.id)
		} catch (error: Exception) {
			Log.d(TAG, "${listening.id}: request failed: ${error.message}")
		} finally {
			runCatching { connection.close() }
		}
	}

	// Read the request line without a BufferedReader, which would pull the rest of the request into its own buffer. Nothing
	// downstream needs those bytes, but keeping this byte-exact means one fewer surprise if that ever changes.
	private fun InputStream.readRequestLine(): String? {
		val buffer = ByteArray(MAX_REQUEST_LINE + 1)
		var length = 0
		while (length < MAX_REQUEST_LINE) {
			val byte = read()
			if (byte == -1) {
				return if (length == 0) null else String(buffer, 0, length, Charsets.UTF_8).trimEnd('\r')
			}
			if (byte == '\n'.code) {
				return String(buffer, 0, length, Charsets.UTF_8).trimEnd('\r')
			}
			buffer[length++] = byte.toByte()
		}
		return String(buffer, 0, length, Charsets.UTF_8)
	}

	/** Decode a query string into its parameters. One that cannot be decoded is kept verbatim rather than dropped. */
	private fun parseQuery(query: String): Map<String, String> {
		if (query.isEmpty()) {
			return emptyMap()
		}
		val parsed = LinkedHashMap<String, String>()
		for (pair in query.split('&')) {
			if (pair.isEmpty()) {
				continue
			}
			val name = pair.substringBefore('=').decodeComponent()
			val value = if (pair.contains('=')) pair.substringAfter('=').decodeComponent() else ""
			if (name.isNotEmpty()) {
				parsed[name] = value
			}
		}
		return parsed
	}

	private fun String.decodeComponent(): String = try {
		URLDecoder.decode(this, "UTF-8")
	} catch (error: Exception) {
		this
	}

	private fun respond(output: OutputStream, status: Int, contentType: String, body: String) {
		val payload = body.toByteArray(Charsets.UTF_8)
		val head = buildString {
			append("HTTP/1.1 ").append(status).append(if (status == 200) " OK" else " Error").append("\r\n")
			append("Content-Type: ").append(contentType).append("\r\n")
			append("Content-Length: ").append(payload.size).append("\r\n")
			// Without this Chrome keeps the socket in its pool, and a later flow can be served by a connection to a listener
			// that no longer exists. Core's Node server has the same problem and solves it with `closeAllConnections`.
			append("Connection: close\r\n")
			append("\r\n")
		}
		runCatching {
			output.write(head.toByteArray(Charsets.UTF_8))
			output.write(payload)
			output.flush()
		}
	}

	private fun errorJson(message: String): String = JSONObject().put("error", message).toString()

	private companion object {
		private const val TAG = "ClineMcpOAuth"
		private const val LOOPBACK = "127.0.0.1"
		private const val DEFAULT_CALLBACK_PATH = "/mcp/oauth/callback"

		/** Only used when JS asks for no budget; its own wait is five minutes and it always asks. */
		private const val DEFAULT_TIMEOUT_MS = 10 * 60_000

		/** A browser that opens a socket and says nothing has no business holding this listener's thread. */
		private const val REQUEST_TIMEOUT_MS = 10_000
		private const val MAX_REQUEST_LINE = 8 * 1024

		/** What the user sees once the code is in: enough to know the tab did its job, and nothing else to click. */
		private const val SUCCESS_HTML = """<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Cline</title></head>
<body style="font-family: sans-serif; padding: 2rem; text-align: center;">
<h2>Signed in</h2>
<p>You can close this tab and go back to Cline.</p>
</body>
</html>
"""
	}
}
