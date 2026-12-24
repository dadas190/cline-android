package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The file manager's half of the wire protocol, pinned the way [TargetCommandsTest] pins the picker's.
 *
 * Everything here travels as text through a shell on a far side this app cannot see — Termux, a proot distro, or an
 * SSH session — so the scripts are rendered and compared, and the answers are parsed back from fixture strings.
 * The cases that matter are the ones where a size or a byte of content meets the protocol: a chunk that splits a
 * base64 group, a script over the argv ceiling, a listing row the parser cannot read. The size ceilings are pinned
 * against the transports' own limits (Termux's Binder clip, [NativeSsh.MAX_OUTPUT_CHARS], `MAX_ARG_STRLEN`) because
 * those are the numbers that make a naive "just cat the file" implementation fail on a real phone.
 */
class FileCommandsTest {

	private val termux = WorkspaceTarget.Termux
	private val distro = WorkspaceTarget.Distro("ubuntu")

	@Test
	fun listingWalksTheGlobAndSkipsWhatTheGlobCouldNotMatch() {
		val script = FileCommands.listScript(termux, "/home/cline/project", false)
		// The marker the picker already reads, so a deleted workspace root is one vocabulary across both screens.
		assertTrue(script.contains(FileCommands.NOT_A_DIRECTORY))
		// The protocol rows and the existence guard that turns an empty directory's literal glob into a skip.
		assertTrue(script.contains(FileCommands.ENTRY_PREFIX))
		assertTrue(script.contains("[ ! -e \"\$f\" ] && [ ! -L \"\$f\" ]"))
		// No hidden entries: the dot glob is absent, and `.`/`..` are still dropped by the case when it is.
		assertFalse(script.contains("\"\$p\"/.*"))
		// Sizes come from wc per file — the portable cost of a size on a target with no agreed stat format.
		assertTrue(script.contains("wc -c"))
		// The path is quoted exactly once, like every composed script.
		assertEquals("p='/home/cline/project'", script.lineSequence().first())
	}

	@Test
	fun listingWithHiddenEntriesAddsTheDotGlob() {
		val script = FileCommands.listScript(distro, "/srv", true)
		assertTrue(script.contains("\"\$p\"/.*"))
		// Wrapped the way every distro script is: one `proot-distro login` handing the script to sh.
		assertTrue(script.startsWith("proot-distro login 'ubuntu' -- sh -c '"))
	}

	@Test
	fun listingAPathWithAQuoteInItSurvivesTheWrapping() {
		val script = FileCommands.listScript(termux, "/data/it's here", false)
		assertTrue("the quote is escaped, not swallowed: $script", script.contains("p='/data/it'\\''s here'"))
	}

	@Test
	fun directoriesOnlyListingDropsTheFileBranchesEntirely() {
		val script = FileCommands.listScript(termux, "/home/cline", false, directoriesOnly = true)
		// The directory row and the not-a-directory marker are still there...
		assertTrue(script.contains("${FileCommands.ENTRY_PREFIX}\\tD\\t"))
		assertTrue(script.contains(FileCommands.NOT_A_DIRECTORY))
		// ...but the file branches are gone: no `wc -c` fork per entry, no F or L rows. The folder picker walks from
		// folder to folder, and a size nobody shows is a cost paid per entry per listing.
		assertFalse(script.contains("wc -c"))
		assertFalse(script.contains("${FileCommands.ENTRY_PREFIX}\\tF"))
		assertFalse(script.contains("${FileCommands.ENTRY_PREFIX}\\tL"))
		// Symlinked directories still list — `[ -d ]` follows the link, the rule the picker's own listing followed.
		assertTrue(script.contains("[ -d \"\$f\" ]"))
		// And the shell still gets a closed loop: the `if` the directory row opens is closed by the shared `fi`.
		assertTrue(script.trim().endsWith("done"))
	}

	@Test
	fun parseListingReadsRowsAndDropsWhatItCannot() {
		val stdout =
			listOf(
				"${FileCommands.ENTRY_PREFIX}\tD\tsrc\t",
				"${FileCommands.ENTRY_PREFIX}\tF\tREADME.md\t2048",
				"${FileCommands.ENTRY_PREFIX}\tL\tloop\t",
				"some stray line the far side printed",
				"${FileCommands.ENTRY_PREFIX}\t?\tbroken\t",
				"${FileCommands.ENTRY_PREFIX}\tF",
			).joinToString("\n")
		val listing = FileCommands.parseListing(stdout)
		val entries = (listing as FileCommands.Listing.Entries).entries
		assertEquals(3, entries.size)
		assertEquals(FileCommands.FileEntry("src", 'D', 0), entries[0])
		assertEquals(FileCommands.FileEntry("README.md", 'F', 2048), entries[1])
		assertEquals(FileCommands.FileEntry("loop", 'L', 0), entries[2])
	}

	@Test
	fun parseListingReportsTheMarkerForAMissingDirectory() {
		assertEquals(FileCommands.Listing.NotADirectory, FileCommands.parseListing("${FileCommands.NOT_A_DIRECTORY}\n"))
	}

	@Test
	fun readSlicesWithTailHeadAndAnnouncesTheTotalFirst() {
		val script = FileCommands.readScript(termux, "/home/cline/app.log", 240_000L, 245_760L, 512L * 1024L)
		// 1-based tail: offset 240000 means "from byte 240001", and the slice length is head's argument.
		assertTrue(script.contains("tail -c +240001"))
		assertTrue(script.contains("head -c 245760"))
		// One unwrapped line per chunk, so the parser never has to re-join wrapped base64.
		assertTrue(script.contains("base64 | tr -d '\\n'"))
		// The caller's cap is checked far side before a single byte is sent.
		assertTrue(script.contains("-gt 524288"))
		assertTrue(script.contains(FileCommands.TOO_BIG_PREFIX))
		assertTrue(script.contains(FileCommands.FILE_PREFIX))
		assertTrue(script.contains("f='/home/cline/app.log'"))
	}

	@Test
	fun parseReadHeaderTakesTheTotalFromTheHeaderAndTheChunkFromTheNextLine() {
		val header = FileCommands.parseReadHeader("${FileCommands.FILE_PREFIX}\t4096\naGVsbG8=\n")
		assertEquals(FileCommands.ReadHeader.Ok(4096L, "aGVsbG8="), header)
		// An empty file (or a slice past the end) answers an empty chunk line, not a missing one.
		val empty = FileCommands.parseReadHeader("${FileCommands.FILE_PREFIX}\t0\n\n")
		assertEquals(FileCommands.ReadHeader.Ok(0L, ""), empty)
		val tooBig = FileCommands.parseReadHeader("${FileCommands.TOO_BIG_PREFIX}\t9000000\n")
		assertEquals(FileCommands.ReadHeader.TooBig(9_000_000L), tooBig)
		assertEquals(
			FileCommands.ReadHeader.NotAFile,
			FileCommands.parseReadHeader("${FileCommands.ERR_PREFIX}\tnot-a-file\n"),
		)
	}

	@Test
	fun writeChunksRoundTripEveryByteThroughTheComposedScripts() {
		// 200 KB: three write commands (72 + 72 + 56 KB) plus the verify. The payloads are lifted back out of the
		// composed scripts and decoded, which is the only way to prove a slice boundary did not split a base64 group.
		val original = ByteArray(200 * 1024) { (it % 251).toByte() }
		val scripts = FileCommands.writeScripts(termux, "/home/cline/out.bin", original)
		assertEquals(4, scripts.size)
		assertEquals(3, FileCommands.chunkCount(original.size))
		val payloads =
			scripts.dropLast(1).map { script ->
				val marker = "printf '%s' '"
				val start = script.indexOf(marker) + marker.length
				script.substring(start, script.indexOf("' | base64 -d"))
			}
		// First command truncates, the rest append — a save must replace, never mix with, the old content.
		assertTrue(scripts[0].contains("base64 -d > '/home/cline/out.bin'"))
		assertTrue(scripts[1].contains("base64 -d >> '/home/cline/out.bin'"))
		assertTrue(scripts[2].contains("base64 -d >> '/home/cline/out.bin'"))
		val decoded = java.util.Base64.getDecoder().decode(payloads.joinToString(""))
		assertTrue(decoded.contentEquals(original))
	}

	@Test
	fun everyWriteScriptStaysUnderTheArgvCeiling() {
		// MAX_ARG_STRLEN is 32 pages; a 4 KB page is the smallest any supported device may have, so 128 KB is the
		// bound that has to hold — for the distro wrapping, which adds the longest prefix of them all.
		val original = ByteArray(300 * 1024) { (it % 199).toByte() }
		for (script in FileCommands.writeScripts(distro, "/srv/big.bin", original)) {
			assertTrue("a write script exceeded 128 KB: ${script.length}", script.length < 128 * 1024)
		}
		// A full read chunk's base64 stays under the SSH output cap too — the two ceilings are the reason both
		// directions chunk at all.
		assertTrue(FileCommands.READ_CHUNK_RAW_BYTES * 4 / 3 < 1_000_000L)
	}

	@Test
	fun emptySavesStillTruncateAndVerify() {
		val scripts = FileCommands.writeScripts(termux, "/home/cline/empty.txt", ByteArray(0))
		assertEquals(2, scripts.size)
		assertTrue(scripts[0].contains(": > '/home/cline/empty.txt'"))
		assertTrue(scripts[1].contains(FileCommands.WROTE_PREFIX))
	}

	@Test
	fun parseWrittenSizeReadsTheVerifyLine() {
		assertEquals(42L, FileCommands.parseWrittenSize("noise\n${FileCommands.WROTE_PREFIX}\t42\n"))
		assertEquals(-1L, FileCommands.parseWrittenSize("nothing here"))
	}

	@Test
	fun kindsFollowTheNameAndSizesReadLikeAPersonSaidThem() {
		assertEquals(FileCommands.FileKind.IMAGE, FileCommands.kindOf("photo.PNG"))
		assertEquals(FileCommands.FileKind.CODE, FileCommands.kindOf("Main.kt"))
		assertEquals(FileCommands.FileKind.CODE, FileCommands.kindOf("server.ts"))
		assertEquals(FileCommands.FileKind.TEXT, FileCommands.kindOf("notes.md"))
		assertEquals(FileCommands.FileKind.TEXT, FileCommands.kindOf("Dockerfile"))
		assertEquals(FileCommands.FileKind.BINARY, FileCommands.kindOf("archive.zip"))
		assertEquals(FileCommands.FileKind.BINARY, FileCommands.kindOf("mystery"))
		assertEquals("512 B", FileCommands.formatSize(512))
		assertEquals("1.5 KB", FileCommands.formatSize(1536))
		assertEquals("5.0 MB", FileCommands.formatSize(5 * 1024 * 1024))
		assertEquals("3.00 GB", FileCommands.formatSize(3L * 1024 * 1024 * 1024))
		// The entry's own kind agrees with the name-based one, and a directory is always a directory.
		assertEquals(FileCommands.FileKind.IMAGE, FileCommands.FileEntry("a.png", 'F', 10).kind)
		assertEquals(FileCommands.FileKind.DIRECTORY, FileCommands.FileEntry("pics", 'D', 0).kind)
	}
}