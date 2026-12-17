package ai.cline.host

import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * The persistent Termux command channel: the wire protocol, the connection's lifecycle against daemons that live,
 * die mid-conversation, and never answer, and — the part no laptop can fake on Termux's behalf — the bundled daemon
 * script itself, run here by a real bash against a real socket.
 *
 * Plain JVM tests, like [McpPipeServerTest]: no emulator, no Android. What they buy is that a change to the framing,
 * the relaunch policy or the script cannot silently break the one path every tool call on a phone workspace takes.
 */
class TermuxChannelClientTest {

	private fun daemonTemplate(): String {
		val candidates = listOf(
			"src/main/assets/host/termux-channel-daemon.sh",
			"app/src/main/assets/host/termux-channel-daemon.sh",
			"../app/src/main/assets/host/termux-channel-daemon.sh",
		)
		for (candidate in candidates) {
			val file = File(candidate)
			if (file.isFile) return file.readText()
		}
		throw AssertionError("the daemon script asset was not found from ${File("").absolutePath}")
	}

	private fun assumeBash() {
		assumeTrue("bash is not installed", File("/bin/bash").canExecute())
		val probe = ProcessBuilder(
			"/bin/bash",
			"-c",
			"command -v base64 >/dev/null && command -v timeout >/dev/null && command -v seq >/dev/null && command -v wc >/dev/null",
		).start()
		assumeTrue(
			"coreutils the daemon script needs are not installed",
			probe.waitFor(5, TimeUnit.SECONDS) && probe.exitValue() == 0,
		)
	}

	private fun b64(value: String): String = Base64.getEncoder().encodeToString(value.toByteArray(Charsets.UTF_8))

	// ---------------------------------------------------------------- the wire

	@Test
	fun aRequestLineCarriesTheIdTheTimeoutAndTheBase64Script() {
		val script = "echo 'héllo wörld' && cd /tmp"
		val line = TermuxChannelConnection.encodeRequest("42", 5000L, script)
		assertTrue("a request line must end at the newline or the daemon's read loop desynchronizes", line.endsWith("\n"))
		val parts = line.trim().split(' ')
		assertEquals(3, parts.size)
		assertEquals("42", parts[0])
		assertEquals("5000", parts[1])
		// The script rides base64 for exactly this reason: newlines, quotes and NULs in it cannot end a line.
		assertEquals(script, String(Base64.getDecoder().decode(parts[2]), Charsets.UTF_8))
	}

	@Test
	fun anAnswerLineParsesBackIntoThePayload() {
		val ok = TermuxChannelConnection.parseOutcome("7 0 0 ${b64("out")} ${b64("err")}", "7")
		assertEquals(ChannelOutcome.Success("out", "err", 0, false), ok)
		val cut = TermuxChannelConnection.parseOutcome("7 3 1 ${b64("o")} ${b64("")}", "7")
		assertNotNull(cut)
		assertEquals(3, cut!!.exitCode)
		assertTrue(cut.truncated)
		assertEquals("", cut.stderr)
		// Empty streams are five fields, not four: the answer line always carries both bases.
		val empty = TermuxChannelConnection.parseOutcome("7 0 0  ", "7")
		assertNotNull(empty)
		assertEquals("", empty!!.stdout)
		assertEquals("", empty.stderr)
		// Not this command's answer, not an answer at all: null, which the connection turns into a channel break.
		assertNull(TermuxChannelConnection.parseOutcome("8 0 0 ${b64("x")} ", "7"))
		assertNull(TermuxChannelConnection.parseOutcome("7 0 0 ${b64("x")}", "7"))
		assertNull(TermuxChannelConnection.parseOutcome("7 x 0  ", "7"))
		assertNull(TermuxChannelConnection.parseOutcome("garbage", "7"))
	}

	@Test
	fun theResultJsonMatchesTheHostContract() {
		val payload = JSONObject(ChannelOutcome.Success("o", "e", 0, false).toJson())
		assertEquals("o", payload.getString("stdout"))
		assertEquals("e", payload.getString("stderr"))
		assertEquals(0, payload.getInt("exitCode"))
		assertFalse("truncated must only appear when output was actually cut", payload.has("truncated"))
		val cut = JSONObject(ChannelOutcome.Success("o", "e", 1, true).toJson())
		assertTrue(cut.getBoolean("truncated"))
		assertTrue(cut.getString("stderr").contains("capture limit"))
	}

	@Test
	fun theDaemonScriptTakesThePortTheTokenAndTheOutputCeiling() {
		val script = TermuxChannelConnection.daemonScript(daemonTemplate(), 41234, "f00d")
		assertTrue(script.contains("/dev/tcp/127.0.0.1/41234"))
		assertTrue(script.contains("'f00d'"))
		assertTrue(script.contains("1000000"))
		assertFalse(
			"a placeholder left in the script would launch a daemon dialing a literal __PORT__",
			script.contains("__PORT__") || script.contains("__TOKEN__") || script.contains("__MAX_OUTPUT__"),
		)
		// A template that lost a placeholder is refused, not silently launched against the wrong place.
		try {
			TermuxChannelConnection.daemonScript("# nothing here", 1, "t")
			fail("a template without placeholders must be refused")
		} catch (expected: IllegalArgumentException) {
			// the refusal is the assertion
		}
	}

	// ------------------------------------------- the script, run by a real bash

	@Test
	fun theDaemonScriptIsSyntacticallyValidBash() {
		assumeBash()
		val home = Files.createTempDirectory("cline-daemon-syntax").toFile()
		try {
			val script = TermuxChannelConnection.daemonScript(daemonTemplate(), 41234, "deadbeef")
			val scriptFile = File(home, "daemon.sh").apply { writeText(script) }
			val probe = ProcessBuilder("/bin/bash", "-n", scriptFile.absolutePath)
				.redirectError(ProcessBuilder.Redirect.to(File(home, "syntax.log")))
				.start()
			assertTrue("bash -n rejected the script:\n${File(home, "syntax.log").readText()}", probe.waitFor(10, TimeUnit.SECONDS))
			assertEquals(0, probe.exitValue())
		} finally {
			home.deleteRecursively()
		}
	}

	@Test
	fun theDaemonScriptServesRealCommandsWhenRunByBash() {
		assumeBash()
		val home = Files.createTempDirectory("cline-daemon-e2e").toFile()
		val listener = ServerSocket(0, 2, InetAddress.getByName(LoopbackSockets.LOOPBACK))
		val token = LoopbackSockets.token(16)
		val script = TermuxChannelConnection.daemonScript(daemonTemplate(), listener.localPort, token)
		val scriptFile = File(home, "daemon.sh").apply { writeText(script) }
		val process = ProcessBuilder("/bin/bash", scriptFile.absolutePath)
			.redirectError(ProcessBuilder.Redirect.to(File(home, "daemon-stderr.log")))
			.apply { environment()["HOME"] = home.absolutePath }
			.start()
		try {
			listener.soTimeout = 15_000
			val conn = listener.accept()
			conn.soTimeout = 15_000
			val reader = BufferedReader(InputStreamReader(conn.getInputStream(), Charsets.UTF_8))
			// The handshake is the authentication: the first line is the token, and only then does the daemon serve.
			assertEquals(token, reader.readLine())

			// A malformed line is skipped, not fatal — a daemon that died here would take every later command with it.
			conn.getOutputStream().write("!!! not a request\n".toByteArray(Charsets.UTF_8))
			conn.getOutputStream().flush()

			val first = answer(reader, conn, "1", 5_000, "echo hello-from-daemon")
			assertEquals("0", first[1])
			assertEquals("0", first[2])
			assertTrue(
				String(Base64.getMimeDecoder().decode(first[3]), Charsets.UTF_8).contains("hello-from-daemon"),
			)
			assertEquals("", first[4])

			val failing = answer(reader, conn, "2", 5_000, "echo oops >&2; exit 3")
			assertEquals("3", failing[1])
			assertEquals("0", failing[2])
			assertTrue(String(Base64.getMimeDecoder().decode(failing[4]), Charsets.UTF_8).contains("oops"))

			// The daemon runs each command under `timeout`, so a hung command cannot hold the channel forever.
			val hung = answer(reader, conn, "3", 1_500, "sleep 5")
			assertEquals("124", hung[1])

			// Over the ceiling, output is cut and the flag set — the answer line stays one line, bounded.
			val capped = answer(reader, conn, "4", 10_000, "seq 1 200000")
			assertEquals("0", capped[1])
			assertEquals("1", capped[2])
			assertEquals(1_000_000, Base64.getMimeDecoder().decode(capped[3]).size)

			// Closing the socket is the kill: the read loop ends on the EOF and the trap takes the work dir with it.
			conn.close()
			assertTrue("the daemon did not exit after its socket closed", process.waitFor(5, TimeUnit.SECONDS))
			assertEquals(0, process.exitValue())
			val leftovers = File(home, ".cache/cline-termux-channel").listFiles()?.filter { it.name.startsWith("run-") }
			assertTrue("the daemon's trap should have removed its work dir, found $leftovers", leftovers.isNullOrEmpty())
		} finally {
			runCatching { process.destroyForcibly() }
			runCatching { listener.close() }
			runCatching { home.deleteRecursively() }
		}
	}

	private fun answer(
		reader: BufferedReader,
		conn: Socket,
		id: String,
		timeoutMs: Long,
		script: String,
	): List<String> {
		conn.soTimeout = 15_000
		conn.getOutputStream().write(TermuxChannelConnection.encodeRequest(id, timeoutMs, script).toByteArray(Charsets.UTF_8))
		conn.getOutputStream().flush()
		val line = reader.readLine() ?: error("the daemon closed without answering $id")
		return line.split(' ')
	}

	// ------------------------------------------------- the connection lifecycle

	/** Stands in for the Termux-side daemon: one dial-in, one request/answer loop, a personality chosen per test. */
	private enum class DaemonMode {
		/** Answers every request. */
		NORMAL,

		/** Reads one request and vanishes without answering — the daemon died *after* the request was on the wire. */
		SILENT_DEATH,

		/** Reads one request and never answers, then waits for the peer to go away. */
		NO_ANSWER,
	}

	private inner class FakeDaemon(
		private val port: Int,
		private val token: String,
		private val mode: DaemonMode = DaemonMode.NORMAL,
	) : Thread("fake-daemon") {

		@Volatile
		private var socket: Socket? = null

		init {
			isDaemon = true
		}

		override fun run() {
			try {
				val s = Socket()
				s.connect(InetSocketAddress(InetAddress.getByName(LoopbackSockets.LOOPBACK), port), 3_000)
				socket = s
				s.getOutputStream().write("$token\n".toByteArray(Charsets.UTF_8))
				s.getOutputStream().flush()
				val reader = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
				while (true) {
					val line = reader.readLine() ?: break
					if (mode == DaemonMode.NO_ANSWER || mode == DaemonMode.SILENT_DEATH) {
						// One request consumed, then silence: SILENT_DEATH drops the connection, NO_ANSWER just stops.
						if (mode == DaemonMode.SILENT_DEATH) {
							dieAbruptly()
							return
						}
						val ignore = reader.readLine() // blocks until the test disposes the channel
						if (ignore == null) break
						return
					}
					val id = line.split(' ').firstOrNull() ?: continue
					val answer = "$id 0 0 ${b64("out-$id")} \n"
					s.getOutputStream().write(answer.toByteArray(Charsets.UTF_8))
					s.getOutputStream().flush()
				}
			} catch (error: IOException) {
				// The peer going away is the normal end of a fake daemon's life.
			}
		}

		/** close() with SO_LINGER 0: the peer's next write gets a reset instead of the kernel's graceful FIN. */
		fun dieAbruptly() {
			runCatching { socket?.setSoLinger(true, 0) }
			runCatching { socket?.close() }
		}
	}

	private val portInScript = Regex("/dev/tcp/127\\.0\\.0\\.1/(\\d+)")
	private val tokenInScript = Regex("printf '%s\\\\n' '([0-9a-f]+)'")

	/** A [TermuxChannelConnection] wired to fake daemons, with a launch budget short enough for tests. */
	private inner class Harness(
		val mode: DaemonMode = DaemonMode.NORMAL,
		val connectBudgetMs: Long = 8_000,
		val readGraceMs: Long = 15_000,
		val launchError: Exception? = null,
	) {
		val launched = ConcurrentLinkedQueue<String>()
		val daemons = ConcurrentLinkedQueue<FakeDaemon>()

		val connection = TermuxChannelConnection(
			launchDaemon = { script ->
				launched.add(script)
				if (launchError != null) throw launchError
				val port = portInScript.find(script)?.groupValues?.get(1)?.toInt()
					?: error("the script did not dial the channel's port: $script")
				val token = tokenInScript.find(script)?.groupValues?.get(1)
					?: error("the script did not carry the handshake token: $script")
				FakeDaemon(port, token, mode).also { daemons.add(it); it.start() }
			},
			daemonTemplate = { daemonTemplate() },
			connectBudgetMs = connectBudgetMs,
			readGraceMs = readGraceMs,
		)

		fun dispose() {
			connection.dispose()
			daemons.forEach { runCatching { it.interrupt() } }
		}
	}

	@Test
	fun theChannelCarriesCommandsOverOneConnection() {
		val harness = Harness()
		try {
			harness.connection.open()
			assertEquals(1, harness.launched.size)
			assertEquals(ChannelOutcome.Success("out-c1", "", 0, false), harness.connection.execute("c1", "echo one", 3_000))
			assertEquals(ChannelOutcome.Success("out-c2", "", 0, false), harness.connection.execute("c2", "echo two", 3_000))
			// One daemon served both commands: the whole point of the channel is that the second call does not pay
			// for a new Termux task.
			assertEquals(1, harness.launched.size)
			assertEquals(1, harness.daemons.size)
		} finally {
			harness.dispose()
		}
	}

	@Test
	fun aDaemonThatDiesBetweenCommandsIsRelaunchedAndTheCommandStillLands() {
		val harness = Harness()
		try {
			harness.connection.open()
			harness.connection.execute("c1", "echo one", 3_000)
			// The daemon dies after its answer was delivered. Nothing on the client side knows yet.
			harness.daemons.first().dieAbruptly()
			Thread.sleep(300)
			val third = harness.connection.execute("c3", "echo three", 3_000)
			assertEquals(ChannelOutcome.Success("out-c3", "", 0, false), third)
			// A broken *write* proves the daemon never saw the request, so relaunching and retrying cannot double-run.
			assertEquals(2, harness.launched.size)
		} finally {
			harness.dispose()
		}
	}

	@Test
	fun aDaemonThatDiesAfterTheRequestWasSentFailsHonestlyWithoutRetrying() {
		val harness = Harness(DaemonMode.SILENT_DEATH)
		try {
			harness.connection.open()
			val outcome = harness.connection.execute("c1", "echo one", 3_000)
			assertTrue(outcome is ChannelOutcome.Failure)
			val message = (outcome as ChannelOutcome.Failure).message
			assertTrue(message, message.contains("after the command was sent"))
			// No retry: the daemon might have run the command before dying, and a retry could run it twice.
			assertEquals(1, harness.launched.size)
		} finally {
			harness.dispose()
		}
	}

	@Test
	fun aDaemonThatNeverAnswersFailsAfterTheReadGrace() {
		val harness = Harness(DaemonMode.NO_ANSWER, readGraceMs = 400)
		try {
			harness.connection.open()
			val startedAt = System.currentTimeMillis()
			val outcome = harness.connection.execute("c1", "echo one", 300)
			val elapsed = System.currentTimeMillis() - startedAt
			assertTrue(outcome is ChannelOutcome.Failure)
			assertTrue((outcome as ChannelOutcome.Failure).message.contains("did not answer"))
			// The grace is a ceiling on the wait, not a floor: the failure landed near timeout+grace, not at the budget.
			assertTrue("the failure took ${elapsed}ms, expected near 700ms", elapsed < 5_000)
		} finally {
			harness.dispose()
		}
	}

	@Test
	fun aDialInWithoutTheTokenIsRefused() {
		val scripts = ConcurrentLinkedQueue<String>()
		val connection = TermuxChannelConnection(
			launchDaemon = { script -> scripts.add(script) },
			daemonTemplate = { daemonTemplate() },
		)
		try {
			connection.open()
			val script = scripts.first()
			val port = portInScript.find(script)?.groupValues?.get(1)?.toInt() ?: error("no port in the script")
			val token = tokenInScript.find(script)?.groupValues?.get(1) ?: error("no token in the script")
			// The wrong token gets no word of the protocol — just the close. Any app can dial a loopback port, so
			// without this gate the channel would execute whatever connected.
			val wrong = Socket()
			wrong.connect(InetSocketAddress(InetAddress.getByName(LoopbackSockets.LOOPBACK), port), 3_000)
			wrong.soTimeout = 3_000
			wrong.getOutputStream().write("deadbeefdeadbeefdeadbeefdeadbeef\n".toByteArray(Charsets.UTF_8))
			wrong.getOutputStream().flush()
			assertEquals("an unauthenticated dial-in must be closed", -1, wrong.getInputStream().read())
			wrong.close()
			// The right token is accepted, and the channel then waits for the first request line.
			val right = Socket()
			right.connect(InetSocketAddress(InetAddress.getByName(LoopbackSockets.LOOPBACK), port), 3_000)
			right.soTimeout = 600
			right.getOutputStream().write("$token\n".toByteArray(Charsets.UTF_8))
			right.getOutputStream().flush()
			try {
				val first = right.getInputStream().read()
				fail("the accepted dial-in must stay open, but read returned $first")
			} catch (expected: SocketTimeoutException) {
				// exactly the wanted outcome: the handshake passed and the channel is waiting for a command
			}
			right.close()
		} finally {
			connection.dispose()
		}
	}

	@Test
	fun aDisposedChannelAnswersFailureWithoutLaunching() {
		val harness = Harness()
		try {
			harness.connection.open()
			harness.connection.dispose()
			val outcome = harness.connection.execute("c1", "echo one", 3_000)
			assertTrue(outcome is ChannelOutcome.Failure)
			assertTrue((outcome as ChannelOutcome.Failure).message.contains("closed"))
			assertEquals("a disposed channel must not resurrect the daemon", 1, harness.launched.size)
		} finally {
			harness.dispose()
		}
	}

	@Test
	fun aLaunchFailureIsReportedImmediatelyWithoutBurningTheBudget() {
		val harness = Harness(launchError = TermuxChannelUnavailable("no RUN_COMMAND permission"))
		try {
			val startedAt = System.currentTimeMillis()
			harness.connection.open()
			val outcome = harness.connection.execute("c1", "echo one", 3_000)
			val elapsed = System.currentTimeMillis() - startedAt
			assertTrue(outcome is ChannelOutcome.Failure)
			assertTrue((outcome as ChannelOutcome.Failure).message.contains("no RUN_COMMAND permission"))
			// A precondition polling cannot fix must not make the user wait out the connect budget to learn it.
			assertTrue("a known-unfixable launch took ${elapsed}ms, expected immediate", elapsed < 2_000)
		} finally {
			harness.dispose()
		}
	}
}