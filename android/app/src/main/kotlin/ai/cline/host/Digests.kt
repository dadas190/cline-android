package ai.cline.host

import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/**
 * SHA-256 helpers shared by everything that stages or verifies a file: the proot runtime's
 * binary ([ProotRuntime]) and the distro store's tarball verification ([DistroStore]).
 *
 * Deliberately the same digest routine [ClineHostEngine] uses for its staged bundles — one
 * algorithm, one hex shape, so a marker written here compares cleanly against one written there.
 */
internal object Digests {

	/** Hex SHA-256 of everything [input] holds. The caller closes [input]; this does not. */
	fun of(input: InputStream): String {
		val digest = MessageDigest.getInstance("SHA-256")
		val buffer = ByteArray(128 * 1024)
		while (true) {
			val read = input.read(buffer)
			if (read < 0) break
			digest.update(buffer, 0, read)
		}
		return digest.digest().joinToString("") { "%02x".format(it) }
	}

	/** Hex SHA-256 of [file]'s contents, or null when it cannot be read. */
	fun ofFile(file: File): String? = runCatching { file.inputStream().use { of(it) } }.getOrNull()
}
