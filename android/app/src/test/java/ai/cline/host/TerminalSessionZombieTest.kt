package ai.cline.host

import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.CopyOnWriteArrayList
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The zombie terminal, pinned down — and the thread the bytes travel on.
 *
 * A phone terminal once sat at "ready" for ten minutes while every keystroke written to it failed — the transport
 * had died seconds after the shell opened, but nothing in the app noticed. The reason is JSch's split brain: the
 * channel's `isClosed` waits for a close exchange that a mid-path death never sends, and the session's own flag
 * only flips when its read loop happens to wake — so the flags a watcher polls can all read "alive" over a corpse.
 *
 * What these tests hold are the witnesses that cannot be fooled that way. A write that fails *is* the session's
 * death, reported once — the failed keystroke itself is the liveness probe — and a handle that says "closed" ends
 * the session through the watcher. Both are driven through the handle's probes, the same seam production fills with
 * `channel.isClosed || !session.isConnected`, so neither a device nor an SSH host is needed.
 *
 * And because the "typing does nothing" report turned out to be Android refusing the socket write itself —
 * `NetworkOnMainThreadException`, every keystroke, from the TextWatcher's thread — one test pins the fix: the
 * stream is touched on the terminal's writer thread, never on the caller's.
 *
 * What these cannot cover is the wiring itself — that the production probe really consults the session — and the
 * reconnect's timing, which is ShellView's and needs a phone.
 */
class TerminalSessionZombieTest {

	private val states = CopyOnWriteArrayList<TerminalSession.State>()

	/** A flag a test flips across threads; the watcher polls it on its own thread. */
	private class Flag(@Volatile var value: Boolean = false)

	private fun handle(
		closed: Flag = Flag(),
		stream: OutputStream = noopStream(),
	) = TerminalHandle(
		isClosedProbe = { closed.value },
		resizeProbe = { _, _ -> },
		streamProvider = { stream },
		release = {},
	)

	private fun session(handle: TerminalHandle) = TerminalSession(
		destination = "testhost",
		channelOpener = { _, _, _ -> handle to null },
		onOutput = { _, _, _ -> },
		onState = { states.add(it) },
	)

	private fun noopStream() = object : OutputStream() {
		override fun write(value: Int) = Unit

		override fun write(buffer: ByteArray, offset: Int, length: Int) = Unit
	}

	/** A stream whose every write dies the way JSch's does when the far side is a corpse. */
	private fun deadStream(cause: String) = object : OutputStream() {
		override fun write(value: Int) {
			throw IOException(cause)
		}

		override fun write(buffer: ByteArray, offset: Int, length: Int) {
			throw IOException(cause)
		}

		override fun flush() {
			throw IOException(cause)
		}
	}

	/** Wait for a collected state to match; the connect happens on a worker, so tests never sleep on faith. */
	private fun awaitState(
		timeoutMs: Long = 5_000,
		predicate: (TerminalSession.State) -> Boolean,
	): TerminalSession.State? {
		val deadline = System.currentTimeMillis() + timeoutMs
		while (System.currentTimeMillis() < deadline) {
			states.firstOrNull(predicate)?.let { return it }
			Thread.sleep(20)
		}
		return null
	}

	@Test
	fun `a write that fails ends the session once so the shell reconnects`() {
		val s = session(handle(stream = deadStream("Already closed")))
		s.connect(80, 24)
		assertEquals(TerminalSession.State.Ready, awaitState { it === TerminalSession.State.Ready })

		// The write is handed to the writer thread — accepted at once, the failure discovered there.
		assertEquals("", s.write("ls\n".toByteArray()))

		val ended = awaitState { it is TerminalSession.State.Ended }
		assertTrue("a failed write must end the session: $ended", ended is TerminalSession.State.Ended)
		assertTrue(
			"the reason must carry the failure: ${(ended as TerminalSession.State.Ended).reason}",
			ended.reason.contains("Already closed"),
		)

		// The same corpse probed again must not schedule a second death.
		s.write("ls\n".toByteArray())
		Thread.sleep(300)
		assertEquals("exactly one Ended", 1, states.count { it is TerminalSession.State.Ended })
		s.close()
	}

	@Test
	fun `the socket write happens on the writer thread, never the caller`() {
		// The bug behind "typing does nothing" on every release: JSch's channel write is a socket write, and
		// Android's StrictMode throws NetworkOnMainThreadException on the main thread — so the stream must be
		// touched on the terminal's writer, a queue-cycle away from the keystroke that asked for it.
		val caller = Thread.currentThread().name
		val writers = CopyOnWriteArrayList<String>()
		val recording = object : OutputStream() {
			override fun write(value: Int) {
				writers.add(Thread.currentThread().name)
			}

			override fun write(buffer: ByteArray, offset: Int, length: Int) {
				writers.add(Thread.currentThread().name)
			}
		}
		val s = session(handle(stream = recording))
		s.connect(80, 24)
		assertEquals(TerminalSession.State.Ready, awaitState { it === TerminalSession.State.Ready })

		assertEquals("", s.write("ls\n".toByteArray()))

		val deadline = System.currentTimeMillis() + 5_000
		while (writers.isEmpty() && System.currentTimeMillis() < deadline) Thread.sleep(20)
		assertTrue("the writer thread must do the write", writers.isNotEmpty())
		assertTrue("no write may happen on the caller's thread: $writers", writers.none { it == caller })
		assertTrue("the write happens on the terminal's writer: $writers", writers.all { it.startsWith("cline-terminal-writer") })
		s.close()
	}

	@Test
	fun `the watcher ends the session when the handle reports closed`() {
		val closed = Flag()
		val s = session(handle(closed = closed))
		s.connect(80, 24)
		assertEquals(TerminalSession.State.Ready, awaitState { it === TerminalSession.State.Ready })

		closed.value = true
		val ended = awaitState { it is TerminalSession.State.Ended }
		assertTrue("the watcher must notice a closed handle: $ended", ended is TerminalSession.State.Ended)
		s.close()
	}

	@Test
	fun `a write failure and the watcher together still report one death`() {
		val closed = Flag()
		val s = session(handle(closed = closed, stream = deadStream("Already closed")))
		s.connect(80, 24)
		assertEquals(TerminalSession.State.Ready, awaitState { it === TerminalSession.State.Ready })

		closed.value = true
		s.write("ls\n".toByteArray())
		Thread.sleep(600) // Long enough for the watcher's quarter-second poll to see the same death.
		assertEquals("exactly one Ended despite two death signals", 1, states.count { it is TerminalSession.State.Ended })
		s.close()
	}

	@Test
	fun `a write that goes out leaves the session alone`() {
		val s = session(handle())
		s.connect(80, 24)
		assertEquals(TerminalSession.State.Ready, awaitState { it === TerminalSession.State.Ready })

		assertEquals("", s.write("ls\n".toByteArray()))
		Thread.sleep(300)
		assertTrue("a healthy write must not end the session", states.none { it is TerminalSession.State.Ended })
		s.close()
	}
}
