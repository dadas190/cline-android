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
	fun theNoGitBranchSaysSoAndNothingElse() {
		val script = ChangesCommands.changesScript(termux, "/srv")
		// Git-only: the fallback walk is gone — a non-repository gets the marker and an early exit, and the script
		// no longer mentions find at all.
		assertTrue(script.contains("printf '%s\\n' ${ChangesCommands.NOGIT}"))
		assertFalse("the find fallback is gone", script.contains("find "))
		assertFalse(script.contains("-mmin"))
		// The history half: the checked-out branch, every ref, and a capped log — with tformat, so the far side's
		// read loop cannot drop the newest commit of the answer.
		assertTrue(script.contains("git rev-parse --abbrev-ref HEAD"))
		assertTrue(script.contains("git branch -a --format="))
		assertTrue(script.contains("git log -n ${ChangesCommands.MAX_COMMITS}"))
		assertTrue(script.contains("--pretty=tformat:"))
	}

	@Test
	fun aBranchRefNarrowsTheLogAndStaysQuoted() {
		val plain = ChangesCommands.changesScript(termux, "/srv")
		assertFalse(plain.contains("origin/main"))
		val filtered = ChangesCommands.changesScript(termux, "/srv", "origin/main")
		assertTrue(filtered.contains("git log -n ${ChangesCommands.MAX_COMMITS} 'origin/main'"))
		val nasty = ChangesCommands.changesScript(termux, "/srv", "it's")
		assertTrue("the ref is escaped, not swallowed: $nasty", nasty.contains("'it'\\''s'"))
	}

	@Test
	fun theHistoryLinesEscapeTabsTheWayEachGitDialectReadsThem() {
		val script = ChangesCommands.changesScript(termux, "/srv")
		// `--pretty=tformat` reads `%x<hex>`, not `%09` — a literal `%09` arrives in the answer as text, every
		// CLINE_LOG row then fails the parser's four-field tab split, and a repository full of commits renders
		// "No commits yet." (the bug this pins). for-each-ref — what `git branch --format` speaks — is the mirror
		// image: it reads `%09` but not `%x09`, so the branch line carries a literal tab instead, which no dialect
		// can misread. The `\t` below is a real tab at runtime, exactly as the composed script carries it.
		assertTrue(script.contains("--pretty=tformat:'%H%x09%h%x09%at%x09%s%x09%an'"))
		assertFalse("tformat must not use %09", script.contains("tformat:'%H%09"))
		assertTrue(script.contains("--format='%(refname)\t%(objectname:short)'"))
		// The commit detail's meta line rides the same pretty dialect and the same fix.
		val commit = ChangesCommands.commitScript(termux, "/srv", "abc1234")
		assertTrue(commit.contains("--pretty=tformat:'%H%x09%h%x09%at%x09%s%x09%an%x09%ae'"))
		assertFalse("tformat must not use %09", commit.contains("tformat:'%H%09"))
	}

	@Test
	fun branchRowsBecomeNamesAndForeignRefsAreDropped() {
		// The script sends full refnames — unambiguous where `--format='%(refname:short)'` was not, having once
		// surfaced the remote's HEAD pointer as a row called "origin" — and the parser turns them into the names
		// the page shows, dropping everything outside the two branch families and rows with no tip.
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/heads/main\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/heads/feature/x\tdef5678",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/remotes/origin/main\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/remotes/origin/feature/deep\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/remotes/origin/HEAD\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/remotes/upstream\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/tags/v1\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/heads/broken\t",
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals(
			listOf("main", "feature/x", "origin/main", "origin/feature/deep"),
			outcome.branches.map { it.name },
		)
		assertEquals(listOf("abc1234", "def5678", "abc1234", "abc1234"), outcome.branches.map { it.shortSha })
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
	fun aFolderWithoutGitIsTheWholeNoRepoAnswer() {
		// Git-only: the warning is the whole answer — no recent-files list rides along any more.
		assertEquals(ChangesCommands.Outcome.NoRepo, ChangesCommands.parse("${ChangesCommands.NOGIT}\n"))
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

	@Test
	fun theHistoryHalfOfARepoAnswerCarriesBranchLogAndCommits() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv/project",
				"${ChangesCommands.BRANCH_PREFIX}\tmain\tabc1234",
				// Full refnames, the shape the script now sends; the parser turns them into names. The remote's
				// HEAD pointer rides along in a real answer and must not become a row of its own — the full pin
				// for the dropping is [branchRowsBecomeNamesAndForeignRefsAreDropped].
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/heads/main\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/remotes/origin/main\tabc1234",
				"${ChangesCommands.BRANCHES_PREFIX}\trefs/remotes/origin/HEAD\tabc1234",
				"${ChangesCommands.LOG_PREFIX}\t${"d".repeat(40)}\td123456\t1765890000\tfix: the widget\tDana",
				"${ChangesCommands.LOG_PREFIX}\t${"e".repeat(40)}\te123456\t1765893600\tfeat: the gadget\tDana",
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals("main", outcome.branch)
		assertEquals("abc1234", outcome.headShortSha)
		assertEquals(listOf("main", "origin/main"), outcome.branches.map { it.name })
		assertEquals(2, outcome.commits.size)
		assertEquals("fix: the widget", outcome.commits[0].subject)
		assertEquals("Dana", outcome.commits[0].author)
		assertEquals(1765890000L, outcome.commits[0].atSeconds)
		// The working-tree half still reads the same when a history answer carries no count rows.
		assertTrue(outcome.files.isEmpty())
		assertFalse(outcome.noCommits)
	}

	@Test
	fun aMisconfiguredAuthorWithTabsComesBackWhole() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				// A subject can never hold a tab, so everything after it belongs to the author — tabs included.
				"${ChangesCommands.LOG_PREFIX}\t${"f".repeat(40)}\tf123456\t1765890000\tweird\tDana\tTabbed",
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		val commit = outcome.commits.single()
		assertEquals("weird", commit.subject)
		assertEquals("Dana\tTabbed", commit.author)
	}

	@Test
	fun malformedLogRowsAreDropped() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				"${ChangesCommands.LOG_PREFIX}\tshort-only",
				"${ChangesCommands.LOG_PREFIX}\t${"a".repeat(40)}\ta\tnotanumber\tsubject",
				"${ChangesCommands.LOG_PREFIX}\t${"b".repeat(40)}\tb\t1765890000\tgood subject",
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals(1, outcome.commits.size)
		assertEquals("good subject", outcome.commits.single().subject)
	}

	@Test
	fun aRepoWithNoCommitsStillCarriesTheHistoryShape() {
		val stdout =
			listOf(
				"${ChangesCommands.TOP_PREFIX}\t/srv",
				"${ChangesCommands.BRANCH_PREFIX}\t-\t-",
				ChangesCommands.NOHEAD,
			).joinToString("\n")
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertTrue(outcome.noCommits)
		assertEquals(null, outcome.branch)
		assertEquals(null, outcome.headShortSha)
		assertTrue(outcome.branches.isEmpty())
		assertTrue(outcome.commits.isEmpty())
	}

	@Test
	fun aDetachedHeadNamesItselfHead() {
		val stdout =
			"${ChangesCommands.TOP_PREFIX}\t/srv\n${ChangesCommands.BRANCH_PREFIX}\tHEAD\tabc1234\n"
		val outcome = ChangesCommands.parse(stdout) as ChangesCommands.Outcome.Repo
		assertEquals("HEAD", outcome.branch)
		assertEquals("abc1234", outcome.headShortSha)
	}

	@Test
	fun theCommitScriptValidatesTheShaAndCapsThePatch() {
		val script = ChangesCommands.commitScript(termux, "/srv/project", "abc1234")
		assertTrue(script.contains("cd '/srv/project'"))
		assertTrue(script.contains("git rev-parse --verify -q 'abc1234^{commit}'"))
		assertTrue(script.contains(ChangesCommands.BADSHA))
		assertTrue(script.contains("show --numstat --format= 'abc1234'"))
		assertTrue(script.contains("show --patch --no-color --format= 'abc1234'"))
		assertTrue(script.contains("head -c ${ChangesCommands.MAX_PATCH_BYTES}"))
		assertTrue(script.contains(ChangesCommands.PATCH_PREFIX))
		// Path quoting off so the patch's paths merge with the file list's without an unquoting step, and no
		// bashisms — the far side may be dash under `proot-distro login`.
		assertTrue(script.contains("core.quotePath=false"))
		assertFalse("[[ appears in a POSIX script", script.contains("[["))
	}

	@Test
	fun aCommitAnswerCarriesMetaFilesAndTheWholePatch() {
		val sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
		val stdout =
			listOf(
				"${ChangesCommands.META_PREFIX}\t$sha\ta1b2c3d\t1765890000\tfix: the widget\tDana\tdana@example.com",
				"${ChangesCommands.NUM_PREFIX}\t12\t3\tsrc/main.kt",
				"${ChangesCommands.NUM_PREFIX}\t-\t-\tlogo.png",
				ChangesCommands.PATCH_PREFIX,
				"diff --git a/src/main.kt b/src/main.kt",
				"index 111..222 100644",
				"--- a/src/main.kt",
				"+++ b/src/main.kt",
				"@@ -10,4 +10,6 @@ class Main {",
				"+fun added() = 1",
				"-fun old() = 0",
				" context line",
			).joinToString("\n")
		val detail = (ChangesCommands.parseCommitDetail(stdout) as ChangesCommands.DetailOutcome.Found).detail
		assertEquals(sha, detail.sha)
		assertEquals("a1b2c3d", detail.shortSha)
		assertEquals("fix: the widget", detail.subject)
		assertEquals("Dana", detail.author)
		assertEquals("dana@example.com", detail.email)
		assertEquals(1765890000L, detail.atSeconds)
		assertEquals(2, detail.files.size)
		assertEquals("src/main.kt", detail.files[0].path)
		assertEquals(12L, detail.files[0].added)
		assertEquals(3L, detail.files[0].removed)
		assertTrue(detail.files[1].binary)
		assertEquals(
			listOf(
				"diff --git a/src/main.kt b/src/main.kt",
				"index 111..222 100644",
				"--- a/src/main.kt",
				"+++ b/src/main.kt",
				"@@ -10,4 +10,6 @@ class Main {",
				"+fun added() = 1",
				"-fun old() = 0",
				" context line",
			),
			detail.patch.lines(),
		)
		assertFalse(detail.patchTruncated)
	}

	@Test
	fun aPatchLineThatLooksLikeProtocolStaysPatchText() {
		// Everything past the marker is diff text: a line an added file happens to contain cannot escape the patch.
		val stdout =
			listOf(
				"${ChangesCommands.META_PREFIX}\t${"a".repeat(40)}\ta1\t1765890000\tmsg\tA\ta@b.c",
				ChangesCommands.PATCH_PREFIX,
				"diff --git a/x b/x",
				"+${ChangesCommands.TOP_PREFIX}\t/srv",
				"+${ChangesCommands.NUM_PREFIX}\t1\t0\ty",
				"--- a/x",
				"+++ b/x",
			).joinToString("\n")
		val detail = (ChangesCommands.parseCommitDetail(stdout) as ChangesCommands.DetailOutcome.Found).detail
		assertTrue(detail.patch.contains("${ChangesCommands.TOP_PREFIX}\t/srv"))
		assertTrue(detail.patch.contains("+${ChangesCommands.NUM_PREFIX}\t1\t0\ty"))
		assertEquals("x", ChangesCommands.splitPatch(detail.patch).single().path)
	}

	@Test
	fun aCommitAnswerWithoutMetaIsAFailureAndAnOldShaIsItsOwnAnswer() {
		val outcome = ChangesCommands.parseCommitDetail("${ChangesCommands.NUM_PREFIX}\t1\t0\tx\n")
		assertTrue(outcome is ChangesCommands.DetailOutcome.Failed)
		assertEquals(
			ChangesCommands.DetailOutcome.BadSha,
			ChangesCommands.parseCommitDetail("${ChangesCommands.BADSHA}\n"),
		)
	}

	@Test
	fun aPatchAtTheCapSaysItWasCut() {
		val stdout =
			listOf(
				"${ChangesCommands.META_PREFIX}\t${"a".repeat(40)}\ta1\t1765890000\tmsg\tA\ta@b.c",
				ChangesCommands.PATCH_PREFIX,
				"x".repeat(ChangesCommands.MAX_PATCH_BYTES),
			).joinToString("\n")
		val detail = (ChangesCommands.parseCommitDetail(stdout) as ChangesCommands.DetailOutcome.Found).detail
		assertTrue(detail.patchTruncated)
	}

	@Test
	fun aMergeCommitCarriesNoPatchAndSaysNothingBad() {
		val stdout =
			listOf(
				"${ChangesCommands.META_PREFIX}\t${"a".repeat(40)}\ta1\t1765890000\tmerge\tA\ta@b.c",
				ChangesCommands.PATCH_PREFIX,
			).joinToString("\n")
		val detail = (ChangesCommands.parseCommitDetail(stdout) as ChangesCommands.DetailOutcome.Found).detail
		assertEquals("", detail.patch)
		assertTrue(ChangesCommands.splitPatch(detail.patch).isEmpty())
		assertFalse(detail.patchTruncated)
		assertEquals(0, detail.files.size)
	}

	@Test
	fun aPatchSplitsIntoPerFileSectionsNamedByTheirPlusLine() {
		val patch =
			listOf(
				"diff --git a/src/a.kt b/src/a.kt",
				"index 111..222 100644",
				"--- a/src/a.kt",
				"+++ b/src/a.kt",
				"@@ -1 +1 @@",
				"-old",
				"+new",
				"diff --git a/logo.png b/logo.png",
				"Binary files a/logo.png and b/logo.png differ",
				"diff --git a/gone.kt b/gone.kt",
				"--- a/gone.kt",
				"+++ /dev/null",
			).joinToString("\n")
		val sections = ChangesCommands.splitPatch(patch)
		assertEquals(3, sections.size)
		assertEquals("src/a.kt", sections[0].path)
		assertTrue(sections[0].text.startsWith("diff --git a/src/a.kt"))
		assertTrue(sections[0].text.contains("+new"))
		// A binary's path comes from the differ line; a deletion's from the header, since +++ says /dev/null.
		assertEquals("logo.png", sections[1].path)
		assertEquals("gone.kt", sections[2].path)
	}

	@Test
	fun aPathContainingTheSeparatorSurvivesTheSplit() {
		val patch =
			listOf(
				"diff --git a/b/x b/a b/y",
				"--- a/b/x",
				"+++ b/a b/y",
				"@@ -1 +1 @@",
			).joinToString("\n")
		// The diff --git header guesses wrong for a name that contains " b/"; the +++ line is the authority.
		assertEquals("a b/y", ChangesCommands.splitPatch(patch).single().path)
	}

	@Test
	fun textBeforeTheFirstDiffLineHasNoHome() {
		val patch = "some clipped junk\n" + "diff --git a/x b/x\n+++ b/x\n"
		val sections = ChangesCommands.splitPatch(patch)
		assertEquals(1, sections.size)
		assertEquals("x", sections[0].path)
		assertFalse(sections[0].text.contains("junk"))
	}
}