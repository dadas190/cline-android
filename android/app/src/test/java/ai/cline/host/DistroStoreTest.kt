package ai.cline.host

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveOutputStream
import org.apache.commons.compress.archivers.tar.TarConstants
import org.apache.commons.compress.compressors.gzip.GzipCompressorOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * The distro store's two jobs, pinned: unpacking a rootfs archive faithfully, and never letting
 * an archive write one file outside the directory it was given.
 *
 * Extraction is the load-bearing half of in-app installs — everything the guest later runs came
 * out of [DistroStore.extractTarGz] — and the archives it will meet are not all friendly: symlinks
 * that make up most of a real rootfs (`/bin -> usr/bin` families), hard links, mode bits carrying
 * the exec bit, overlayfs whiteouts, and (because installs download from the internet) member
 * names that climb out with `../` or try absolute paths. The fixture builder here writes those
 * cases on purpose; a passing suite is proof the extractor treats each one the way a rootfs needs.
 *
 * The store is constructed over a [TemporaryFolder] through its package-private constructor, so
 * no Android [android.content.Context] is involved and the whole pipeline — gzip, tar, symlinks,
 * checksums, meta.json, delete — runs on the JVM like every other test in this directory.
 */
class DistroStoreTest {

	@get:Rule
	val folder = TemporaryFolder()

	/** What one archive member should be. */
	private data class Spec(
		val name: String,
		val kind: Kind = Kind.File,
		val content: String? = null,
		val mode: Int? = null,
		val link: String? = null,
	)

	private enum class Kind { File, Dir, Symlink, Hardlink }

	/** Builds a real `.tar.gz` in memory — the extractor only ever sees bytes, as in production. */
	private fun buildArchive(vararg specs: Spec): ByteArray {
		val out = ByteArrayOutputStream()
		GzipCompressorOutputStream(out).use { gzip ->
			TarArchiveOutputStream(gzip).use { tar ->
				for (spec in specs) {
					// Symlink and hard-link entries carry their type in the constructor's link
					// flag (there is no setLinkFlag); directories come from the trailing slash;
					// mode and size are plain setters.
					val entry = when (spec.kind) {
						Kind.Symlink -> TarArchiveEntry(spec.name, TarConstants.LF_SYMLINK).apply { setLinkName(spec.link!!) }
						Kind.Hardlink -> TarArchiveEntry(spec.name, TarConstants.LF_LINK).apply { setLinkName(spec.link!!) }
						Kind.Dir -> TarArchiveEntry(spec.name).apply { mode = 0x1FF } // 0777
						Kind.File -> {
							val data = spec.content?.toByteArray() ?: ByteArray(0)
							TarArchiveEntry(spec.name).apply {
								size = data.size.toLong()
								mode = spec.mode ?: 0x1A4 // 0644
							}
						}
					}
					tar.putArchiveEntry(entry)
					if (spec.kind == Kind.File) {
						tar.write(spec.content?.toByteArray() ?: ByteArray(0))
					}
					tar.closeArchiveEntry()
				}
			}
		}
		return out.toByteArray()
	}

	private fun store(): DistroStore = DistroStore(File(folder.root, "containers"))

	/** Extracts one in-memory archive into a fresh subdirectory and returns where it landed. */
	private fun extract(specs: Array<Spec>): Pair<File, ExtractReport> {
		val into = folder.newFolder("out-${System.nanoTime()}")
		val store = store()
		val report = store.extractTarGz(ByteArrayInputStream(buildArchive(*specs)), into)
		return into to report
	}

	@Test
	fun `files, directories, symlinks and hardlinks all come out as themselves`() {
		val (base, report) = extract(
			arrayOf(
				Spec("etc/", Kind.Dir),
				Spec("etc/os-release", content = "NAME=Alpine"),
				Spec("usr/", Kind.Dir),
				Spec("usr/bin/target", content = "payload"),
				Spec("usr/bin/hard", Kind.Hardlink, link = "usr/bin/target"),
				Spec("usr/bin/soft", Kind.Symlink, link = "target"),
			),
		)
		assertEquals(2, report.files)
		assertEquals(2, report.directories)
		assertEquals(2, report.links)

		assertEquals("NAME=Alpine", File(base, "etc/os-release").readText())
		val soft = File(base, "usr/bin/soft").toPath()
		assertTrue("the symlink must still be a symlink", Files.isSymbolicLink(soft))
		assertEquals("target", Files.readSymbolicLink(soft).toString())

		// A hard link is the *same file*, not a copy: both names, one inode. The nlink attribute
		// is the direct proof; platforms without it still get the content check.
		val hard = File(base, "usr/bin/hard")
		assertEquals("payload", hard.readText())
		runCatching { Files.getAttribute(hard.toPath(), "unix:nlink") }.getOrNull()?.let { nlink ->
			assertEquals(2, (nlink as Number).toInt())
		}
	}

	@Test
	fun `the execute bit survives the archive`() {
		val (base, _) = extract(
			arrayOf(
				Spec("bin/", Kind.Dir),
				Spec("bin/run", content = "#!/bin/sh", mode = 0x1ED), // 0755
				Spec("bin/readme", content = "hi", mode = 0x1A4), // 0644
			),
		)
		assertTrue(File(base, "bin/run").canExecute())
		assertFalse(File(base, "bin/readme").canExecute())
	}

	@Test
	fun `an entry that climbs out is skipped, an absolute one is re-anchored inside`() {
		val (base, report) = extract(
			arrayOf(
				Spec("../evil.txt", content = "escaped"),
				Spec("/anchored.txt", content = "re-anchored"),
				Spec("inside.txt", content = "fine"),
			),
		)
		// The escape attempt lands in the temp root, never the phone's storage: nothing may exist
		// above `base` that the archive did not put there through a member name we accepted.
		assertFalse(File(folder.root, "evil.txt").exists())
		assertFalse(File(base.parentFile, "evil.txt").exists())
		assertTrue("the ../ entry must be counted as skipped", report.skipped >= 1)

		// An absolute member name means "inside the rootfs", the way every tar on earth means it —
		// re-anchored, never honoured as the host's `/`.
		assertEquals("re-anchored", File(base, "anchored.txt").readText())
		assertEquals("fine", File(base, "inside.txt").readText())
	}

	@Test
	fun `overlayfs whiteout markers are skipped`() {
		val (base, report) = extract(
			arrayOf(
				Spec("etc/", Kind.Dir),
				Spec("etc/.wh.old-resolv-conf"),
				Spec("etc/hosts", content = "127.0.0.1 localhost"),
			),
		)
		assertTrue(report.skipped >= 1)
		assertFalse(File(base, "etc/.wh.old-resolv-conf").exists())
		assertEquals("127.0.0.1 localhost", File(base, "etc/hosts").readText())
	}

	@Test
	fun `a truncated archive fails loudly instead of installing half a rootfs`() {
		val archive = buildArchive(Spec("etc/", Kind.Dir), Spec("etc/hosts", content = "x".repeat(5000)))
		val store = store()
		val into = folder.newFolder("truncated")
		val broken = archive.copyOfRange(0, archive.size / 2)
		var threw = false
		try {
			store.extractTarGz(ByteArrayInputStream(broken), into)
		} catch (error: Exception) {
			threw = true
		}
		// Half a gzip stream is an error, not a silent short read: install() turns a throw into a
		// Failed outcome and cleans the partial directory, so the guest never boots on half a distro.
		assertTrue("a truncated archive must throw, not return a short report", threw)
	}

	@Test
	fun `install verifies the checksum before anything is extracted`() {
		val archive = File(folder.root, "rootfs.tar.gz").apply { writeBytes(buildArchive(Spec("etc/", Kind.Dir), Spec("etc/hosts", content = "x"))) }
		val store = store()

		val wrong = store.install("alpine", archive, "test://fixture", expectedSha256 = "0".repeat(64))
		assertTrue(wrong is DistroInstallOutcome.Failed)
		assertTrue((wrong as DistroInstallOutcome.Failed).message.contains("checksum"))
		// A refused install leaves nothing behind — not a container, not a `.partial` to trip the
		// next attempt.
		assertTrue(store.installed().isEmpty())
		assertFalse(File(File(folder.root, "containers"), "alpine.partial").exists())

		val right = Digests.of(ByteArrayInputStream(archive.readBytes()))
		val outcome = store.install("alpine", archive, "test://fixture", expectedSha256 = right)
		assertTrue(outcome is DistroInstallOutcome.Installed)
		assertEquals(right, (outcome as DistroInstallOutcome.Installed).info.meta.sha256)
	}

	@Test
	fun `install extracts, writes meta, lists, and deletes`() {
		val archive = File(folder.root, "rootfs.tar.gz").apply {
			writeBytes(buildArchive(Spec("etc/", Kind.Dir), Spec("etc/os-release", content = "ID=alpine")))
		}
		val store = store()

		val outcome = store.install("alpine", archive, "test://fixture", arch = "x86_64")
		assertTrue(outcome is DistroInstallOutcome.Installed)
		val info = (outcome as DistroInstallOutcome.Installed).info
		assertEquals("alpine", info.name)
		assertEquals("x86_64", info.meta.arch)
		assertTrue(File(info.rootfs, "etc/os-release").isFile)

		assertEquals(listOf("alpine"), store.installed().map { it.name })
		assertEquals("alpine", store.meta("alpine")?.name)
		assertEquals(info.rootfs, store.rootfs("alpine"))

		assertTrue(store.delete("alpine"))
		assertTrue(store.installed().isEmpty())
		assertFalse(store.delete("alpine"))
	}

	@Test
	fun `a second install under the same name is refused`() {
		// A file is in the fixture on purpose: an archive with no files at all is the "this is not
		// a rootfs" case install() must refuse, and the first install has to succeed for the
		// duplicate-name refusal to be the thing under test.
		val archive = File(folder.root, "rootfs.tar.gz").apply {
			writeBytes(buildArchive(Spec("etc/", Kind.Dir), Spec("etc/hosts", content = "x")))
		}
		val store = store()
		assertTrue(store.install("alpine", archive, "test://a") is DistroInstallOutcome.Installed)
		val again = store.install("alpine", archive, "test://b")
		assertTrue(again is DistroInstallOutcome.Failed)
		assertTrue((again as DistroInstallOutcome.Failed).message.contains("already installed"))
	}

	@Test
	fun `ensureGuestFiles writes DNS defaults only where nothing stands`() {
		val rootfs = folder.newFolder("rootfs")
		File(rootfs, "etc").mkdirs()
		File(rootfs, "etc/resolv.conf").writeText("")
		File(rootfs, "etc/hosts").writeText("# mine\n1.2.3.4 example")

		store().ensureGuestFiles(rootfs)

		// Empty means "the archive shipped no DNS config" — the guest cannot resolve anything
		// without it, so the defaults go in. A file with content is a deliberate choice and stays.
		assertTrue(File(rootfs, "etc/resolv.conf").readText().contains("nameserver 8.8.8.8"))
		assertEquals("# mine\n1.2.3.4 example", File(rootfs, "etc/hosts").readText())

		// Idempotent: a second pass changes nothing.
		store().ensureGuestFiles(rootfs)
		assertTrue(File(rootfs, "etc/resolv.conf").readText().contains("nameserver 8.8.8.8"))
	}

	@Test
	fun `safeResolve keeps every member inside the base`() {
		val base = File(folder.root, "base")
		assertEquals(File(base, "a/b"), DistroStore.safeResolve(base, "a/b"))
		assertEquals(File(base, "a/b"), DistroStore.safeResolve(base, "./a/b"))
		assertEquals(base, DistroStore.safeResolve(base, "."))
		// Absolute member names are rootfs-internal by tar tradition, never the host's filesystem.
		assertEquals(File(base, "etc/passwd"), DistroStore.safeResolve(base, "/etc/passwd"))
		// Everything that normalizes out is refused, including via dot-dot chains.
		assertNull(DistroStore.safeResolve(base, "../escape"))
		assertNull(DistroStore.safeResolve(base, "a/../../escape"))
		assertNull(DistroStore.safeResolve(base, ".."))
		assertNull(DistroStore.safeResolve(base, ""))
	}

	@Test
	fun `container names follow the one grammar the app already uses`() {
		assertTrue(DistroStore.isValidName("alpine"))
		assertTrue(DistroStore.isValidName("work-box_2.0"))
		assertFalse(DistroStore.isValidName(""))
		assertFalse(DistroStore.isValidName("../etc"))
		assertFalse(DistroStore.isValidName("with space"))
		assertTrue(DistroStore.nameProblem("").orEmpty().contains("Name the container"))
		assertTrue(DistroStore.nameProblem("bad name") != null)
		assertNull(DistroStore.nameProblem("alpine"))
	}
}


