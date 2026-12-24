package ai.cline.host

import android.util.Log
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.ServerSocket
import java.net.Socket
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONObject

/**
 * A loopback HTTP server the execution target can talk to.
 *
 * The command channel this app has with Termux is text-only and one-shot: `com.termux.RUN_COMMAND` carries a script in
 * one argv string (128 KiB) and answers with a Binder-sized result, so moving a file through it means base64 in chunks
 * of ~72 KiB, strictly sequential — an 8 MB attachment was over a hundred round trips of visible nothing. The encoding
 * costs nothing; the round trips are everything. So the bytes go somewhere else: this server holds them on
 * `127.0.0.1`, and one `curl` on the target fetches (a download for the target) or pushes (an upload to us) the whole
 * thing in a single command.
 *
 * Scope, stated plainly because each limit is a decision:
 *
 *  - **Loopback only.** The socket binds to `127.0.0.1` and a peer whose address is not loopback is closed without a
 *    word. Nothing here is meant to be reachable from another device, and a slot token in a URL is the only thing
 *    standing between a listener and someone's files.
 *  - **Short-lived by construction.** A slot lives for [SLOT_TTL_MS] and the host drops it the moment its command
 *    returns, so a token that leaks into a log line stops being an offer on its own.
 *  - **Bounded payload.** [MAX_SLOT_BYTES] caps what one slot accepts, because an uploaded body is buffered in memory;
 *    the alternative was writing to app storage and cleaning up after a crash, which trades a size limit for garbage.
 *  - **One connection at a time.** Termux's runner serializes commands anyway, so a queue here would only hide that.
 *
 * A target that cannot reach this gets an error out of its own `curl` (`-f`), which the host turns into a sentence
 * naming loopback: a firewall app or a work-profile VPN can block it, and there is no slower path left to fall back to,
 * so silence would read as a broken transfer rather than a blocked one.
 */
class LoopbackTransferServer {

	/** What a slot holds: bytes waiting to be fetched, the promise that someone will push some, a file to stream into, or a file to stream back out of. */
	private class Slot(
		val staged: ByteArray?,
		val sinkFile: File? = null,
		val fileName: String? = null,
		val serveFile: File? = null,
	) {
		@Volatile var uploaded: ByteArray? = null
		@Volatile var expiresAtMs: Long = System.currentTimeMillis() + SLOT_TTL_MS
	}

	private val slots = ConcurrentHashMap<String, Slot>()

	/**
	 * Told `(bytes served, total)` as a GET hands a staged payload to the target's curl. This is the upload
	 * direction — the page staged the bytes here and the target is pulling them into the workspace — so a caller
	 * that wants to show an attachment's progress reads it from here. One listener, set once by the engine; the
	 * accept loop serves one connection at a time, so samples never interleave.
	 */
	@Volatile var progressListener: ((sent: Long, total: Long, fileName: String?) -> Unit)? = null

	@Volatile private var server: ServerSocket? = null
	@Volatile private var acceptThread: Thread? = null
	@Volatile private var stopping = false

	/** The port in use, or -1 before the first transfer asks for one. Handy in a log line; nothing branches on it. */
	val port: Int get() = server?.localPort ?: -1

	/**
	 * Register bytes for the target to fetch. Returns JSON `{slot,url,sizeBytes}`, or `{error}` when the payload is
	 * unusable — which includes the listener failing to start, because that is not something JS can fix and has to be
	 * reported rather than swallowed.
	 */
	fun stage(name: String, base64: String): String {
		val bytes = try {
			DECODER.decode(base64)
		} catch (error: IllegalArgumentException) {
			return errorJson("the payload was not valid base64")
		}
		if (bytes.size > MAX_SLOT_BYTES) {
			return errorJson("a transfer slot holds at most ${MAX_SLOT_BYTES / (1024 * 1024)} MB")
		}
		return putSlot(Slot(bytes), name)
	}

	/**
	 * Register a file already on the phone for the target to fetch, served by streaming it rather than reading it into
	 * memory. This is the upload direction for a chunked upload's temp file: the target's curl pulls it into the
	 * workspace in one command, and the only ceiling left is the disk. Unlike [stage] there is no base64 to decode and
	 * no ByteArray to size, so a 100 MB file costs the same memory as a 1 MB one — which is the whole reason this sits
	 * next to [stage]: [MAX_SLOT_BYTES] bounds a buffer, and a 100 MB upload must never become one.
	 */
	fun stageFile(name: String, filePath: String): String {
		val file = File(filePath)
		if (!file.isFile) {
			return errorJson("there is no file at ${filePath} to serve")
		}
		return putSlot(Slot(null, null, name, file), name)
	}

	/** Open a slot for the target to push into, holding nothing yet. Same JSON shape as [stage]. */
	fun open(name: String): String = putSlot(Slot(null), name)

	/**
	 * Open a slot whose PUT body streams straight to [destPath] on disk instead of being buffered.
	 *
	 * The unlimited direction: [open] exists for payloads the caller wants to keep in memory and [MAX_SLOT_BYTES]
	 * guards that buffer, while a sink has no buffer — the only ceilings left are the disk and curl's patience. The
	 * file is truncated here so a slot that never receives a body leaves an empty one behind for [abort] to remove.
	 */
	fun openSink(name: String, destPath: String, fileName: String? = null): String {
		val file =
			try {
				File(destPath).also {
					it.parentFile?.mkdirs()
					it.writeBytes(ByteArray(0))
				}
			} catch (error: Exception) {
				return errorJson("could not open ${destPath} for writing: ${error.message}")
			}
		return putSlot(Slot(null, file, fileName), name)
	}

	/** The uploaded body as UTF-8 text, or "" when nothing arrived. No envelope: wrapping megabytes in JSON is pure cost. */
	fun takeText(slot: String): String = takeBytes(slot)?.toString(Charsets.UTF_8) ?: ""

	/** The uploaded body as base64, for a caller that needs bytes rather than characters. */
	fun takeBase64(slot: String): String {
		val bytes = takeBytes(slot) ?: return ""
		return ENCODER.encodeToString(bytes)
	}

	/** Stop answering this token. The host calls it the moment the command that used it returns. */
	fun drop(slot: String) {
		if (slot.isNotEmpty()) slots.remove(slot)
	}

	/** Close the listener. Safe to call more than once, and safe if nothing ever started. */
	fun stop() {
		stopping = true
		slots.clear()
		try {
			server?.close()
		} catch (error: IOException) {
			Log.d(TAG, "closing the transfer listener raised", error)
		}
		server = null
		acceptThread = null
	}

	private fun takeBytes(slot: String): ByteArray? = slots.remove(slot)?.uploaded

	private fun putSlot(slot: Slot, name: String): String {
		purgeExpired()
		val token = LoopbackSockets.token(TOKEN_BYTES)
		slots[token] = slot
		val listener = ensureStarted() ?: return errorJson("could not start the transfer listener on loopback")
		return JSONObject()
			.put("slot", token)
			// The name is only for the far side's temp file and its log lines. It never goes in the URL, so a filename
			// carrying a quote or a path cannot change what the target's curl is asked to do.
			.put("name", name)
			.put("url", "http://${LoopbackSockets.LOOPBACK}:${listener.localPort}/$token")
			.put("sizeBytes", slot.staged?.size ?: slot.serveFile?.length() ?: 0)
			.toString()
	}

	/** Start the listener on first use, so a device that never transfers pays for no socket and no thread. */
	private fun ensureStarted(): ServerSocket? {
		server?.let { return if (it.isClosed) null else it }
		if (stopping) return null
		return try {
			val opened = LoopbackSockets.bind(0, 16)
			server = opened
			acceptThread = Thread({ acceptLoop(opened) }, "cline-transfer").apply {
				isDaemon = true
				start()
			}
			Log.i(TAG, "transfer listener on ${LoopbackSockets.LOOPBACK}:${opened.localPort}")
			opened
		} catch (error: IOException) {
			Log.w(TAG, "cannot bind a loopback listener; bulk transfers are unavailable", error)
			null
		}
	}

	private fun acceptLoop(listening: ServerSocket) {
		while (!stopping && !listening.isClosed) {
			val connection = try {
				listening.accept()
			} catch (error: IOException) {
				// A closed listener is the normal way out; anything else is worth one line and then leaving, because
				// spinning on a dead socket would burn battery for nothing.
				if (!stopping && !listening.isClosed) Log.w(TAG, "transfer accept failed", error)
				return
			}
			try {
				serve(connection)
			} catch (error: Exception) {
				// One broken client must not end the listener: the next transfer is already counting on it.
				Log.w(TAG, "transfer request failed", error)
			} finally {
				runCatching { connection.close() }
			}
		}
	}

	private fun serve(connection: Socket) {
		val peer = connection.inetAddress
		if (!LoopbackSockets.isLoopback(peer)) {
			Log.w(TAG, "refused transfer request from ${peer?.hostAddress}: not loopback")
			return
		}
		connection.soTimeout = SOCKET_TIMEOUT_MS
		val input = connection.getInputStream()
		val requestLine = readLine(input) ?: return
		val parts = requestLine.split(" ")
		if (parts.size < 2) return
		val method = parts[0].uppercase()
		val token = parts[1].trimStart('/').substringBefore('?')

		var contentLength = 0
		var expectContinue = false
		while (true) {
			val header = readLine(input) ?: return
			if (header.isEmpty()) break
			val split = header.indexOf(':')
			if (split <= 0) continue
			val value = header.substring(split + 1).trim()
			when (header.substring(0, split).lowercase()) {
				"content-length" -> contentLength = value.toIntOrNull() ?: 0
				// curl sends this for a large body unless told otherwise. Answering it costs two lines; not answering
				// is how a PUT ends in curl error 52, which reads like a broken app.
				"expect" -> expectContinue = value.contains("100-continue", ignoreCase = true)
			}
		}

		val slot = slots[token]
		if (slot == null || slot.expiresAtMs < System.currentTimeMillis()) {
			write(connection, statusLine(410, "Gone"), ByteArray(0), null)
			return
		}
		when (method) {
			"GET" -> {
				val payload = slot.staged
				val serveFile = slot.serveFile
				when {
					payload != null -> writeServing(connection, statusLine(200, "OK"), payload, "application/octet-stream")
					serveFile != null -> writeServingFile(connection, statusLine(200, "OK"), serveFile, "application/octet-stream")
					else -> write(connection, statusLine(405, "Method Not Allowed"), ByteArray(0), null)
				}
			}
			"PUT", "POST" -> {
				val sinkFile = slot.sinkFile
				if (sinkFile != null) {
					if (expectContinue) write(connection, statusLine(100, "Continue"), ByteArray(0), null)
					// Progress rides the same rail as the GET direction, with the tapped file's name so the page
					// can point a bar at it; a frame the page can't match is ignored rather than guessed at.
					val copied = streamTo(sinkFile, input, contentLength) { copied ->
						progressListener?.invoke(copied, contentLength.toLong(), slot.fileName)
					}
					write(
						connection,
						statusLine(200, "OK"),
						JSONObject().put("bytes", copied).toString().toByteArray(Charsets.UTF_8),
						"application/json",
					)
					return
				}
				if (contentLength > MAX_SLOT_BYTES) {
					write(connection, statusLine(413, "Payload Too Large"), ByteArray(0), null)
					return
				}
				if (expectContinue) write(connection, statusLine(100, "Continue"), ByteArray(0), null)
				val body = readExactly(input, contentLength)
				slot.uploaded = body
				write(
					connection,
					statusLine(200, "OK"),
					JSONObject().put("bytes", body.size).toString().toByteArray(Charsets.UTF_8),
					"application/json",
				)
			}
			else -> write(connection, statusLine(405, "Method Not Allowed"), ByteArray(0), null)
		}
	}

	/**
	 * Copy a request body into [sinkFile] in bounded chunks; a body that ends short is a failure, not a short file.
	 *
	 * [onChunk] sees the running count after every buffer, which is where progress comes from: the caller frames it
	 * at a human rate rather than sending a frame per buffer.
	 */
	private fun streamTo(sinkFile: File, input: InputStream, contentLength: Int, onChunk: (copied: Long) -> Unit): Long {
		var remaining = contentLength
		var total = 0L
		val buffer = ByteArray(8192)
		FileOutputStream(sinkFile).use { out ->
			while (remaining > 0) {
				val read = input.read(buffer, 0, minOf(buffer.size, remaining))
				if (read < 0) {
					break
				}
				out.write(buffer, 0, read)
				total += read
				remaining -= read
				onChunk(total.toLong())
			}
		}
		if (remaining > 0) {
			throw IOException("the body ended after $total of $contentLength bytes")
		}
		return total
	}

	/**
	 * [writeServing] for a file on disk: streamed in [SERVE_CHUNK_BYTES] pieces so a large upload costs a fraction of
	 * its size in memory, with [progressListener] called after each piece. The length comes from the file itself, so
	 * there is no buffer and no ceiling between this and the disk — the property [stageFile] exists for.
	 */
	private fun writeServingFile(connection: Socket, status: String, file: File, contentType: String) {
		val total = file.length()
		val out = BufferedOutputStream(connection.getOutputStream())
		val headers = StringBuilder(status)
			.append("Content-Length: ${total}\r\n")
			.append("Content-Type: ${contentType}\r\n")
			.append("Connection: close\r\n\r\n")
		out.write(headers.toString().toByteArray(Charsets.ISO_8859_1))
		file.inputStream().use { input ->
			val buffer = ByteArray(SERVE_CHUNK_BYTES)
			var sent = 0L
			while (true) {
				val read = input.read(buffer)
				if (read < 0) break
				out.write(buffer, 0, read)
				sent += read
				out.flush()
				progressListener?.invoke(sent, total, file.name)
			}
		}
		out.flush()
	}

	/** Slots are dropped by the host when their command returns; this catches the ones whose command never did. */
	private fun purgeExpired() {
		val now = System.currentTimeMillis()
		for ((token, slot) in slots) {
			if (slot.expiresAtMs < now) slots.remove(token)
		}
	}

	/**
	 * Read one CRLF-terminated HTTP line. Latin-1 on purpose: header names and values are ASCII by spec, and decoding a
	 * stray byte as UTF-8 would throw halfway through parsing a request we only need enough of to answer.
	 */
	private fun readLine(input: InputStream): String? {
		val buffer = ByteArrayOutputStream(96)
		while (true) {
			val value = input.read()
			if (value == -1) return if (buffer.size() == 0) null else buffer.toString("ISO-8859-1")
			if (value == '\n'.code) break
			if (value != '\r'.code) buffer.write(value)
			// A request line that never ends is someone else's problem, and a hostile one; stop rather than grow a
			// buffer forever on the thread the next transfer needs.
			if (buffer.size() > 8 * 1024) return null
		}
		return buffer.toString("ISO-8859-1")
	}

	/**
	 * Read exactly [count] bytes, or whatever the peer actually sent. A short body is stored short — and then fails the
	 * size check the host put in the target's command, which is where truncation is supposed to be caught.
	 */
	private fun readExactly(input: InputStream, count: Int): ByteArray {
		if (count <= 0) return ByteArray(0)
		val body = ByteArrayOutputStream(count.coerceAtMost(64 * 1024))
		val chunk = ByteArray(minOf(count, 32 * 1024))
		var read = 0
		while (read < count) {
			val got = try {
				input.read(chunk, 0, minOf(chunk.size, count - read))
			} catch (error: IOException) {
				-1
			}
			if (got <= 0) break
			body.write(chunk, 0, got)
			read += got
		}
		return body.toByteArray()
	}

	private fun statusLine(code: Int, reason: String): String = "HTTP/1.1 $code $reason\r\n"

	/**
	 * One response, then the connection ends. `Connection: close` is deliberate: keep-alive would mean tracking a socket
	 * per transfer for no gain, since curl makes exactly one request here and a lingering socket holds the accept loop.
	 */
	private fun write(connection: Socket, status: String, body: ByteArray, contentType: String?) {
		val out = BufferedOutputStream(connection.getOutputStream())
		val headers = StringBuilder(status)
		if (status.startsWith("HTTP/1.1 100")) {
			// An interim response has no body and no headers of its own; the blank line is what ends it.
			headers.append("\r\n")
		} else {
			headers.append("Content-Length: ${body.size}\r\n")
			if (contentType != null) headers.append("Content-Type: $contentType\r\n")
			headers.append("Connection: close\r\n\r\n")
		}
		out.write(headers.toString().toByteArray(Charsets.ISO_8859_1))
		if (body.isNotEmpty()) out.write(body)
		out.flush()
	}

	/**
	 * [write], except the body goes out in [SERVE_CHUNK_BYTES] pieces with [progressListener] called after each:
	 * curl pulls a staged upload byte by byte at its own pace, and the socket's write side is the only place that
	 * sees how much of it actually landed. Same headers, same `Connection: close` — only the body's journey differs.
	 */
	private fun writeServing(connection: Socket, status: String, body: ByteArray, contentType: String) {
		val out = BufferedOutputStream(connection.getOutputStream())
		val headers = StringBuilder(status)
			.append("Content-Length: ${body.size}\r\n")
			.append("Content-Type: $contentType\r\n")
			.append("Connection: close\r\n\r\n")
		out.write(headers.toString().toByteArray(Charsets.ISO_8859_1))
		var offset = 0
		while (offset < body.size) {
			val end = minOf(offset + SERVE_CHUNK_BYTES, body.size)
			out.write(body, offset, end - offset)
			offset = end
			out.flush()
			progressListener?.invoke(offset.toLong(), body.size.toLong(), null)
		}
		out.flush()
	}

	private companion object {
		const val TAG = "ClineTransfer"

		/**
		 * The JDK codec rather than `android.util.Base64`, for the reason [McpPipeServer] documents: `android.util.Base64`
		 * is a stub in the unit-test android.jar, so slot bytes would be vacuous in a test. The decoder is the tolerant
		 * MIME variant (what `Base64.DEFAULT` meant); the encoder does not wrap lines (what `Base64.NO_WRAP` meant).
		 */
		private val ENCODER: Base64.Encoder = Base64.getEncoder()
		private val DECODER: Base64.Decoder = Base64.getMimeDecoder()

		/** Slot tokens are 12 random bytes, hex-encoded: unguessable, and short enough to ride in a URL. */
		private const val TOKEN_BYTES = 12
		/** Long enough for a slow target to start curl, short enough that a forgotten token stops being an offer. */
		const val SLOT_TTL_MS = 60_000L
		const val SOCKET_TIMEOUT_MS = 30_000
		/** What one slot will hold in RAM. Well above any file a phone session realistically moves. */
		const val MAX_SLOT_BYTES = 64L * 1024 * 1024
		/**
		 * How much of a served payload goes out per progress sample. Big enough that the flushes stay cheap, small
		 * enough that an 8 MB upload reports ~30 times on its way — the engine throttles what reaches the page.
		 */
		private const val SERVE_CHUNK_BYTES = 256 * 1024

		fun errorJson(message: String): String = JSONObject().put("error", message).toString()
	}
}

