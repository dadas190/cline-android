package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The scripts the native screens send to a workspace target, pinned the way a reviewer would read them.
 *
 * [TargetCommands] is the whole composition contract between the app and the far side — what runs, under which shell,
 * with which quoting — and none of it is observable from the phone's own tooling: the script travels as one argv
 * element through `proot-distro login … sh -c` or into an ssh session. So the only way to keep the composition honest
 * is to render it here and compare. The cases that matter are the ones where a value the user typed (a path, a folder
 * name, a distro name) meets the shell: an unescaped quote is an injection or a syntax error, and a name that fails the
 * `isDistroName` grammar must never be composed into a command line at all. The scripts also mirror
 * `android/host/src/exec/target-transport.ts`; the constants pinned here (`CLINE_NOT_A_DIRECTORY`, `CLINE_DIR `, exit 17,
 * exit 68) are the seams the host and the picker both read.
 */
class TargetCommandsTest {

	private val termux = WorkspaceTarget.Termux
	private val distro = WorkspaceTarget.Distro("ubuntu")
	private val remote = WorkspaceTarget.Connection(
		SshConnection(id = "c1", name = "dev-box", host = "dev.example", user = "dev", port = 2201),
	)

	@Test
	fun theThreeTargetsWrapTheSameScriptInTheirOwnShell() {
		// Termux's own shell is the runtime: the script goes verbatim.
		assertEquals("pwd", TargetCommands.wrap(termux, "pwd"))
		// A distro is one `proot-distro login` plus a POSIX sh, because `proot-distro login` hands the rest to sh itself.
		assertEquals("proot-distro login 'ubuntu' -- sh -c 'pwd'", TargetCommands.wrap(distro, "pwd"))
		// SSH runs in-process, so what is composed is the remote shell invocation and nothing else — no `ssh` argv to build.
		assertEquals("sh -c 'pwd'", TargetCommands.wrap(remote, "pwd"))
	}

	@Test
	fun aScriptWithQuotesSurvivesTheWrappingIntact() {
		// A path with a quote in it is legal. Inside the wrapped script it must stay one argument: shq's escaping is the
		// only thing between a workspace folder named `it's` and a shell syntax error on the far side. The round trip is
		// the contract — unquoting what wrap produced must give back exactly the script that went in.
		val script = "cd '/data/it'\\''s' && pwd"
		val wrapped = TargetCommands.wrap(distro, script)
		val prefix = "proot-distro login 'ubuntu' -- sh -c "
		assertTrue("the distro is quoted as a word: $wrapped", wrapped.startsWith(prefix))
		assertEquals(script, unquote(wrapped.removePrefix(prefix)))
	}

	/** Undo [TermuxRunCommandClient.shq]: the outer quotes come off and every `'\''` becomes one `'`. */
	private fun unquote(value: String): String {
		assertTrue("a wrapped script is always single-quoted: $value", value.startsWith("'") && value.endsWith("'"))
		return value.substring(1, value.length - 1).replace("'\\''", "'")
	}

	@Test
	fun theDistroNameGrammarRejectsWhatTheFarSideWouldMisread() {
		// `isDistroName` guards what becomes part of a command line on the far side: proot-distro interpolates the name
		// into its own commands, so a space, a quote or a semicolon must never reach it. This mirrors the `DISTRO_NAME`
		// regex in `host/src/exec/target-transport.ts` — the two copies of one grammar.
		val accepted = listOf("ubuntu", "debian-12", "almalinux_9", "fedora.40", "a", "A1._-x")
		val rejected = listOf("", "-flag", " has space", "semi;colon", "dollar\$var", "quote'name", "back\\slash", "tab\there", "newline\n", "ünïcode", "x".repeat(65))
		for (name in accepted) {
			assertTrue("$name should be accepted", TargetCommands.isDistroName(name))
		}
		for (name in rejected) {
			assertFalse("\"$name\" should be rejected", TargetCommands.isDistroName(name))
		}
	}

	@Test
	fun ensureFolderCreatesThenProvesItCanEnterTheWorkspace() {
		assertEquals(
			"mkdir -p '/data/data/ai.cline.host/files/home' && cd '/data/data/ai.cline.host/files/home' && pwd",
			TargetCommands.ensureFolder(termux, "/data/data/ai.cline.host/files/home"),
		)
		// A root with a quote in it is escaped, not swallowed: the `mkdir` and the `cd` must see the same path.
		val composed = TargetCommands.ensureFolder(termux, "/data/it's")
		assertTrue("the quote is escaped: $composed", composed.startsWith("mkdir -p '/data/it'\\''s' && cd '/data/it'\\''s' && pwd"))
	}

	@Test
	fun listDirectoriesWalksUpAndReportsWhatItListed() {
		val script = TargetCommands.listDirectories(termux, "/home/cline/deep", false)
		// The three markers the host and the picker parse out of the answer.
		assertTrue(script.contains(TargetCommands.NOT_A_DIRECTORY))
		assertTrue(script.contains(TargetCommands.RESOLVED_PREFIX))
		// The upward walk: the listing never fails just because the suggested folder is not there yet.
		assertTrue(script.contains("while [ ! -d"))
		// Without hidden entries the glob is the plain one; `.` and `..` are dropped by the case below regardless.
		assertFalse(script.contains("\"\$p\"/.*"))
		// One round trip: over SSH each attempt would be its own connection, so the walk and the listing are one script.
		assertEquals("p='/home/cline/deep'", script.lineSequence().first())
	}

	@Test
	fun createDirectoryRefusesAnExistingNameInsteadOfSucceedingQuietly() {
		val script = TargetCommands.createDirectory(termux, "/home", "new")
		assertTrue("the refusal marker is there: $script", script.contains("already there"))
		assertTrue("and its own exit code: $script", script.contains("exit 17"))
		// The join is what keeps `/home//new` from ever being the path: the browser shows one slash.
		assertTrue(script.contains("'/home/new'"))
	}

	@Test
	fun pathJoiningDropsTheDoublesWithoutEatingTheRoot() {
		assertEquals("/a/b", TargetCommands.joinPath("/a", "b"))
		assertEquals("/a/b", TargetCommands.joinPath("/a/", "/b/"))
		assertEquals("/b", TargetCommands.joinPath("/", "b"))
		assertEquals("/b", TargetCommands.joinPath("", "b"))
		assertEquals("/a/b", TargetCommands.joinPath("/a", "  b  "))
	}

	@Test
	fun parentPathStopsAtTheRoot() {
		assertEquals("/", TargetCommands.parentPath("/"))
		assertEquals("/", TargetCommands.parentPath("/a"))
		assertEquals("/a", TargetCommands.parentPath("/a/b"))
		assertEquals("/a", TargetCommands.parentPath("/a/b/"))
		assertEquals("/", TargetCommands.parentPath("//"))
	}

	@Test
	fun labelAndKindSpeakTheSameVocabularyAsTheProfile() {
		assertEquals("Termux", TargetCommands.label(termux))
		assertEquals("ubuntu", TargetCommands.label(distro))
		assertEquals("dev@dev.example:2201", TargetCommands.label(remote))
		assertEquals(WorkspaceKind.TERMUX, TargetCommands.kind(termux))
		assertEquals(WorkspaceKind.PROOT, TargetCommands.kind(distro))
		assertEquals(WorkspaceKind.SSH, TargetCommands.kind(remote))
	}

	@Test
	fun theHostSideQuotingIsExactlyTheShellEscape() {
		// `shq` is the single quoting primitive every composed script goes through, so a bug in it is a bug in all of
		// them at once — pinned directly, not only through rendered scripts.
		assertEquals("'plain'", TermuxRunCommandClient.shq("plain"))
		assertEquals("'it'\\''s'", TermuxRunCommandClient.shq("it's"))
		assertEquals("''", TermuxRunCommandClient.shq(""))
		// The composition of the two: quote the escape and it is still one argument.
		assertEquals("'a'\\'''\\''b'", TermuxRunCommandClient.shq("a''b"))
	}
}