package ai.cline.host

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The one-shot loopback listener that catches an MCP OAuth redirect.
 *
 * Real sockets on `127.0.0.1`, same reasoning as [McpPipeServerTest]: the listener's whole job is the HTTP a browser
 * sends, and that is a property of the socket, not of Android. Pinned: a usable callback settles the flow with the
 * code, state and provider decoded, and the listener is gone afterwards; a wrong state, a missing code or a favicon
 * probe answers its status but keeps the flow waiting (only a usable callback settles); a provider `error=` settles as
 * an error rather than timing out; percent-encoded values arrive decoded; and an unbindable port or an unreadable
 * request answers `{error}` instead of throwing. `timeoutMs: 0` in every `open` keeps the watchdog out of the way —
 * these tests close their own listeners.
 */
class McpOAuthListenerTest {

	private val listener = McpOAuthListener()
	private val delivered = mutableListOf<Pair<String, String>>()

	@After
	fun tearDown() {
		listener.shutdown()
	}

	private fun openJson(id: String, ports: List<Int> = listOf(0), extra: JSONObject = JSONObject()): JSONObject {
		val array = JSONArray()
		ports.forEach { array.put(it) }
		val request = JSONObject().put("ports", array).put("timeoutMs", 0)
		extra.keys().forEach { key -> request.put(key, extra.get(key)) }
		return JSONObject(listener.open(id, request.toString()))
	}

	private class Reply(val status: Int, val body: String)

	/** One browser-shaped GET, read to the end of its body. The server always sends `Connection: close`. */
	private fun get(port: Int, target: String): Reply {
		Socket().use { socket ->
			socket.connect(InetSocketAddress("127.0.0.1", port), 2_000)
			socket.tcpNoDelay = true
			socket.getOutputStream().write("GET $target HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
			socket.getOutputStream().flush()
			val input = socket.getInputStream()
			val statusLine = readLine(input) ?: throw IOException("the server closed without answering")
			val status = statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: throw IOException("not a status line: $statusLine")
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
			val body = if (length > 0) String(readN(input, length), Charsets.UTF_8) else ""
			return Reply(status, body)
		}
	}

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

	private fun readN(input: InputStream, count: Int): ByteArray {
		val out = ByteArrayOutputStream(count)
		val chunk = ByteArray(minOf(count, 8 * 1024))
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

	/** The listener settles from a worker thread, so delivery is polled rather than assumed synchronous. */
	private fun awaitDeliveries(count: Int, timeoutMs: Long = 3_000): List<Pair<String, String>> {
		val deadline = System.currentTimeMillis() + timeoutMs
		while (delivered.size < count && System.currentTimeMillis() < deadline) {
			Thread.sleep(20)
		}
		return delivered.toList()
	}

	/** After a settle the port must stop accepting: a second flow's redirect cannot land on a finished listener. */
	private fun awaitClosed(port: Int) {
		val deadline = System.currentTimeMillis() + 3_000
		while (System.currentTimeMillis() < deadline) {
			try {
				Socket().use { it.connect(InetSocketAddress("127.0.0.1", port), 200) }
				Thread.sleep(20)
			} catch (expected: IOException) {
				return // Refused. The listener is gone.
			}
		}
		throw AssertionError("the listener is still accepting on $port after settling")
	}

	@Test
	fun aUsableCallbackSettlesTheFlowOnceAndTheListenerIsGone() {
		listener.deliver = { id, json -> delivered.add(id to json) }
		val port = openJson("sign-in").getInt("port")

		val reply = get(port, "/mcp/oauth/callback?code=abc123&state=st-1&provider=github")
		assertEquals(200, reply.status)
		assertTrue("the success page says the tab did its job: ${reply.body}", reply.body.contains("Signed in"))

		val payloads = awaitDeliveries(1)
		assertEquals(1, payloads.size)
		assertEquals("sign-in", payloads[0].first)
		val payload = JSONObject(payloads[0].second)
		assertEquals("abc123", payload.getString("code"))
		assertEquals("st-1", payload.getString("state"))
		assertEquals("github", payload.getString("provider"))
		awaitClosed(port)
	}

	@Test
	fun aCallbackWithTheWrongStateKeepsTheFlowWaiting() {
		listener.deliver = { id, json -> delivered.add(id to json) }
		val port = openJson("stateful", extra = JSONObject().put("expectedState", "right")).getInt("port")

		assertEquals(400, get(port, "/mcp/oauth/callback?code=abc&state=wrong").status)
		assertTrue("a mismatched state is an answer but not the flow's", awaitDeliveries(1, 300).isEmpty())

		// The flow is still alive: the real callback still settles.
		assertEquals(200, get(port, "/mcp/oauth/callback?code=abc&state=right").status)
		assertEquals("right", JSONObject(awaitDeliveries(1)[0].second).getString("state"))
	}

	@Test
	fun aRedirectWithoutACodeIsRefusedButTheFlowKeepsWaiting() {
		listener.deliver = { id, json -> delivered.add(id to json) }
		val port = openJson("nocode").getInt("port")

		assertEquals(400, get(port, "/mcp/oauth/callback?state=st").status)
		assertTrue(awaitDeliveries(1, 300).isEmpty())
		assertEquals(200, get(port, "/mcp/oauth/callback?code=abc").status)
		assertEquals(1, awaitDeliveries(1).size)
	}

	@Test
	fun aProviderFailureSettlesAsAnErrorInsteadOfTimingOut() {
		listener.deliver = { id, json -> delivered.add(id to json) }
		val port = openJson("declined").getInt("port")

		assertEquals(400, get(port, "/mcp/oauth/callback?error=access_denied").status)
		assertEquals("access_denied", JSONObject(awaitDeliveries(1)[0].second).getString("error"))
		awaitClosed(port)
	}

	@Test
	fun anOffPathRequestIsAnsweredAndIgnored() {
		listener.deliver = { id, json -> delivered.add(id to json) }
		val port = openJson("favicon").getInt("port")

		// Chrome sends this alongside the redirect; answering keeps it from showing an error page over a good flow.
		assertEquals(404, get(port, "/favicon.ico").status)
		assertTrue(awaitDeliveries(1, 300).isEmpty())
		assertEquals(200, get(port, "/mcp/oauth/callback?code=abc").status)
		assertEquals(1, awaitDeliveries(1).size)
	}

	@Test
	fun encodedQueryValuesArriveDecoded() {
		listener.deliver = { id, json -> delivered.add(id to json) }
		val port = openJson("decoded").getInt("port")

		assertEquals(200, get(port, "/mcp/oauth/callback?code=a%2Bb%2Fc&state=x%20y").status)
		val payload = JSONObject(awaitDeliveries(1)[0].second)
		assertEquals("a+b/c", payload.getString("code"))
		assertEquals("x y", payload.getString("state"))
	}

	@Test
	fun anUnbindablePortOrAnUnreadableRequestAnswersAnError() {
		// A port another process owns: bind failure is an answer, not a throw.
		ServerSocket(0).use { busy ->
			val answer = openJson("taken", ports = listOf(busy.localPort))
			assertTrue("the error explains the bind failure: ${answer.optString("error")}", answer.optString("error").contains("loopback"))
		}
		// A request that is not JSON at all.
		val bad = JSONObject(listener.open("garbage", "not json"))
		assertTrue(bad.optString("error").contains("could not be read"))
		// And a port list with nothing usable in it falls back to an ephemeral port rather than failing.
		assertTrue(openJson("fallback", ports = emptyList()).getInt("port") in 1..65535)
	}

	@Test
	fun shutdownClosesListenersThatNeverSettled() {
		val port = openJson("never").getInt("port")
		listener.shutdown()
		awaitClosed(port)
		assertFalse("nothing was ever delivered", delivered.isNotEmpty())
	}
}