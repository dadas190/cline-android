package ai.cline.host

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The frame → scripts translation, pinned. The device that OOM'd on 12-25 serialized a 4019-row transcript
 * into one 26,151,294-character frame; quoting that into a single script needed the escaped copy (~54M
 * characters) plus the template's own StringBuilder (~54M more) on top of the frame, and the ~108 MB
 * allocations failed on the 256 MB heap — twice in thirteen seconds, the restart re-delivering the same
 * registration snapshot. The first chunked fix died the next night for the mirror-image reason (12-26: it
 * materialized every chunk script into a list — ~100 MB held live at once — and a 1 MB slice could not
 * allocate). These tests pin the streaming shape: the one script a small frame has always had, reset +
 * quoted chunks + join otherwise, and slices that cover the frame exactly.
 */
class FrameDeliveryTest {

	@Test
	fun aSmallFrameIsOneScriptInTheShapeItAlwaysHad() {
		val json = """{"type":"grpc_response","message":{}}"""
		val scripts = emitted(json)
		assertEquals(1, scripts.size)
		assertEquals("window.__clineDeliverFrame(${JSONObject.quote(json)});", scripts[0])
	}

	@Test
	fun theChunkingThresholdIsInclusive() {
		assertEquals(1, emitted("x".repeat(FrameDelivery.CHUNK_CHARS)).size)
		// One character over: reset + two pushes + deliver.
		assertEquals(4, emitted("x".repeat(FrameDelivery.CHUNK_CHARS) + "y").size)
	}

	@Test
	fun aHugeFrameBecomesAResetOnePushPerChunkAndADeliver() {
		val json = patterned(FrameDelivery.CHUNK_CHARS * 3 + 123)
		val scripts = emitted(json)
		assertEquals(FrameDelivery.RESET_SCRIPT, scripts.first())
		assertEquals(FrameDelivery.DELIVER_SCRIPT, scripts.last())
		val chunks = FrameDelivery.chunks(json).toList()
		assertEquals(chunks.size + 2, scripts.size)
		chunks.forEachIndexed { index, chunk ->
			assertEquals("window.__clineFrameBuffer.push(${JSONObject.quote(chunk)});", scripts[index + 1])
		}
	}

	@Test
	fun theDeliverScriptJoinsTheBufferAndReleasesIt() {
		assertTrue(FrameDelivery.DELIVER_SCRIPT.contains("b.join("))
		assertTrue(FrameDelivery.DELIVER_SCRIPT.contains("__clineDeliverFrame"))
		assertTrue(FrameDelivery.DELIVER_SCRIPT.contains("__clineFrameBuffer=null"))
	}

	@Test
	fun chunksCoverTheFrameExactlyAndRespectTheBound() {
		val json = patterned(FrameDelivery.CHUNK_CHARS * 5 + 7)
		val chunks = FrameDelivery.chunks(json).toList()
		assertEquals(json, chunks.joinToString(""))
		chunks.forEachIndexed { index, chunk ->
			assertTrue("chunk $index over the bound", chunk.length <= FrameDelivery.CHUNK_CHARS)
			// Only the surrogate-pair adjustment may make a chunk a character short of the bound, and only
			// for chunks that are not the last — the last one is whatever the frame has left.
			if (index > 0 && index < chunks.size - 1) {
				assertTrue("chunk $index too short", chunk.length >= FrameDelivery.CHUNK_CHARS - 1)
			}
		}
	}

	@Test
	fun aChunkBoundaryNeverSplitsASurrogatePair() {
		// The cut lands one character before an emoji: without the adjustment its high surrogate would end
		// one chunk and its low surrogate would start the next.
		val json = "x".repeat(FrameDelivery.CHUNK_CHARS - 1) + "\uD83D\uDE00" + "y".repeat(10)
		val chunks = FrameDelivery.chunks(json).toList()
		assertEquals(2, chunks.size)
		assertEquals("x".repeat(FrameDelivery.CHUNK_CHARS - 1), chunks[0])
		assertEquals("\uD83D\uDE00" + "y".repeat(10), chunks[1])

		// And with the cut exactly after the high surrogate's neighbour, the pair still moves whole.
		val json2 = "x".repeat(FrameDelivery.CHUNK_CHARS) + "\uD83D\uDE00"
		val chunks2 = FrameDelivery.chunks(json2).toList()
		assertEquals(2, chunks2.size)
		assertEquals("x".repeat(FrameDelivery.CHUNK_CHARS), chunks2[0])
		assertEquals("\uD83D\uDE00", chunks2[1])
	}

	@Test
	fun chunksOfADenselyEscapedFrameStaySingleLineWhenQuoted() {
		// The frames are dense in quotes, backslashes and newlines (the transcript rides inside a nested
		// stateJson, command output inside that): each chunk is quoted on its own, so no raw quote or
		// newline can end a script early. Asserted on the emitted scripts, because the quoting happens
		// inside forEachScript now.
		val unit = "\"quote\"\\back\nslash\tslash"
		val json = unit.repeat(FrameDelivery.CHUNK_CHARS / unit.length + 1)
		emitted(json).forEach { script ->
			assertFalse(script.contains("\n"))
			assertFalse(script.contains("\t"))
			assertFalse(script.contains("\"quote\""))
		}
	}

	/** Collects what [FrameDelivery.forEachScript] emits — the same order deliverFrame evaluates in. */
	private fun emitted(json: String): List<String> {
		val scripts = mutableListOf<String>()
		FrameDelivery.forEachScript(json) { scripts.add(it) }
		return scripts
	}

	/** A patterned frame: a slice that came back misaligned shows up as a content mismatch, not a length one. */
	private fun patterned(length: Int): String {
		val unit = """{"say":"text","text":"0123456789"}"""
		val builder = StringBuilder(length)
		while (builder.length < length) {
			builder.append(unit)
		}
		return builder.substring(0, length)
	}
}