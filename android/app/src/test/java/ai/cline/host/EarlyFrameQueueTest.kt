package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The boot queue's bounds, pinned. A page that never finishes loading — a dead renderer, a document stuck on an
 * error — must not be able to turn queued frames into a memory leak, and the eviction direction (oldest first) is
 * the safe one: the rebuilt page re-syncs from the boot RPCs, so only superseded state is ever lost.
 */
class EarlyFrameQueueTest {
	@Test
	fun framesDrainInTheOrderTheyWereAdded() {
		val queue = EarlyFrameQueue()
		assertTrue(queue.isEmpty)
		queue.add("first")
		queue.add("second")
		assertEquals(2, queue.size)
		assertEquals("first", queue.removeFirst())
		assertEquals("second", queue.removeFirst())
		assertTrue(queue.isEmpty)
	}

	@Test
	fun exceedingTheFrameCapEvictsTheOldestAndCountsIt() {
		val queue = EarlyFrameQueue(maxFrames = 2, maxBytes = Int.MAX_VALUE)
		queue.add("a")
		queue.add("b")
		queue.add("c")
		assertEquals(2, queue.size)
		assertEquals(1, queue.droppedCount)
		assertEquals("b", queue.removeFirst())
		assertEquals("c", queue.removeFirst())
		assertTrue(queue.isEmpty)
	}

	@Test
	fun exceedingTheByteCapEvictsTheOldest() {
		val queue = EarlyFrameQueue(maxFrames = 100, maxBytes = 5)
		queue.add("abc")
		queue.add("defg")
		assertEquals(1, queue.droppedCount)
		assertEquals("defg", queue.removeFirst())
		assertTrue(queue.isEmpty)
	}

	@Test
	fun aSingleFrameOverTheByteCapIsDroppedRatherThanSpinning() {
		// The bound is absolute: one frame that alone exceeds the cap is evicted (and counted) instead of
		// holding the queue over the limit forever. The page re-syncs from the boot RPCs either way.
		val queue = EarlyFrameQueue(maxFrames = 10, maxBytes = 2)
		queue.add("hello")
		assertTrue(queue.isEmpty)
		assertEquals(1, queue.droppedCount)
	}

	@Test
	fun clearEmptiesWithoutCountingDrops() {
		val queue = EarlyFrameQueue()
		queue.add("a")
		queue.add("b")
		queue.clear()
		assertTrue(queue.isEmpty)
		assertEquals(0, queue.droppedCount)
	}
}