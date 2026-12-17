package ai.cline.host

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The loopback socket shell a Termux-backed workspace's terminal rides.
 *
 * Plain JVM tests against real sockets on `127.0.0.1` — the same reasoning as [McpPipeServerTest]: what
 * matters here is the socket contract, not Android. The launch callback doubles as the far side — it dials
 * in from inside the callback, which the listener's backlog holds until `accept()` picks it up — so each
 * test drives the handshake without a thread of its own. On device the same code additionally has to
 * survive Termux's `RUN_COMMAND` and bash's `/dev/tcp`, which no laptop can reproduce; what this suite buys
 * is that a change here cannot silently break the handshake, the token gate, or the EOF that ends a shell.
 */
class SocketShellTest {

	private val inbound = ConcurrentLinkedQueue<String>()
	private val peerRef = AtomicReference<Socket?>()

	/** The dial-back script's port and token, read the way the far side's dial reads them. */
	private val portInScript = Regex("/dev/tcp/127\\.0\\.0\\.1/(\\d+)")
	private val tokenInScript = Regex("'([0-9a-f]{32})'")

	// A fixture, not a secret: the token is a handshake string the test holds on both ends of the
	// loopback. Written as a run of one hex digit so no secret scanner reads it as a leaked key.
	private val testToken = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

	// ——— the dial-back script ———

	@Test
	fun termuxScriptDialsLoopbackPresentsTheTokenAndExecsAnInteractiveBash() {
		val token = testToken
		val script = SocketShell.dialScript(WorkspaceTarget.Termux, 41234, token)
		assertTrue(script, script.contains("exec 3<>/dev/tcp/127.0.0.1/41234"))
		assertTrue(script, script.contains("printf '%s\\n' '$token' >&3"))
		assertTrue(script, script.contains("exec bash -i <&3 >&3 2>&3 3>&-"))
		// The order is the contract: the connection exists before the token rides it, and both before the shell.
		assertTrue(script.indexOf("/dev/tcp") < script.indexOf("printf"))
		assertTrue(script.indexOf("printf") < script.indexOf("exec bash -i"))
	}

	@Test
	fun distroScriptHandsTheDialledSocketToProotDistroLogin() {
		val token = testToken
		val script = SocketShell.dialScript(WorkspaceTarget.Distro("debian"), 41234, token)
		assertTrue(script, script.contains("exec 3<>/dev/tcp/127.0.0.1/41234"))
		assertTrue(script, script.contains("printf '%s\\n' '$token' >&3"))
		assertTrue(script, script.contains("proot-distro login 'debian' -- sh -c 'exec bash -i 2>/dev/null || exec sh -i'"))
		// The socket is under the standard streams before proot-distro is exec'd, and fd 3 closes behind it.
		assertTrue(script.indexOf("exec 0<&3 1>&3 2>&3 3>&-") < script.indexOf("proot-distro login"))
	}

	@Test
	fun aDistroNameIsQuotedNotHopedFor() {
		val script = SocketShell.dialScript(WorkspaceTarget.Distro("de'by"), 41234, "t")
		assertTrue(script, script.contains("proot-distro login 'de'\\''by'"))
	}

	@Test
	fun anSshTargetNeverDialsASocketShell() {
		val connection = SshConnection("id", "box", "10.0.0.1", 22, "u")
		val failure = runCatching { SocketShell.dialScript(WorkspaceTarget.Connection(connection), 41234, "t") }
		assertTrue("an SSH target must not produce a dial-back script", failure.isFailure)
	}
	// ——— the handshake over real loopback sockets ———

	/** A launch that records the script and, like the far side, dials the listener back from inside it. */
	private fun launcher(dial: (Socket, String) -> Unit): (String) -> Boolean = { script ->
		val port = portInScript.find(script)?.groupValues?.get(1)?.toInt()
		val token = tokenInScript.find(script)?.groupValues?.get(1)
		if (port != null && token != null) {
			val dialled = Socket()
			dialled.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 2_000)
			dialled.tcpNoDelay = true
			peerRef.set(dialled)
			dial(dialled, token)
		}
		true
	}

	/** The far side's half of the handshake: the token as its first line, then bytes on the same socket. */
	private val presentingToken: (Socket, String) -> Unit = { socket, token ->
		socket.getOutputStream().write((token + "\n").toByteArray(Charsets.UTF_8))
		socket.getOutputStream().flush()
	}

	private fun open(launch: (String) -> Boolean, timeoutMs: Long = 5_000): Pair<TerminalHandle?, String?> =
		SocketShell.openSocketShell(WorkspaceTarget.Termux, launch, timeoutMs) { bytes, offset, length ->
			inbound.offer(String(bytes, offset, length, Charsets.UTF_8))
		}

	@Test
	fun aTokenPresentedDialInBecomesAWorkingTerminal() {
		val (handle, reason) = open(launcher(presentingToken))
		assertNull("open failed: $reason", reason)
		val shell = checkNotNull(handle) { "open must hand back a handle" }
		peerRef.get()!!.use { peer ->
			// App -> far side: the handle's stream writes to the peer's socket.
			shell.outputStream().write("ls\r".toByteArray(Charsets.UTF_8))
			shell.outputStream().flush()
			val received = StringBuilder()
			await("the command reaching the far side") {
				val input = peer.getInputStream()
				while (input.available() > 0) received.append(input.read().toChar())
				received.toString() == "ls\r"
			}
			assertEquals("ls\r", received.toString())
			// Far side -> app: the peer's bytes surface through the session's sink.
			peer.getOutputStream().write("root@phone:~# ".toByteArray(Charsets.UTF_8))
			peer.getOutputStream().flush()
			await("the prompt reaching the app") { inbound.isNotEmpty() }
			assertEquals("root@phone:~# ", inbound.poll())
			// A window change has nowhere to go without a pty — and must not break the stream doing it.
			shell.resize(80, 24)
			// Closing the handle is the kill: the peer sees EOF, exactly like a shell asked to stop.
			shell.disconnect()
			peer.soTimeout = 500
			await("the peer seeing EOF") {
				try {
					peer.getInputStream().read() == -1
				} catch (error: IOException) {
					false
				}
			}
			assertTrue(shell.isClosed())
		}
	}

	@Test
	fun aDialInThatHangsUpWithoutTheTokenIsRefused() {
		val (handle, reason) = open(launcher { socket, _ -> socket.close() })
		assertNull(handle)
		assertNotNull(reason)
		assertTrue(reason!!, reason.contains("token"))
	}

	@Test
	fun aPeerThatHangsUpEndsTheHandle() {
		val (handle, reason) = open(launcher(presentingToken))
		assertNull("open failed: $reason", reason)
		val shell = checkNotNull(handle) { "open must hand back a handle" }
		peerRef.get()!!.close()
		await("the handle noticing the far side is gone") { shell.isClosed() }
	}

	@Test
	fun noDialInTimesOutWithAReason() {
		val startedAt = System.currentTimeMillis()
		val (handle, reason) = open({ _ -> true }, timeoutMs = 400)
		assertNull(handle)
		assertNotNull(reason)
		assertTrue(reason!!, reason.contains("never dialled in"))
		assertTrue(
			"the wait must be bounded, took ${System.currentTimeMillis() - startedAt}ms",
			System.currentTimeMillis() - startedAt < 5_000,
		)
	}

	@Test
	fun aRefusedLaunchFailsWithoutWaiting() {
		val (handle, reason) = open({ _ -> false }, timeoutMs = 20_000)
		assertNull(handle)
		assertNotNull(reason)
		assertTrue(reason!!, reason.contains("Termux"))
	}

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
}