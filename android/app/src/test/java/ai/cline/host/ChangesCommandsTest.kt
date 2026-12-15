package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The changes page's half of the wire protocol, pinned the way [FileCommandsTest] pins the file manager's.
 *
 * The answers are fixture strings in the exact shape the script prints — marker, tab, fields — because that is the
 * contract the far side's git writes into and this parser reads back. The cases that matter are the ones where git's
 * output is not a plain count: a binary's `-`, a path with a tab in it, a repository with no commits, a folder with
 * no git at all, and a diff whose ranges no longer fit the file on screen.
 */
class ChangesCommandsTest {

	private val termux = WorkspaceTarget.Termux
	private val distro = WorkspaceTarget.Distro("ubuntu")

	private fun num(path: String, added: String, removed: String) = "${ChangesCommands.NUM_PREFIX}\t$added\t$removed\t$path"

	private fun status(path: String, letters: String) = "${ChangesCommands.STATUS_PREFIX}\t$letters $path"

	private fun recent(path: String) = "${ChangesCommands.RECENT_PREFIX}\t$path"

	@Test
	fun theScriptQuotesTheRootOnceAndStaysPosix() {
		val script = ChangesCommands.changesScript(termux, "/home/cline/project")
		// The root is the only user-supplied value, and it is quoted exactly once, like every composed script.
		assertEquals("p='/home/cline/project'", script.lineSequence().first())
		// The three questions, in the markers the parser reads back.
		assertTrue(script.contains(ChangesCommands.NOROOT))
		assertTrue(script.contains(ChangesCommands.NOGIT))
		assertTrue(script.contains(ChangesCommands.NOHEAD))
		assertTrue(script.contains("git rev-parse --show-toplevel"))
		assertTrue(script.contains("diff --numstat HEAD"))
		assertTrue(script.contains("status --porcelain=v1 -uall"))
		// Renames off and quoting off: two fewer answer shapes, and non-ASCII paths arrive raw.
		assertTrue(script.contains("core.quotePath=false"))
		assertTrue(script.contains("status.renames=false"))
		// No bashisms — the far side may be dash under `proot-distro login` or `sh -c`.
		assertFalse("[[ appears in a POSIX script", script.contains("[["))
	}

	@Test
	fun aPathWithAQuoteSurvivesTheWrapping() {
		val script = ChangesCommands.changesScript(termux, "/data/it's here")
		assertTrue("the quote is escaped, not swallowed: $script", script.contains("p='/data/it'\\''s here'"))
	}

	@Test
	fun theFallbackBranchLooksBackAWeekAndSkipsGitInternals() {
		val script = ChangesCommands.changesScript(termux, "/srv")
		val minutes = ChangesCommands.RECENT_WINDOW_DAYS * 24 * 60
		assertTrue(script.contains("-mmin -$minutes"))
		assertTrue(script.contains("! -path \"\$p/.git/*\""))
		// The cap travels in the script, so a huge tree cannot clip the transport's output ceiling.
		assertTrue(script.contains("head -n ${ChangesCommands.RECENT_LIMIT}"))
	}

	@Test
	fun theDistroWrappingIsTheUsualOne() {
		val script = ChangesCommands.changesScript(distro, "/srv")
		assertTrue(script.startsWith("proot-distro login 'ubuntu' -- sh -c '"))
	}

	@Test
	fun aRepoAnswerMergesCountsAndStatesByPath() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv/project",
				num("src/main.kt", "12", "3"),
				status("src/main.kt", " M"),
				num("README.md", "1", "0"),
				status("README.md", " M"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals("/srv/project", outcome.root)
		assertEquals(2, outcome.files.size)
		assertFalse(outcome.noCommits)
		// Sorted by churn: the file with 15 lines touched comes before the one with 1.
		assertEquals("src/main.kt", outcome.files[0].path)
		assertEquals(12L, outcome.files[0].added)
		assertEquals(3L, outcome.files[0].removed)
		assertEquals(ChangesCommands.State.MODIFIED, outcome.files[0].state)
		assertEquals(ChangesCommands.State.MODIFIED, outcome.files[1].state)
	}

	@Test
	fun untrackedRowsAreNewFilesWithNoCounts() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				status("brand/new.kt", "??"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals(1, outcome.files.size)
		assertEquals(ChangesCommands.State.UNTRACKED, outcome.files[0].state)
		assertEquals(null, outcome.files[0].added)
		// Tracked changes sort ahead of untracked ones: the counts and the highlights are the reason the page exists,
		// and an unignored build directory must not be able to bury them past the cap.
		val both =
			ChangesCommands.parse(
				listOf(
					"${ChangesCommands.TOP_PREFIX}\t/srv",
					num("old.kt", "1", "1"),
					status("old.kt", " M"),
					status("zz/new.kt", "??"),
				).joinToString("\n"),
			) as ChangesCommands.Outcome.Repo
		assertEquals("old.kt", both.files[0].path)
		assertEquals("zz/new.kt", both.files[1].path)
	}

	@Test
	fun aStagedAddOutranksTheModificationBesideIt() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				num("added.kt", "5", "0"),
				status("added.kt", "AM"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals(ChangesCommands.State.NEW, outcome.files[0].state)
	}

	@Test
	fun aDeletedFileKeepsItsCountsAndSaysSo() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				num("gone.kt", "0", "40"),
				status("gone.kt", " D"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		val file = outcome.files.single()
		assertEquals(ChangesCommands.State.DELETED, file.state)
		assertEquals(0L, file.added)
		assertEquals(40L, file.removed)
	}

	@Test
	fun aBinaryRowCarriesNoCountsAndSaysBinary() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				num("logo.png", "-", "-"),
				status("logo.png", " M"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		val file = outcome.files.single()
		assertTrue(file.binary)
		assertEquals(null, file.added)
		assertEquals(null, file.removed)
	}

	@Test
	fun aRepoWithoutCommitsSaysSoAndKeepsTheStateRows() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				ChangesCommands.NOHEAD,
				status("first.kt", "A "),
				status("scratch.txt", "??"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertTrue(outcome.noCommits)
		assertEquals(2, outcome.files.size)
		assertEquals(null, outcome.files.single { it.path == "first.kt" }.added)
	}

	@Test
	fun aFolderWithoutGitAnswersTheRecentFallback() {
		val stdout =
			listOf(
				ChangesCommands.NOGIT,
				recent("/srv/notes.md"),
				recent("/srv/todo.txt"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.NoRepo
		assertEquals(listOf("/srv/notes.md", "/srv/todo.txt"), outcome.recent)
	}

	@Test
	fun aMissingWorkspaceRootIsItsOwnAnswer() {
		val outcome = ChangesCommands.parse("${ChangesCommands.NOROOT}\n")
		assertEquals(ChangesCommands.Outcome.RootMissing, outcome)
	}

	@Test
	fun aRepoAnswerWithoutARootIsAFailureNotAGuess() {
		val outcome = ChangesCommands.parse("${num("x.kt", "1", "1")}\n${status("x.kt", " M")}")
		assertTrue(outcome is ChangesCommands.Outcome.Failed)
	}

	@Test
	fun malformedRowsAreDroppedNotFatal() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				"${ChangesCommands.NUM_PREFIX}\tgarbage",
				"${ChangesCommands.STATUS_PREFIX}\t??",
				"some stray line the far side printed",
				num("kept.kt", "2", "0"),
				status("kept.kt", " M"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals(1, outcome.files.size)
		assertEquals("kept.kt", outcome.files[0].path)
	}

	@Test
	fun aTabInsideAPathBelongsToThePath() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				// numstat's path is the last field; a tab in a file name must not truncate it.
				"${ChangesCommands.NUM_PREFIX}\t1\t0\tweird\tname.kt",
				status("weird\tname.kt", " M"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals(1, outcome.files.size)
		assertEquals("weird\tname.kt", outcome.files[0].path)
		assertEquals(1L, outcome.files[0].added)
	}

	@Test
	fun aQuotedStatusPathMergesWithTheBareNumstatPath() {
		// git quotes a path with a space in porcelain status but leaves it bare in numstat — the two views must
		// still find one file, or every spaced path grows a phantom duplicate row.
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				num("changes-demo/my file.txt", "2", "1"),
				status("\"changes-demo/my file.txt\"", " M"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals(1, outcome.files.size)
		val file = outcome.files.single()
		assertEquals("changes-demo/my file.txt", file.path)
		assertEquals(2L, file.added)
		assertEquals(ChangesCommands.State.MODIFIED, file.state)
	}

	@Test
	fun escapedQuotesAndControlCharactersComeBackUnquoted() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				// Both views quote a name holding a quote, escaping it as \".
				"${ChangesCommands.NUM_PREFIX}\t1\t0\t\"q\\\"uote.txt\"",
				status("\"q\\\"uote.txt\"", " M"),
				// A control character arrives as octal.
				status("\"\\001ctl.kt\"", " M"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		val paths = outcome.files.map { it.path }
		assertTrue("paths were $paths", "q\"uote.txt" in paths)
		assertTrue("paths were $paths", "\u0001ctl.kt" in paths)
		val quoted = outcome.files.single { it.path == "q\"uote.txt" }
		assertEquals(1L, quoted.added)
		assertEquals(ChangesCommands.State.MODIFIED, quoted.state)
	}

	@Test
	fun aQuotedUntrackedPathWithSpacesIsUnquoted() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				status("\"some dir/new file.kt\"", "??"),
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		val file = outcome.files.single()
		assertEquals("some dir/new file.kt", file.path)
		assertEquals(ChangesCommands.State.UNTRACKED, file.state)
	}

	@Test
	fun aChangesetLargerThanTheCapSaysItWasCut() {
		val rows = mutableListOf("${ChangesCommands.TOP_PREFIX}\t/srv")
		for (index in 0 until ChangesCommands.MAX_LISTED + 5) {
			val path = "f%03d.kt".format(index)
			rows += num(path, "1", "0")
			rows += status(path, " M")
		}
		val outcome = ChangesCommands.parse(rows.joinToString("\n")) as ChangesCommands.Outcome.Repo
		assertTrue(outcome.truncated)
		assertEquals(ChangesCommands.MAX_LISTED, outcome.files.size)
		assertEquals(ChangesCommands.MAX_LISTED + 5, outcome.total)
	}

	@Test
	fun hunkHeadersBecomeNewSideLineRanges() {
		val diff =
			listOf(
				"diff --git a/src/main.kt b/src/main.kt",
				"index 1234567..89abcde 100644",
				"--- a/src/main.kt",
				"+++ b/src/main.kt",
				"@@ -10,4 +10,6 @@ class Main {",
				"+fun added() = 1",
				"+fun added2() = 2",
				"@@ -30 +32 @@ val x = 1",
				"-val x = 1",
				"+val x = 2",
			).joinToString("\n")
		assertEquals(listOf(10..15, 32..32), ChangesCommands.parseHunks(diff))
	}

	@Test
	fun pureDeletionsAndBinaryAnswersHaveNothingToHighlight() {
		// `,0` is a hunk that only removes: the new file has no line there to tint.
		val deletion = "@@ -5,3 +5,0 @@\n-some line\n"
		assertTrue(ChangesCommands.parseHunks(deletion).isEmpty())
		// A binary diff carries no hunk headers at all, and neither does a diff against a file git cannot see.
		assertTrue(ChangesCommands.parseHunks("Binary files a/logo.png and b/logo.png differ\n").isEmpty())
		assertTrue(ChangesCommands.parseHunks("").isEmpty())
	}

	@Test
	fun aBodyLineStartingWithAtSignsIsNotAHunkHeader() {
		// Only a line that *starts* with `@@` is a header; `+@@ x` is an added line of code that happens to look
		// like one, and the anchor is what keeps it out of the ranges.
		val diff = "@@ -1 +1 @@\n+@@ whatever\n-normal\n+new\n@@ -10,2 +11,2 @@\n+two\n"
		assertEquals(listOf(1..1, 11..12), ChangesCommands.parseHunks(diff))
	}

	@Test
	fun lineStartsPointAtTheFirstCharacterOfEachLine() {
		val starts = ChangesCommands.lineStarts("ab\ncde\nf")
		assertTrue(starts.contentEquals(intArrayOf(0, 3, 7)))
		// A trailing newline opens one more (empty) line, so a range may point at it.
		assertTrue(ChangesCommands.lineStarts("ab\n").contentEquals(intArrayOf(0, 3)))
		assertTrue(ChangesCommands.lineStarts("").contentEquals(intArrayOf(0)))
	}

	@Test
	fun highlightOffsetsCoverWholeLinesIncludingTheirNewline() {
		val text = "one\ntwo\nthree\n"
		// Line 2 is characters 4..7: the newline at 7 belongs to the line, so the tint is full width.
		assertEquals(listOf(4 to 8), ChangesCommands.highlightOffsets(text, listOf(2..2)))
		// A multi-line range spans from the first line's start to the last line's end.
		assertEquals(listOf(0 to 8), ChangesCommands.highlightOffsets(text, listOf(1..2)))
		// The last line has no newline after it; the pair stops at the text's end.
		assertEquals(listOf(8 to 14), ChangesCommands.highlightOffsets(text, listOf(3..3)))
	}

	@Test
	fun highlightOffsetsClampWhatNoLongerExists() {
		val text = "one\ntwo\n"
		// A range past the end of the file — the diff was computed before the file shrank — clamps instead of
		// throwing, and a range wholly past it contributes nothing.
		assertEquals(listOf(4 to 8), ChangesCommands.highlightOffsets(text, listOf(2..99)))
		assertTrue(ChangesCommands.highlightOffsets(text, listOf(50..60)).isEmpty())
		// The whole-file sentinel a new file opens with: every line, clamped to what the viewer read.
		assertEquals(listOf(0 to 8), ChangesCommands.highlightOffsets(text, listOf(1..Int.MAX_VALUE)))
		// Empty text has one empty line and nothing to tint.
		assertTrue(ChangesCommands.highlightOffsets("", listOf(1..Int.MAX_VALUE)).isEmpty())
	}

	@Test
	fun theHunkScriptQuotesTheRepoAndThePath() {
		val script = ChangesCommands.hunkScript(termux, "/srv/project", "src/it's.kt")
		assertTrue(script.contains("cd '/srv/project'"))
		assertTrue("the path is escaped, not swallowed: $script", script.contains("-- 'src/it'\\''s.kt'"))
		assertTrue(script.contains("diff -U0 HEAD"))
	}
}