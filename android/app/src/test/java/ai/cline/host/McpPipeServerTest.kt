package ai.cline.host

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The loopback pipe a stdio MCP server dials in to.
 *
 * These are plain JVM tests against real sockets on `127.0.0.1` — no emulator, no Termux. That is worth saying because the
 * three things that matter here are all properties of the socket contract rather than of Android: the token gates the
 * connection, bytes survive the base64 hop exactly (NULs and high-bit included — a mangling codec would corrupt JSON-RPC),
 * and the slot's lifecycle is visible to the host through the two strings `PipeRegistry` branches on. On device the same
 * code additionally has to survive a peer that dials in from another UID over bash's `/dev/tcp`, which no laptop can
 * reproduce; what this suite buys is that a change here cannot silently break the handshake or leak a listener.
 */
class McpPipeServerTest {

	private val server = McpPipeServer()
	private val inbound = ConcurrentLinkedQueue<String>()
	private val closings = ConcurrentLinkedQueue<String>()

	init {
		server.sink = { _, base64 -> inbound.offer(base64) }
		server.closer = { id, reason -> closings.offer("$id:$reason") }
	}

	@After
	fun tearDown() {
		server.shutdown()
	}

	private class Endpoint(val port: Int, val token: String)

	/** Bind a pipe and read the JSON the host parses (`parseOpen` in `exec/pipe.ts`). */
	private fun open(id: String): Endpoint {
		val answer = JSONObject(server.open(id))
		assertEquals("open($id) reported an error", "", answer.optString("error", ""))
		return Endpoint(answer.getInt("port"), answer.getString("token"))
	}

	private fun dial(port: Int): Socket =
		Socket().apply {
			connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 2_000)
			tcpNoDelay = true
		}

	/** The exact shape the launch script speaks: the token as a bare line, then protocol bytes on the same socket. */
	private fun Socket.presentToken(token: String) {
		getOutputStream().write((token + "\n").toByteArray(Charsets.UTF_8))
		getOutputStream().flush()
	}

	private fun encode(text: String): String = Base64.getEncoder().encodeToString(text.toByteArray(Charsets.UTF_8))

	private fun await(what: String, condition: () -> Boolean) {
		val deadline = System.currentTimeMillis() + 3_000
		while (System.currentTimeMillis() < deadline) {
			if (condition()) {
				return
			}
			Thread.sleep(10)
		}
		fail("timed out waiting for $what")
	}

	/**
	 * A close is synchronous, but the moment after it is not: a listener's accept thread can stay
	 * blocked in `accept()` for a beat, and on a loaded runner the kernel can still complete a
	 * handshake inside that window — the reopen test relies on the same "wakes some time after"
	 * behavior. Poll until the port refuses; a listener that never dies still fails, and the
	 * transient window stops being a coin flip.
	 */
	private fun awaitRefused(port: Int, what: String) {
		await("port $port to stop listening ($what)") {
			try {
				dial(port).close()
				false
			} catch (expected: IOException) {
				true // Refused. The listener is gone.
			}
		}
	}

	@Test
	fun openHandsBackABoundPortAndATokenWorthProving() {
		val first = open("alpha")
		assertTrue("the kernel picks the port, so it is never a fixed number", first.port > 0)
		assertEquals("16 random bytes, hex-encoded", 32, first.token.length)
		assertTrue("lowercase hex, which is what the launch script echoes back verbatim", first.token.all { it in "0123456789abcdef" })

		val second = open("beta")
		assertNotEquals("one listener per server, so two servers never share a socket", first.port, second.port)
		assertNotEquals("a token is per pipe, not per app", first.token, second.token)

		dial(first.port).close()
	}

	@Test
	fun aDialInWithoutTheTokenIsHungUpOnAndDeliversNothing() {
		val endpoint = open("gate")
		val peer = dial(endpoint.port)
		peer.getOutputStream().write("not-the-token\n{\"jsonrpc\":\"2.0\",\"id\":1}\n".toByteArray(Charsets.UTF_8))
		peer.getOutputStream().flush()

		await("the refused dial-in to be closed") { closings.isNotEmpty() }
		assertTrue("nothing may reach the runtime before the token proves the peer", inbound.isEmpty())
		assertTrue(closings.peek().orEmpty().startsWith("gate:"))
	}

	@Test
	fun onceTheTokenMatches_BytesStreamInBothDirectionsUnchanged() {
		val endpoint = open("echo")
		val peer = dial(endpoint.port)
		peer.presentToken(endpoint.token)

		// NULs, a quote, and high-bit bytes: the pair that a codec treating base64 as text would corrupt. A JSON-RPC frame
		// with one byte changed is a parse error on the other end, so "mostly right" is a failure here.
		val payload = byteArrayOf(0, 1, 7, 0x22, 0x1b, 0x7f, -128, -1)
		peer.getOutputStream().write("""{"jsonrpc":"2.0","id":1}""".toByteArray(Charsets.UTF_8) + byteArrayOf(0x0a) + payload)
		peer.getOutputStream().flush()

		await("the server's bytes to reach the runtime") { inbound.isNotEmpty() }
		val received = inbound.fold(ByteArray(0)) { acc, part -> acc + Base64.getMimeDecoder().decode(part) }
		assertArrayEquals(payload, received.takeLast(payload.size).toByteArray())

		assertEquals("", server.write("echo", encode("hello from cline")))
		val buffer = ByteArray(32)
		val read = peer.getInputStream().read(buffer)
		assertTrue("the write reached the peer", read > 0)
		assertEquals("hello from cline", String(buffer, 0, read, Charsets.UTF_8))
	}

	@Test
	fun writingBeforeAnyoneDialsInSaysSoInTheSentenceTheHostRetriesOn() {
		open("early")

		// `PipeRegistry` treats exactly this string as "the server has not arrived yet" and keeps queueing. Anything else —
		// including a bare exception — makes the stdio client believe stdin died, and it respawns the whole server.
		assertEquals("nothing has connected to early yet", server.write("early", encode("x")))
		assertEquals("no pipe named never-opened", server.write("never-opened", encode("x")))
	}

	@Test
	fun eofFromThePeerIsReportedAndFreesTheSlot() {
		val endpoint = open("eof")
		val peer = dial(endpoint.port)
		peer.presentToken(endpoint.token)
		await("the connection to be accepted") { server.write("eof", encode("x")) == "" }

		// Closing the socket is the kill: EOF is how a stdio server is normally asked to stop, and nothing else is tracked.
		peer.close()

		await("the close to reach the runtime") { closings.isNotEmpty() }
		assertTrue(closings.peek().orEmpty(), closings.peek().orEmpty().contains("closed"))
		assertEquals("no pipe named eof", server.write("eof", encode("x")))
	}

	@Test
	fun reopeningAnIdLeavesTheNewListenerOwningTheSlot() {
		val first = open("dup")
		val second = open("dup")
		assertNotEquals("re-opening replaces the socket rather than stacking one", first.port, second.port)

		try {
			dial(first.port).close()
			fail("the replaced listener should be closed — that close is the whole teardown")
		} catch (expected: IOException) {
			// Connection refused. Exactly the point: one `close()` tears a pipe down.
		}

		// The old accept thread wakes from its closed listener some time after this and cleans up. Before the identity check
		// in `acceptLoop` it removed the slot *by name*, which dropped this new pipe and left the host reading "no pipe
		// named x" about a socket that was listening fine. Give it the chance to try.
		Thread.sleep(200)

		val peer = dial(second.port)
		peer.presentToken(second.token)
		await("the replacement's handshake") { server.write("dup", encode("still here")) == "" }
	}

	@Test
	fun shutdownClosesEveryListener() {
		val endpoints = listOf(open("a"), open("b"), open("c"))
		server.shutdown()

		// Each listener went with it; there is no per-socket bookkeeping left to leak. Polled
		// rather than dialed once — see `awaitRefused` for the beat after a synchronous close.
		for (endpoint in endpoints) {
			awaitRefused(endpoint.port, "shutdown left it listening")
		}
	}
}
