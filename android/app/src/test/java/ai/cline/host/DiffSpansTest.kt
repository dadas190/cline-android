package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The diff's colour ranges — the pure half of the commit page's diff block.
 *
 * These pin the crash that used to take the app down when a commit was tapped: the view set a span before
 * appending its characters, so the first coloured line of a patch asked for a range beyond an empty builder's
 * length — an [IndexOutOfBoundsException] on the first `diff --git` header. The fix appends the text whole and
 * applies [diffSpans]' ranges afterwards, which only works because the ranges are offsets into the text; these
 * tests are what keep that true.
 */
class DiffSpansTest {

	@Test
	fun theFirstLineOfTheCrashingPatchIsSpannedFromZero() {
		// The exact first line of the patch that took the app down: 52 characters, asked for before a single
		// character had been appended.
		val text = "diff --git a/checkpoint_task.sh b/checkpoint_task.sh\n-old\n+new\n"
		assertEquals(
			listOf(
				DiffSpan(0, 52, DiffLineKind.META),
				DiffSpan(53, 57, DiffLineKind.DELETE),
				DiffSpan(58, 62, DiffLineKind.ADD),
			),
			diffSpans(text),
		)
	}

	@Test
	fun fileHeadersAreScaffoldingNotAdditionsOrRemovals() {
		// The `when` must read +++ and --- before + and -, or every new file's header is coloured as an
		// addition.
		assertEquals(
			listOf(DiffSpan(0, 13, DiffLineKind.META), DiffSpan(14, 27, DiffLineKind.META)),
			diffSpans("+++ b/new.txt\n--- /dev/null\n"),
		)
	}

	@Test
	fun blankLinesStayUncoloredAndTheTextNeedNotEndInANewline() {
		assertEquals(
			listOf(DiffSpan(0, 6, DiffLineKind.ADD), DiffSpan(8, 13, DiffLineKind.DELETE)),
			diffSpans("+first\n\n-last"),
		)
	}

	@Test
	fun anEmptyPatchAsksForNoRangesAtAll() {
		assertEquals(emptyList<DiffSpan>(), diffSpans(""))
	}

	@Test
	fun everyRangeLinesUpWithTheLineItColours() {
		val lines =
			listOf(
				"diff --git a/README.md b/README.md" to DiffLineKind.META,
				"index 1234567..89abcde 100644" to DiffLineKind.META,
				"--- a/README.md" to DiffLineKind.META,
				"+++ b/README.md" to DiffLineKind.META,
				"@@ -1,2 +1,3 @@ a hunk header" to DiffLineKind.HUNK,
				" context line carries no colour" to null,
				"+added" to DiffLineKind.ADD,
				"-removed" to DiffLineKind.DELETE,
			)
		val text = lines.joinToString("\n") { it.first }
		val expected = mutableListOf<DiffSpan>()
		var at = 0
		for ((line, kind) in lines) {
			if (kind != null) {
				expected += DiffSpan(at, at + line.length, kind)
			}
			at += line.length + 1
		}
		assertEquals(expected, diffSpans(text))
	}

	@Test
	fun everyRangeStaysInsideTheTextAndNeverReverses() {
		val text = "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n a\n+b\n-c\n"
		var previousEnd = -1
		for (span in diffSpans(text)) {
			assertTrue("a range must not be empty", span.start < span.end)
			assertTrue("ranges must not overlap or reverse", span.start >= previousEnd)
			assertTrue("a range must stay inside the text", span.end <= text.length)
			previousEnd = span.end
		}
	}
}