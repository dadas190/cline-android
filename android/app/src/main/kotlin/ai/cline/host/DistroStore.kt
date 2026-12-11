package ai.cline.host

import android.content.Context
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.Paths
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.archivers.tar.TarConstants
import org.apache.commons.compress.compressors.gzip.GzipCompressorInputStream
import org.json.JSONObject

/** What a finished install produced, or the sentence saying why it cannot. */
sealed interface DistroInstallOutcome {
	/** The container is on disk and its [DistroMeta] is written; the workspace can point at [DistroInfo.rootfs]. */
	data class Installed(val info: DistroInfo) : DistroInstallOutcome

	/** Nothing was installed, or a half-install was cleaned up. [message] is what the screen shows. */
	data class Failed(val message: String) : DistroInstallOutcome
}

/** One container as [DistroStore] sees it. [rootfs] is the guest's `/`, on the phone's own filesystem. */
data class DistroInfo(val name: String, val meta: DistroMeta, val rootfs: File)

/**
 * What `containers/<name>/meta.json` remembers about an install.
 *
 * [sha256] is of the archive that produced the rootfs, verified before extraction — a container
 * whose provenance is unknown is still a container this app will exec a binary inside, so the
 * digest is worth the few hundred milliseconds. [source] is whatever was handed to
 * [DistroStore.install] (a curated URL, a file path, later an image reference): it is the only
 * clue a reinstall or an uninstall-then-reinstall has about where this came from.
 */
data class DistroMeta(
	val name: String,
	val source: String,
	val installedAt: Long,
	val sha256: String? = null,
	val arch: String? = null,
) {
	fun toJson(): JSONObject = JSONObject().apply {
		put("name", name)
		put("source", source)
		put("installedAt", installedAt)
		if (!sha256.isNullOrBlank()) put("sha256", sha256)
		if (!arch.isNullOrBlank()) put("arch", arch)
	}

	/** Lenient on purpose: a hand-edited or older meta must not brick the container listing. */
	companion object {
		fun fromJson(json: JSONObject?, name: String): DistroMeta? {
			if (json == null) return null
			return runCatching {
				DistroMeta(
					name = json.optString("name").ifBlank { name },
					source = json.optString("source"),
					installedAt = json.optLong("installedAt"),
					sha256 = json.optString("sha256").ifBlank { null },
					arch = json.optString("arch").ifBlank { null },
				)
			}.getOrNull()
		}
	}
}

/** How much an extraction did, for the log line and the tests. */
data class ExtractReport(
	val files: Int = 0,
	val directories: Int = 0,
	val links: Int = 0,
	val skipped: Int = 0,
	val bytes: Long = 0,
)

/**
 * The distro containers this app owns, under `filesDir/proot/containers/<name>/`.
 *
 * Each container is a directory holding `rootfs/` — the guest's entire `/`, extracted from a
 * tarball — and `meta.json`. The layout is app-private storage, which is what makes the rest of
 * the in-app proot design possible:
 *
 *  - commands run through `proot -r <rootfs>` with no Termux in the loop ([LocalProotCommandClient]);
 *  - file transfers to and from a workspace are plain [java.io.File] IO on the phone (the bonus
 *    `beginSftp` in [CommandClient] mentions) — there is no remote end to page bytes over;
 *  - "uninstall a distro" is `delete(name)`, and a corrupted one is a directory this app can
 *    repair or remove without asking anyone.
 *
 * Extraction is deliberately Context-free ([extractTarGz] takes streams and a target directory)
 * so the whole pipeline — gzip → tar → symlinks → modes — is unit-testable on a JVM against
 * archives built in the test itself.
 */
class DistroStore internal constructor(private val containersRoot: File) {

	/**
	 * The store the app uses: containers live under `filesDir/proot/containers`, which is
	 * app-private by definition — no permission, no other app, no adb backup worth naming.
	 */
	constructor(context: Context) : this(File(context.applicationContext.filesDir, "proot/containers"))

	/** Containers that are fully installed: a readable `meta.json` and a `rootfs/` directory. */
	fun installed(): List<DistroInfo> {
		val root = containersRoot
		val dirs = root.listFiles { file -> file.isDirectory } ?: return emptyList()
		return dirs.asSequence()
			.filter { !it.name.endsWith(PARTIAL_SUFFIX) }
			.mapNotNull { dir ->
				val meta = meta(dir.name) ?: return@mapNotNull null
				val rootfs = File(dir, ROOTFS_DIR)
				if (!rootfs.isDirectory) return@mapNotNull null
				DistroInfo(name = dir.name, meta = meta, rootfs = rootfs)
			}
			.sortedBy { it.name }
			.toList()
	}

	/** The guest's `/` for [name], or null when it is not installed. */
	fun rootfs(name: String): File? {
		if (!isValidName(name)) return null
		val dir = File(containersRoot, name)
		return File(dir, ROOTFS_DIR).takeIf { it.isDirectory }
	}

	/** The stored provenance for [name], or null. */
	fun meta(name: String): DistroMeta? {
		if (!isValidName(name)) return null
		val file = File(File(containersRoot, name), META_FILE)
		if (!file.isFile) return null
		return runCatching {
			DistroMeta.fromJson(JSONObject(file.readText()), name)
		}.getOrNull()
	}

	/** Remove a container completely. True when something was actually removed. */
	fun delete(name: String): Boolean {
		if (!isValidName(name)) return false
		val dir = File(containersRoot, name)
		if (!dir.exists()) return false
		val removed = runCatching {
			dir.walkBottomUp().forEach { entry -> entry.delete() }
		}.isSuccess
		Log.i(TAG, "deleted container $name: $removed")
		return removed
	}

	/**
	 * Install [archive] (a `.tar.gz` rootfs) as container [name].
	 *
	 * The archive is digested against [expectedSha256] first when one is given, then extracted
	 * into a sibling `<name>.partial` directory and renamed into place only after the extraction
	 * completed — a download that dies at 90% or a tarball that ends mid-entry leaves no
	 * container that looks installed. `meta.json` is written last, so "has a meta" is the
	 * completeness marker [installed] filters on.
	 *
	 * @param arch the ABI the rootfs was built for, recorded for the picker's "wrong architecture"
	 *   advice; never enforced here, because a rootfs for the other ABI is still worth listing.
	 */
	fun install(
		name: String,
		archive: File,
		source: String,
		expectedSha256: String? = null,
		arch: String? = null,
	): DistroInstallOutcome {
		if (!isValidName(name)) {
			return DistroInstallOutcome.Failed(nameProblem(name) ?: "unusable container name")
		}
		if (!archive.isFile) {
			return DistroInstallOutcome.Failed("the archive to install from does not exist: ${archive.absolutePath}")
		}
		if (rootfs(name) != null) {
			return DistroInstallOutcome.Failed("\"$name\" is already installed — delete it first to reinstall.")
		}
		if (!expectedSha256.isNullOrBlank()) {
			val actual = Digests.ofFile(archive)
			if (actual == null) {
				return DistroInstallOutcome.Failed("the archive could not be read for verification: ${archive.name}")
			}
			if (!actual.equals(expectedSha256.trim(), ignoreCase = true)) {
				return DistroInstallOutcome.Failed(
					"the archive did not match its checksum (expected $expectedSha256, got $actual) — the download is corrupt or was tampered with; it was not installed.",
				)
			}
		}

		val finalDir = File(containersRoot, name)
		val partialDir = File(containersRoot, name + PARTIAL_SUFFIX)
		runCatching { partialDir.walkBottomUp().forEach { it.delete() } }
		// The archive's contents are the guest's `/`, so they land in the container's `rootfs/`
		// subdirectory — the layout [installed], [rootfs] and the command client all read.
		val partialRootfs = File(partialDir, ROOTFS_DIR)
		val report = try {
			archive.inputStream().use { input -> extractTarGz(input, partialRootfs) }
		} catch (error: Exception) {
			runCatching { partialDir.walkBottomUp().forEach { it.delete() } }
			return DistroInstallOutcome.Failed("the archive could not be extracted: ${error.message ?: error.javaClass.simpleName}")
		}
		if (report.files == 0 || !File(partialRootfs, ROOTFS_TOP_MARKER).exists()) {
			runCatching { partialDir.walkBottomUp().forEach { it.delete() } }
			return DistroInstallOutcome.Failed("the archive extracted to nothing — is it really a rootfs?")
		}
		if (!partialDir.renameTo(finalDir)) {
			runCatching { partialDir.walkBottomUp().forEach { it.delete() } }
			return DistroInstallOutcome.Failed("the extracted container could not be moved into place")
		}
		val meta = DistroMeta(
			name = name,
			source = source,
			installedAt = System.currentTimeMillis(),
			sha256 = expectedSha256?.trim()?.lowercase()?.takeIf { it.isNotEmpty() },
			arch = arch?.takeIf { it.isNotBlank() },
		)
		runCatching { File(finalDir, META_FILE).writeText(meta.toJson().toString()) }
		Log.i(TAG, "installed $name from $source: ${report.files} files, ${report.bytes} bytes, ${report.links} links")
		// DNS and hosts are part of a usable rootfs, not an afterthought: proot-distro writes the
		// same two files at install time (its `helpers/rootfs.py`), because a guest with no
		// resolv.conf cannot resolve anything and `apk`/`apt` fail with a networking error that
		// reads like a broken distro. Only missing-or-empty files are written: a rootfs that
		// ships its own DNS configuration meant it, and this app is not in the business of
		// replacing a deliberate choice with Google's public resolvers.
		ensureGuestFiles(File(finalDir, ROOTFS_DIR))
		return DistroInstallOutcome.Installed(DistroInfo(name = name, meta = meta, rootfs = File(finalDir, ROOTFS_DIR)))
	}

	/**
	 * The two files every guest needs to reach the network, written into [rootfs] when absent.
	 *
	 * Idempotent and safe to call on an existing container — which is the point: a distro installed
	 * before this step existed, or hand-placed, gets repaired the next time anything calls it.
	 * The defaults match proot-distro's (`8.8.8.8` / `8.8.4.4`), chosen because Android has no
	 * `/etc/resolv.conf` for an app to bind and the network's own DNS is not reachable as a file;
	 * public resolvers are what the reference implementation ships and what works behind every
	 * captive-portal-free network this app is likely to meet.
	 */
	fun ensureGuestFiles(rootfs: File) {
		writeIfMissing(File(rootfs, "etc/resolv.conf"), DEFAULT_RESOLV_CONF)
		writeIfMissing(File(rootfs, "etc/hosts"), DEFAULT_HOSTS)
	}

	private fun writeIfMissing(file: File, content: String) {
		val existing = file.takeIf { it.isFile }?.let { runCatching { it.readText() }.getOrDefault("") }
		if (!existing.isNullOrBlank()) {
			return
		}
		runCatching {
			file.parentFile?.mkdirs()
			file.writeText(content)
		}.onFailure { Log.w(TAG, "could not write ${file.path}: ${it.message}") }
	}

	/**
	 * Unpack a gzip-compressed tar into [into], creating nothing outside it.
	 *
	 * Symlinks are recreated as symlinks (distro rootfs layouts are mostly `/bin -> usr/bin`
	 * families), hard links point at the file the archive already extracted, mode bits decide the
	 * exec bit, and anything that is not a file, directory or link — device nodes, fifos, sockets
	 * — is skipped: the guest gets its `/dev` and `/proc` from host binds anyway, and a fifo in
	 * an archive has no meaning outside the kernel that made it.
	 *
	 * Entries whose names try to climb out of [into] (`../`, or anything that normalizes outside)
	 * are skipped and counted: the archive may come from the internet, and an extraction that
	 * honours `../../` in a member name is an extraction that writes wherever the tarball says.
	 */
	fun extractTarGz(input: InputStream, into: File): ExtractReport {
		val base = into.canonicalFile
		base.mkdirs()
		var files = 0
		var directories = 0
		var links = 0
		var skipped = 0
		var bytes = 0L
		// Normalized entry name -> extracted regular file, for hard links.
		val extracted = HashMap<String, File>()

		GzipCompressorInputStream(input).use { gzip ->
			TarArchiveInputStream(gzip).use { tar ->
				while (true) {
					val entry = tar.nextEntry ?: break
					val name = entry.name
					if (name.substringAfterLast('/').startsWith(WHITEOUT_PREFIX)) {
						// An overlayfs whiteout marker: the layer said "delete this". Nothing was
						// extracted for it in the first place, so skipping is exactly right.
						skipped++
						continue
					}
					val target = safeResolve(base, name)
					if (target == null) {
						skipped++
						continue
					}
					when {
						entry.isDirectory -> {
							target.mkdirs()
							directories++
						}
						entry.isSymbolicLink -> {
							// The link target travels verbatim: a relative "target" means "target
							// beside me" and an absolute "/bin/busybox" means the guest's own
							// absolute path — resolving either against the host tree would point
							// the link somewhere else entirely (and make the container stop working
							// the day its files move). Confinement is about where the *link is
							// created* — `target`, already checked inside the base — not about what
							// the string inside it says; host-side reads that follow links are
							// guarded by `resolveInRootfs` instead.
							Files.deleteIfExists(target.toPath())
							runCatching { Files.createSymbolicLink(target.toPath(), Paths.get(entry.linkName)) }
								.onSuccess { links++ }
								.onFailure { skipped++ }
						}
						entry.linkFlag == TarConstants.LF_LINK -> {
							val key = entry.linkName.removePrefix("./")
							val source = extracted[key]
							if (source != null && source.isFile) {
								Files.deleteIfExists(target.toPath())
								runCatching { Files.createLink(target.toPath(), source.toPath()) }
									.onSuccess { links++ }
									.onFailure { skipped++ }
							} else {
								// The link points at something not extracted (a skipped device
								// node, or an order surprise): materialise it as a copy rather
								// than fail the whole rootfs over one entry.
								bytes += writeEntry(tar, target)
								applyModeBits(target, entry.mode)
								files++
							}
						}
						entry.isFile -> {
							target.parentFile?.mkdirs()
							bytes += writeEntry(tar, target)
							applyModeBits(target, entry.mode)
							extracted[name.removePrefix("./")] = target
							files++
						}
						else -> skipped++
					}
				}
			}
		}
		return ExtractReport(files, directories, links, skipped, bytes)
	}

	private fun writeEntry(tar: TarArchiveInputStream, target: File): Long {
		FileOutputStream(target).use { output ->
			val buffer = ByteArray(64 * 1024)
			var total = 0L
			while (true) {
				val read = tar.read(buffer)
				if (read < 0) break
				output.write(buffer, 0, read)
				total += read
			}
			return total
		}
	}

	/** Any execute bit in the tar's mode becomes the owner exec bit — the guest runs as fake-root, i.e. this uid. */
	private fun applyModeBits(target: File, mode: Int) {
		val anyExecute = mode and 0x49 != 0 // 0111 octal: u+x, g+x or o+x
		runCatching { target.setExecutable(anyExecute, true) }
		runCatching { target.setReadable(true, true) }
	}

	companion object {
		private const val TAG = "ClineDistroStore"
		private const val META_FILE = "meta.json"
		private const val ROOTFS_DIR = "rootfs"
		private const val PARTIAL_SUFFIX = ".partial"

		/**
		 * A marker that a real rootfs has: `/etc` exists in every distro this app offers, and its
		 * absence in the extracted tree means the archive was not a rootfs (or was truncated).
		 */
		private const val ROOTFS_TOP_MARKER = "etc"

		/** overlayfs whiteout members carry this prefix; see [extractTarGz]. */
		private const val WHITEOUT_PREFIX = ".wh."

		/** proot-distro's own defaults (`constants.py`): public resolvers, because Android has no DNS file to bind. */
		private const val DEFAULT_RESOLV_CONF = "nameserver 8.8.8.8\nnameserver 8.8.4.4\n"

		/** The same localhost block proot-distro writes (`helpers/rootfs.py`). */
		private const val DEFAULT_HOSTS =
			"# IPv4.\n" +
				"127.0.0.1   localhost.localdomain localhost\n\n" +
				"# IPv6.\n" +
				"::1         localhost.localdomain localhost" +
				" ip6-localhost ip6-loopback\n" +
				"fe00::0     ip6-localnet\n" +
				"ff00::0     ip6-mcastprefix\n" +
				"ff02::1     ip6-allnodes\n" +
				"ff02::2     ip6-allrouters\n" +
				"ff02::3     ip6-allhosts\n"

		/** The same rule proot-distro and [DistroInstallModel] use for container names. */
		fun isValidName(name: String): Boolean = name.isNotEmpty() && DistroInstallModel.CONTAINER_NAME.matches(name)

		/** Why [name] is unusable, in the words a screen shows — or null when it is fine. */
		fun nameProblem(name: String): String? = when {
			name.isBlank() -> "Name the container — alpine, debian, ubuntu."
			!DistroInstallModel.CONTAINER_NAME.matches(name) ->
				"A container name must start with a letter or digit, and then contain only letters, digits, dot, dash and underscore."
			else -> null
		}

		/**
		 * [entryName] resolved inside [base], or null when it would land outside.
		 *
		 * Pure and lexical on purpose: no I/O, no symlink following, so it is testable and cannot
		 * be raced by a concurrently-extracting archive. A leading `./` or `/` is stripped — an
		 * absolute member name in a tar means a path inside the rootfs, never the host's — and
		 * the comparison happens on normalized paths.
		 */
		fun safeResolve(base: File, entryName: String): File? {
			if (entryName.isEmpty()) return null
			val stripped = entryName.removePrefix("./").trimStart('/')
			if (stripped.isEmpty() || stripped == ".") return base
			val candidate = File(base, stripped).absoluteFile.normalize()
			val baseNorm = base.absoluteFile.normalize().toPath()
			val candPath = candidate.toPath()
			return if (candPath == baseNorm || candPath.startsWith(baseNorm)) candidate else null
		}
	}
}



