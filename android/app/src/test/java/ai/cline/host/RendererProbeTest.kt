package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The probe's verdict table, pinned.
 *
 * The grey screen that survived the renderer-death fixes was a page whose renderer was alive and whose app
 * was not — and the only thing that can tell those apart is what the probe asks and how the answer is read.
 * These are plain JVM tests over [RendererProbe.outcome] for the same reason [WorkspaceLaunchTest] exists over
 * `WorkspaceLaunch.decide`: the rule is the part worth testing, and the WebView edge around it stays thin.
 *
 * The raw values are spelled the way `WebView.evaluateJavascript` hands them back — a JSON-encoded string,
 * so quoted — because that encoding is exactly what the parser has to see through.
 */
class RendererProbeTest {

	@Test
	fun `no answer at all is silence`() {
		assertEquals(RendererProbe.Outcome.SILENT, RendererProbe.outcome(null))
	}

	@Test
	fun `a finished document with the app in its root is rendered`() {
		assertEquals(RendererProbe.Outcome.RENDERED, RendererProbe.outcome("\"complete|3\""))
		assertEquals(RendererProbe.Outcome.RENDERED, RendererProbe.outcome("\"complete|1\""))
	}

	@Test
	fun `an unquoted answer is read the same way`() {
		// The quotes are trimmed, not required: an answer that arrives bare is still an answer.
		assertEquals(RendererProbe.Outcome.RENDERED, RendererProbe.outcome("complete|3"))
	}

	@Test
	fun `a finished document with an empty root is the grey screen`() {
		// 0 children: React never mounted, or unmounted — the document is there, the app is not.
		assertEquals(RendererProbe.Outcome.EMPTY, RendererProbe.outcome("\"complete|0\""))
	}

	@Test
	fun `a finished document with no root element at all is empty too`() {
		// The script reports -1 when #root does not exist: not this page, or a DOM broken past recognition.
		// Either way nothing of the app is on screen, which is the verdict that matters.
		assertEquals(RendererProbe.Outcome.EMPTY, RendererProbe.outcome("\"complete|-1\""))
	}

	@Test
	fun `a document still loading is not judged yet`() {
		assertEquals(RendererProbe.Outcome.LOADING, RendererProbe.outcome("\"loading|0\""))
		assertEquals(RendererProbe.Outcome.LOADING, RendererProbe.outcome("\"interactive|5\""))
	}

	@Test
	fun `answers that are not the question asked are silence`() {
		// Garbage, a missing count, a count that is not a number, a readyState that is not one of the three
		// real ones: an answer this app cannot read is not an answer the page can be trusted on.
		assertEquals(RendererProbe.Outcome.SILENT, RendererProbe.outcome("\"\""))
		assertEquals(RendererProbe.Outcome.SILENT, RendererProbe.outcome("\"garbage\""))
		assertEquals(RendererProbe.Outcome.SILENT, RendererProbe.outcome("\"complete\""))
		assertEquals(RendererProbe.Outcome.SILENT, RendererProbe.outcome("\"complete|x\""))
		assertEquals(RendererProbe.Outcome.SILENT, RendererProbe.outcome("\"error|-1\""))
		assertEquals(RendererProbe.Outcome.SILENT, RendererProbe.outcome("\"readyState|complete|3\""))
	}

	@Test
	fun `the script reports both halves in one string`() {
		// The shape the parser and the page have to agree on, spelled out so a change to either side fails here.
		val script = RendererProbe.SCRIPT
		assertEquals(true, script.contains("document.readyState"))
		assertEquals(true, script.contains("getElementById('root')"))
		assertEquals(true, script.contains("childElementCount"))
		assertEquals(true, script.contains("'|'"))
	}
}