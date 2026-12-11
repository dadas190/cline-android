package ai.cline.host

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The progress throttle's clock, pinned. The byte pump produces a sample per chunk — hundreds a second for an
 * 8 MB file — and only the first sample, the samples after a quiet window, and completions may reach the page.
 * A unit stuck at 95% while the file already landed reads as a hung transfer, so completion is never throttled.
 */
class TransferProgressThrottleTest {
	private var clock = 0L

	private fun throttle() = TransferProgressThrottle(minIntervalMs = 200L) { clock }

	@Test
	fun theFirstSampleRidesImmediately() {
		assertTrue(throttle().shouldEmit(100, 1000))
	}

	@Test
	fun samplesInsideTheQuietWindowAreSuppressed() {
		val throttle = throttle()
		assertTrue(throttle.shouldEmit(100, 1000))
		clock = 100
		assertFalse(throttle.shouldEmit(200, 1000))
		clock = 199
		assertFalse(throttle.shouldEmit(300, 1000))
	}

	@Test
	fun theNextSampleRidesOnceTheWindowHasPassed() {
		val throttle = throttle()
		assertTrue(throttle.shouldEmit(100, 1000))
		clock = 200
		assertTrue(throttle.shouldEmit(200, 1000))
	}

	@Test
	fun completionRidesEvenInsideTheQuietWindow() {
		val throttle = throttle()
		assertTrue(throttle.shouldEmit(100, 1000))
		clock = 50
		assertTrue(throttle.shouldEmit(1000, 1000))
	}

	@Test
	fun aTransferWithNoKnownTotalNeverRides() {
		val throttle = throttle()
		assertFalse(throttle.shouldEmit(100, 0))
		assertFalse(throttle.shouldEmit(100, -1))
	}
}