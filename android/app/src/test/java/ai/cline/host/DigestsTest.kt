package ai.cline.host

import java.io.ByteArrayInputStream
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * SHA-256 of streams and files — the digest behind both the proot binary's re-staging marker and
 * the distro archive's install-time verification.
 *
 * One canonical vector per input shape, because the consumers compare digests written by one run
 * against files produced by another (an APK asset vs. a staged copy; a downloaded tarball vs. a
 * published checksum) and a disagreement has to be impossible to explain away as "the hash looked
 * right". The vectors are the published SHA-256 values for their inputs.
 */
class DigestsTest {

	@Test
	fun `the abc vector hashes to the published value`() {
		assertEquals(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			Digests.of(ByteArrayInputStream("abc".toByteArray())),
		)
	}

	@Test
	fun `the empty input hashes to the published value`() {
		assertEquals(
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
			Digests.of(ByteArrayInputStream(ByteArray(0))),
		)
	}

	@Test
	fun `a file hashes to the same digest as its bytes`() {
		val file = File.createTempFile("cline-digests", ".bin")
		try {
			file.writeBytes("the quick brown fox".toByteArray())
			assertEquals(
				Digests.of(ByteArrayInputStream("the quick brown fox".toByteArray())),
				Digests.ofFile(file),
			)
		} finally {
			file.delete()
		}
	}

	@Test
	fun `a file that cannot be read is null rather than a throw`() {
		// The callers degrade on null (serve the staged copy, refuse the install); a throw here
		// would surface as a crash in a screen that is supposed to answer with a sentence.
		assertNull(Digests.ofFile(File("/proc/this/does/not/exist")))
	}
}
