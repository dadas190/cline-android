package ai.cline.host

/**
 * What this app can install, and where it comes from — the curated half of the distro manager.
 *
 * A rootfs is a tarball of a Linux `/`, and the only thing that makes one trustworthy is its checksum. So every entry here
 * carries the URL *and* the digest the file must arrive as; [DistroStore.install] refuses an archive that does not match,
 * which is the difference between "downloaded something" and "installed a system". The digests are the ones each publisher
 * puts beside these very files — Alpine's per-file `.sha256`, Ubuntu's `SHA256SUMS` — recorded here so a transfer cannot
 * talk an install into accepting something other than what was checked.
 *
 * Deliberately small, and deliberately not a search. Installing used to mean handing a `proot-distro install` line to
 * another app to paste, so the screen's whole job was building a string; now the app downloads the rootfs itself, and a
 * catalog it can vouch for beats an open-ended query it cannot. Searching an image registry is Phase 3's job, over the OCI
 * route the plan describes — when it lands an entry will carry a registry reference instead of a tarball URL and nothing
 * else here has to change.
 *
 * [CONTAINER_NAME] is the one piece every caller shares: [DistroStore] uses it to decide whether a name may become a
 * directory, and that rule has to stay a single regex rather than copies that can drift.
 */
object DistroInstallModel {

	/** proot-distro's own rule for container names, enforced here so a bad name fails before a download starts. */
	val CONTAINER_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

	/**
	 * One architecture's archive: where it lives and what it must digest to.
	 *
	 * The two live together on purpose. A URL without its digest is an invitation to trust whatever answers; a digest
	 * without its URL is a number nobody can check.
	 */
	data class DistroArtifact(val url: String, val sha256: String)

	/**
	 * One installable distro.
	 *
	 * [artifacts] is keyed by Android ABI rather than described by a URL template, because the publishers do not agree on
	 * how to spell a machine: Alpine calls arm64 `aarch64` and x86_64 `x86_64`, Ubuntu calls them `arm64` and `amd64`. One
	 * template per distro would have to be wrong for one of them, and a wrong template is a 404 minutes into a download —
	 * or worse, a file for the wrong architecture that happens to exist. Keying by ABI also turns "can this phone run it?"
	 * into a lookup instead of a guess.
	 */
	data class DistroOffer(
		val name: String,
		val label: String,
		val detail: String,
		val artifacts: Map<String, DistroArtifact>,
	)

	/**
	 * Everything offered, cheapest first so the small download is the one under the thumb.
	 *
	 * Alpine's minirootfs is a BusyBox user-space in about three megabytes: it boots, it has `apk`, and it is the smallest
	 * thing that makes "run a command in a Linux distro on this phone" true. Ubuntu is here for the people who need glibc
	 * and `apt`, at the cost of a few hundred megabytes on a metered connection.
	 */
	val OFFERS = listOf(
		DistroOffer(
			name = "alpine",
			label = "Alpine Linux",
			detail = "smallest · BusyBox user-space, ~3 MB, `apk` for packages",
			artifacts = mapOf(
				"x86_64" to DistroArtifact(
					url = "https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-3.20.3-x86_64.tar.gz",
					sha256 = "d4e6fd67dcf75e40c451560ac7265166c2b72a0f38ddc9aae756a7de3d1efa0c",
				),
				"arm64-v8a" to DistroArtifact(
					url = "https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/aarch64/alpine-minirootfs-3.20.3-aarch64.tar.gz",
					sha256 = "041fa34a81788242df9e78fa69b97ab45b8ec47ddbf88864755610414a7bf3de",
				),
			),
		),
		DistroOffer(
			name = "ubuntu",
			label = "Ubuntu 24.04",
			detail = "large · full glibc user-space, ~330 MB, `apt`",
			artifacts = mapOf(
				"x86_64" to DistroArtifact(
					url = "https://cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz",
					sha256 = "8251e27ffff381a4af5f41dcb94d867de3e0d9774a9241908ab34555d99315ea",
				),
				"arm64-v8a" to DistroArtifact(
					url = "https://cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-arm64-wsl.rootfs.tar.gz",
					sha256 = "fecec1d9b7b750c12c109edb49c13c1006f4a2efabb9b8bf341f11c4c9f2ef11",
				),
			),
		),
	)

	/** The ABIs this app's runtime is built for, and therefore the only ones an offer can serve. */
	val SUPPORTED_ABIS: List<String> = ProotRuntime.SUPPORTED_ABIS

	/** The offers this device can actually run, empty when its ABI has no proot build in the APK. */
	fun offersFor(abi: String?): List<DistroOffer> =
		if (abi == null) emptyList() else OFFERS.filter { abi in it.artifacts }

	/** The archive [offer] serves for [abi], or null when this device's architecture has no such build. */
	fun artifactFor(offer: DistroOffer, abi: String?): DistroArtifact? = abi?.let { offer.artifacts[it] }

	/**
	 * Why [name] cannot be a container, in the words a screen shows, or null when it can.
	 *
	 * Checked before anything is downloaded: a bad name should fail on this screen where it can be corrected, not minutes
	 * later when the extraction reaches the rename.
	 */
	fun problem(name: String): String? =
		if (CONTAINER_NAME.matches(name.trim())) null else DistroStore.nameProblem(name)

	/** Whether [name] is one of the offers' own names — what decides if a row is the curated one or a leftover. */
	fun isOffered(name: String): Boolean = OFFERS.any { it.name == name.trim() }
}
