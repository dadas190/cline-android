package ai.cline.host

import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The channel a stdio MCP server runs on when the workspace is on another machine.
 *
 * The channel itself is JSch's and needs a host to talk to, so what these tests hold is everything *around* it — and one
 * rule in particular. `McpSshPipeServer.write` has to answer non-empty while the channel is still being opened, and empty
 * once it is up: `exec/pipe.ts` queues bytes against any refusal until the first write lands, and reads that first success
 * as "connected", after which a refusal is fatal. Getting it backwards is the silent failure — a write answered with ""
 * before the channel exists marks the pipe live and hands the SDK an `initialize` that went nowhere. The wording itself is
 * the loopback server's, kept so a failure reads the same on either transport, and pinned for that reason rather than
 * because anything branches on it.
 *
 * Also pinned: that a pipe is registered *before* its channel is opened, so `open` can answer at once instead of holding
 * the host thread through a key exchange; that a channel which never comes up is reported through `closer`, the seam a
 * dial-in that never arrives already uses; and that a stale worker cannot drop the pipe that replaced it.
 *
 * What this cannot cover is the part that needs a far side: that bytes written to a channel's output stream reach the
 * process, that `flush()` is what puts them on the wire, and that closing the channel kills the server. Those are JSch's
 * contract and sshd's behaviour, and the only honest test of them is a device.
 */
class McpSshPipeServerTest {

	private val inbound = ConcurrentLinkedQueue<String>()
	private val closings = ConcurrentLinkedQueue<String>()
	private val servers = mutableListOf<McpSshPipeServer>()

	/** Counted down in [tearDown], so a worker still waiting cannot outlive the test that made it. */
	private val gates = mutableListOf<CountDownLatch>()

	@After
	fun tearDown() {
		for (latch in gates) {
			latch.countDown()
		}
		gates.clear()
		for (server in servers) {
			server.shutdown()
		}
		servers.clear()
	}

	private fun gate(): CountDownLatch = CountDownLatch(1).also { gates += it }

	/**
	 * A server whose channels never come up: the opener records the command, then waits for the gate. That wait is the
	 * window a real channel spends seconds in on a cold phone, and the one `PipeRecord` has to survive — bytes written
	 * into it must be queued, not read as a server that died.
	 */
	private fun serverThatNeverConnects(gate: CountDownLatch, onOpen: (String) -> Unit = {}): McpSshPipeServer =
		tracked(
			McpSshPipeServer(destination = DESTINATION) { command, _, _ ->
				onOpen(command)
				gate.await(5, TimeUnit.SECONDS)
				null to GAVE_UP
			},
		)

	/** Wire up the two seams [ClineHostEngine] wires up, and remember the server so [tearDown] can shut it down. */
	private fun tracked(server: McpSshPipeServer): McpSshPipeServer {
		server.sink = { _, base64 -> inbound.offer(base64) }
		server.closer = { id, reason -> closings.offer("$id:$reason") }
		servers += server
		return server
	}

	/** The close is reported from the worker that failed to open, so it lands a moment after `open` returned. */
	private fun awaitClosing(id: String): String {
		repeat(200) {
			closings.firstOrNull { it.startsWith("$id:") }?.let { return it }
			Thread.sleep(10)
		}
		throw AssertionError("no close was ever reported for $id; saw $closings")
	}

	@Test
	fun `open answers at once, with no port and no token`() {
		// A channel is a TCP connection and a key exchange, and the caller is the host thread that carries webview frames.
		// So the answer is the fact that a channel is being opened and nothing else: no socket was bound and there is nobody
		// to authenticate to, which is what `parseOpen` in `exec/pipe.ts` expects of this side of the wall.
		val server = serverThatNeverConnects(gate())

		val answer = JSONObject(server.open(ID, REQUEST))

		assertEquals("", answer.optString("error", ""))
		assertTrue(answer.optBoolean("channel"))
		assertFalse("a channel has no port to dial", answer.has("port"))
		assertFalse("a channel has no token to prove", answer.has("token"))
	}

	@Test
	fun `write refuses while the channel is still opening, in the words the loopback server uses`() {
		val server = serverThatNeverConnects(gate())
		server.open(ID, REQUEST)

		// Non-empty is the contract: `exec/pipe.ts` retries on any refusal that lands before the first success. The
		// wording is pinned because `McpPipeServer` returns the same sentence, and a failure that reads differently on
		// the two transports is a bad afternoon — not because anything branches on it.
		assertEquals("nothing has connected to $ID yet", server.write(ID, BASE64))
	}

	@Test
	fun `write to a pipe that was never opened says which id it wanted`() {
		val server = serverThatNeverConnects(gate())

		assertEquals("no pipe named mcp-gone", server.write("mcp-gone", BASE64))
	}

	@Test
	fun `a channel that cannot be opened is reported through the close, not thrown`() {
		val latch = gate()
		val server = serverThatNeverConnects(latch)
		server.open(ID, REQUEST)

		latch.countDown()

		// The seam `PipeRecord` already surfaces: a server that never arrives looks exactly like a dial-in that failed.
		val closing = awaitClosing(ID)
		assertTrue(closing.startsWith("$ID:"))
		assertTrue(closing.endsWith(GAVE_UP))
		// And it is gone, so the next write is answered as an id that was never opened rather than one still connecting.
		assertEquals("no pipe named $ID", server.write(ID, BASE64))
	}

	@Test
	fun `a request with no command is refused before anything is opened`() {
		val opened = mutableListOf<String>()
		val server = serverThatNeverConnects(gate()) { command -> opened += command }

		val blank = JSONObject(server.open(ID, """{"name":"echo","command":"   "}"""))
		assertEquals("a remote stdio pipe needs a command to run", blank.optString("error"))

		val broken = JSONObject(server.open(ID, "not json at all"))
		assertTrue(broken.optString("error").startsWith("malformed pipe request for $ID"))

		assertTrue("nothing should have been handed to a channel", opened.isEmpty())
	}

	@Test
	fun `a stale worker cannot drop the pipe that replaced it`() {
		val latch = gate()
		val server = serverThatNeverConnects(latch)
		server.open(ID, REQUEST)
		// Re-opened while the first attempt is still in its key exchange — which is what pressing Retry does.
		server.open(ID, REQUEST)

		latch.countDown()
		awaitClosing(ID)

		// Only the second worker's failure is reported. Removing by name at that point would drop the *new* pipe and leave
		// the host told "no pipe named x" about a channel that is open and working.
		val reported = closings.toList()
		assertEquals(1, reported.size)
		assertTrue(reported.single().startsWith("$ID:"))
		assertEquals("no pipe named $ID", server.write(ID, BASE64))
	}

	@Test
	fun `close is idempotent, and safe for an id that never existed`() {
		val server = serverThatNeverConnects(gate())
		server.open(ID, REQUEST)

		server.close(ID)
		server.close(ID)
		server.close("never-opened")

		assertEquals("no pipe named $ID", server.write(ID, BASE64))
		// Nothing reported: the host asked for this, so a server we hung up on ourselves is not a failure worth a row.
		assertTrue("a pipe we closed ourselves is not a failure: $closings", closings.isEmpty())
	}

	@Test
	fun `bytes are pushed in while the pipe is up, and not after it was hung up on`() {
		val latch = gate()
		val haveStream = CountDownLatch(1)
		val chunk = "hi".toByteArray()
		var emit: ChannelSink? = null
		val server = tracked(
			McpSshPipeServer(destination = DESTINATION) { _, onStdout, _ ->
				emit = onStdout
				haveStream.countDown()
				latch.await(5, TimeUnit.SECONDS)
				null to GAVE_UP
			},
		)
		server.open(ID, REQUEST)
		assertTrue("the worker never handed over a stream", haveStream.await(5, TimeUnit.SECONDS))

		// While the pipe is up, the far side's stdout goes straight back out — base64, because this boundary marshals text
		// and nothing else.
		emit?.invoke(chunk, 0, chunk.size)
		assertEquals(Base64.getEncoder().encodeToString(chunk), inbound.poll())

		server.close(ID)
		emit?.invoke(chunk, 0, chunk.size)

		// A pipe already being torn down has nobody to send to, and encoding its last bytes would only hand JS a server
		// that is a beat from being closed anyway.
		assertTrue("a hung-up pipe pushed ${inbound.size} chunk(s) anyway", inbound.isEmpty())
	}

	@Test
	fun `the stderr tail keeps what killed the server, not the banner that preceded it`() {
		val tail = StderrTail(20)
		tail.append("a".repeat(30))
		tail.append("boom")

		// A head would have kept the startup banner and dropped the one line the close reason has to quote.
		assertEquals("a".repeat(16) + "boom", tail.value())
	}

	@Test
	fun `the stderr tail is bounded, because it is the only copy of the far side's complaints`() {
		val tail = StderrTail(10)
		repeat(1_000) { tail.append("x") }

		assertEquals(10, tail.value().length)
	}

	private companion object {
		private const val DESTINATION = "dev@example.test"
		private const val ID = "mcp-echo-1"

		/** What `exec/pipe.ts` sends: the command line, wrapped the way every other remote script is wrapped. */
		private const val REQUEST = """{"name":"echo","command":"sh -c 'node s.js'"}"""
		private const val BASE64 = "aGk="
		private const val GAVE_UP = "the test gave up waiting"
	}
}
