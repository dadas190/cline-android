package ai.cline.host

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.util.Base64
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The loopback HTTP server bulk file transfers ride on.
 *
 * Plain JVM tests against real sockets on `127.0.0.1` — the same reasoning as [McpPipeServerTest]: what matters here is
 * the contract the target's `curl` sees, and that is a property of the socket, not of Android. Pinned: staged bytes come
 * back byte-exact (NULs and high-bit included — a mangling codec would corrupt every attachment), the filename never
 * rides in the URL, an opened slot takes exactly one upload and then is gone, a token that was dropped or never existed
 * answers 410, `Expect: 100-continue` gets its interim answer (without it curl dies with error 52, which reads like a
 * broken app), and [LoopbackTransferServer.stop] is the whole teardown — safe twice, and refusing slots afterwards.
 */
class LoopbackTransferServerTest {

	private val server = LoopbackTransferServer()

	@After
	fun tearDown() {
		server.stop()
	}

	private fun encode(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

	private class Response(val status: Int, val body: ByteArray)

	/** The port the listener is on, taken from the URL the server hands the host — the same string curl is given. */
	private fun portOf(json: JSONObject): Int = URL(json.getString("url")).port

	/**
	 * One request over a raw socket, answered in full. An interim `100 Continue` is absorbed here so the common tests
	 * read as request-in/response-out; [expectContinueGetsItsInterimAnswerBeforeTheBody] drives the two-phase version
	 * itself, because the ordering is the point of that test.
	 */
	private fun exchange(port: Int, requestLine: String, body: ByteArray? = null): Response {
		Socket().use { socket ->
			socket.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 2_000)
			socket.tcpNoDelay = true
			val out = socket.getOutputStream()
			out.write((requestLine + "\r\nHost: 127.0.0.1\r\nContent-Length: ${body?.size ?: 0}\r\n\r\n").toByteArray(Charsets.ISO_8859_1))
			if (body != null) {
				out.write(body)
			}
			out.flush()
			val input = socket.getInputStream()
			var head = readHead(input)
			while (head.code == 100) {
				head = readHead(input)
			}
			return Response(head.code, readExactly(input, head.contentLength))
		}
	}

	/**
	 * The port must stop answering, polled with a deadline. A stop is synchronous, but the moment
	 * after it is not: a listener's accept thread can stay blocked for a beat, and on a loaded
	 * runner the kernel can still complete a handshake inside that window. A listener that never
	 * dies still fails; the transient window stops being a coin flip.
	 */
	private fun awaitRefused(port: Int, what: String) {
		val deadline = System.currentTimeMillis() + 3_000
		while (System.currentTimeMillis() < deadline) {
			try {
				Socket().use { it.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 200) }
				Thread.sleep(20)
			} catch (expected: IOException) {
				return // Refused. The listener is gone.
			}
		}
		fail("port $port should have stopped listening ($what): it was still accepting after 3s")
	}

	/** Status line plus headers up to the blank line; returns the code and the announced body length. */
	private fun readHead(input: InputStream): Head {
		val statusLine = readLine(input) ?: throw IOException("the server closed without answering")
		val code = statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: throw IOException("not a status line: $statusLine")
		var length = 0
		while (true) {
			val header = readLine(input) ?: break
			if (header.isEmpty()) {
				break
			}
			val split = header.indexOf(':')
			if (split > 0 && header.substring(0, split).equals("Content-Length", ignoreCase = true)) {
				length = header.substring(split + 1).trim().toIntOrNull() ?: 0
			}
		}
		return Head(code, length)
	}

	private class Head(val code: Int, val contentLength: Int)

	private fun readLine(input: InputStream): String? {
		val buffer = ByteArrayOutputStream()
		while (true) {
			val value = input.read()
			if (value == -1) {
				return if (buffer.size() == 0) null else buffer.toString("ISO-8859-1")
			}
			if (value == '\n'.code) {
				break
			}
			buffer.write(value)
		}
		return buffer.toString("ISO-8859-1").trimEnd('\r')
	}

	private fun readExactly(input: InputStream, count: Int): ByteArray {
		if (count <= 0) {
			return ByteArray(0)
		}
		val out = ByteArrayOutputStream(count)
		val chunk = ByteArray(minOf(count, 16 * 1024))
		var remaining = count
		while (remaining > 0) {
			val read = input.read(chunk, 0, minOf(chunk.size, remaining))
			if (read <= 0) {
				break
			}
			out.write(chunk, 0, read)
			remaining -= read
		}
		return out.toByteArray()
	}

	@Test
	fun stagedBytesComeBackThroughOneGetByteExact() {
		// NULs, a quote, a backslash and the high-bit bytes: the pair that a codec treating the payload as text — or a
		// filename with shell metacharacters in it — would corrupt or reinterpret.
		val payload = byteArrayOf(0, 1, 0x22, 0x5c, 0x7f, -128, -1)
		val answer = JSONObject(server.stage("attachment \"quoted\".bin", encode(payload)))

		assertEquals("", answer.optString("error", ""))
		assertEquals(payload.size, answer.getInt("sizeBytes"))
		assertEquals("attachment \"quoted\".bin", answer.getString("name"))
		val token = answer.getString("slot")
		assertEquals("12 random bytes, hex-encoded", 24, token.length)
		assertTrue("lowercase hex, which is what a URL can carry verbatim", token.all { it in "0123456789abcdef" })
		// The name never rides in the URL: a filename carrying a quote or a path cannot change what curl is asked to do.
		assertEquals("http://127.0.0.1:${server.port}/$token", answer.getString("url"))

		val response = exchange(portOf(answer), "GET /$token HTTP/1.1")
		assertEquals(200, response.status)
		assertArrayEquals(payload, response.body)
	}

	@Test
	fun aStagedFileIsServedFromDiskByteExact() {
		// The same corruption pair that matters for staged bytes — NULs and high-bit — now read back from a file,
		// which is what a chunked upload's temp file is when the target's curl pulls it into the workspace.
		val payload = byteArrayOf(0, 1, 0x22, 0x5c, 0x7f, -128, -1)
		val file = File.createTempFile("cline-stagefile-", ".bin")
		file.writeBytes(payload)
		try {
			val answer = JSONObject(server.stageFile("upload.bin", file.absolutePath))

			assertEquals("", answer.optString("error", ""))
			// The size is the file's own length, so the host's far-side check compares against what should land.
			assertEquals(payload.size, answer.getInt("sizeBytes"))
			assertEquals("http://127.0.0.1:${server.port}/${answer.getString("slot")}", answer.getString("url"))

			val response = exchange(portOf(answer), "GET /${answer.getString("slot")} HTTP/1.1")
			assertEquals(200, response.status)
			assertArrayEquals(payload, response.body)
		} finally {
			file.delete()
		}
	}

	@Test
	fun aStageFileForAMissingPathIsRefusedBeforeAnyListenerExists() {
		val answer = JSONObject(server.stageFile("nope.bin", "/definitely/not/a/real/file"))
		assertTrue("the error names the problem: ${answer.optString("error")}", answer.optString("error").contains("no file"))
		// A refused stage must not cost a socket and a thread, same contract as a refused base64 payload.
		assertEquals(-1, server.port)
	}

	@Test
	fun anOpenedSlotTakesExactlyOneUploadThroughEitherVerb() {
		val text = "bytes over the wire"
		val payload = text.toByteArray(Charsets.UTF_8)

		val put = JSONObject(server.open("push.txt"))
		val putResponse = exchange(portOf(put), "PUT /${put.getString("slot")} HTTP/1.1", payload)
		assertEquals(200, putResponse.status)
		// The answer says how much arrived, which is what the host's size check on the far side compares against.
		assertEquals(payload.size, JSONObject(String(putResponse.body, Charsets.UTF_8)).getInt("bytes"))
		assertEquals(text, server.takeText(put.getString("slot")))
		assertEquals("the slot is gone after the take — a second reader must not get the bytes again", "", server.takeText(put.getString("slot")))

		val post = JSONObject(server.open("push2.txt"))
		assertEquals(200, exchange(portOf(post), "POST /${post.getString("slot")} HTTP/1.1", payload).status)
		assertEquals("the base64 door hands back the same bytes", encode(payload), server.takeBase64(post.getString("slot")))
	}

	@Test
	fun aTokenThatWasDroppedOrNeverExistedIsGone() {
		val opened = JSONObject(server.open("short-lived"))
		val port = portOf(opened)
		val token = opened.getString("slot")

		assertEquals(410, exchange(port, "GET /never-a-slot HTTP/1.1").status)

		// The host drops a slot the moment its command returns; a leaked token in a log line must stop being an offer.
		server.drop(token)
		assertEquals(410, exchange(port, "GET /$token HTTP/1.1").status)
	}

	@Test
	fun aGetOnAnOpenSlotIsRefusedUntilSomethingWasPushed() {
		val opened = JSONObject(server.open("waiting"))
		val status = exchange(portOf(opened), "GET /${opened.getString("slot")} HTTP/1.1").status
		assertEquals("nothing has been uploaded, so no method could answer", 405, status)
	}

	@Test
	fun aPayloadThatIsNotBase64IsRefusedBeforeAnyListenerExists() {
		val answer = JSONObject(server.stage("bad.bin", "a"))
		assertTrue("the error names the problem: ${answer.optString("error")}", answer.optString("error").contains("base64"))
		assertEquals("a refused payload must not cost a socket and a thread", -1, server.port)
	}

	@Test
	fun stopIsTheWholeTeardownAndSafeToRepeat() {
		val staged = JSONObject(server.stage("x.bin", encode(byteArrayOf(1, 2, 3))))
		val port = portOf(staged)

		server.stop()
		server.stop()

		// Nothing is left holding the port — polled, because the moment after a synchronous
		// stop is not synchronous on a loaded runner (see `awaitRefused`).
		awaitRefused(port, "the listener should have stopped with the server")

		// A slot registered after stop reports why it cannot work rather than pretending to have registered.
		val after = JSONObject(server.stage("z.bin", encode(byteArrayOf(1))))
		assertTrue(after.optString("error").isNotEmpty())
	}

	@Test
	fun expectContinueGetsItsInterimAnswerBeforeTheBody() {
		val opened = JSONObject(server.open("large-upload"))
		val port = portOf(opened)
		val token = opened.getString("slot")
		val body = "hello from curl".toByteArray(Charsets.UTF_8)

		Socket().use { socket ->
			socket.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 2_000)
			socket.tcpNoDelay = true
			val out = socket.getOutputStream()
			out.write(
				("PUT /$token HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${body.size}\r\nExpect: 100-continue\r\n\r\n")
					.toByteArray(Charsets.ISO_8859_1),
			)
			out.flush()

			val input = socket.getInputStream()
			// The interim answer is what keeps curl from erroring 52 on a large body; reading it is this test's whole
			// reason to exist, so it is read before a single body byte is sent, exactly as curl does.
			assertEquals(100, readHead(input).code)

			out.write(body)
			out.flush()
			val final = readHead(input)
			assertEquals(200, final.code)
			assertEquals(body.size, JSONObject(String(readExactly(input, final.contentLength), Charsets.UTF_8)).getInt("bytes"))
		}
		assertEquals("hello from curl", server.takeText(token))
	}
}