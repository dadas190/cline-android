package ai.cline.host

/**
 * What asking Docker Hub for images produced.
 *
 * Three states rather than a list plus a boolean, because the screen has to say different things in each: a found list gets
 * tiles, nothing-found gets "Docker Hub has nothing for that" (which is an *answer*, not a failure — a typo'd term is the
 * common case), and a failed search gets the tool's own sentence, which is the only thing that can distinguish "no network"
 * from "proot-distro is too old to have a `search` command".
 */
sealed interface DistroSearchOutcome {
	/** Images worth offering, in Docker Hub's own order. [atLimit] means more exist and the term should be narrowed. */
	data class Found(val images: List<String>, val atLimit: Boolean) : DistroSearchOutcome

	/** The search worked and nothing matched. */
	data class NoMatches(val query: String) : DistroSearchOutcome

	/** Nothing could be offered, with the reason a person can act on. */
	data class Failed(val message: String) : DistroSearchOutcome
}

/**
 * The Docker Hub search behind [DistroManagerActivity]'s search box, as data.
 *
 * `proot-distro search` is the tool's own discovery command — its documentation says any listed name can be handed straight
 * to install — so this screen is a face on it rather than a private catalogue that can drift. Two things are deliberate:
 *
 *  - **`--quiet`.** The human-readable form is a column table whose description column truncates with an ellipsis, and on a
 *    terminal too narrow for the columns it stops being a table at all. `-q` prints exactly one repository name per line and
 *    suppresses the trailing info line, which is the only output that can be parsed without guessing. The cost is that no
 *    description comes back; a name like `postgres` or `archlinux` carries enough to choose from, and the tile says where it
 *    came from.
 *  - **Nothing runs on its own.** A search only reads. Installing still goes through [DistroInstallModel.commandFor] and the
 *    copy-and-open-Termux handover, so this adds discovery without adding a path that could start a download.
 */
object DistroSearchModel {

	/**
	 * How many names to ask for. Docker Hub ranks by popularity and relevance, so the head of the list is the useful part,
	 * and every one of these becomes a tile in a scroll view on a phone screen.
	 */
	const val REQUEST_LIMIT = 20

	/** Longer than this is not a search term but a paste, and Hub's own matching gets strange with it. */
	const val MAX_QUERY_LENGTH = 64

	/**
	 * Shorter than [TermuxUiRunner.DEFAULT_TIMEOUT_MS] on purpose: this is a network call the user is watching, and Termux
	 * answers one command at a time — a search that hangs for half a minute holds up the distro list behind it.
	 */
	const val SEARCH_TIMEOUT_MS = 20_000L

	/** bash's "command not found". The one failure identifiable from data rather than by matching the tool's wording. */
	private const val EXIT_COMMAND_NOT_FOUND = 127

	/** Why no search can start, in the words the screen shows, or null when [query] is usable. */
	fun problem(query: String): String? {
		val trimmed = query.trim()
		if (trimmed.isEmpty()) {
			return "Type what you are after — rust, postgres, archlinux."
		}
		if (trimmed.length > MAX_QUERY_LENGTH) {
			return "Keep the search under $MAX_QUERY_LENGTH characters — one word finds more than a sentence."
		}
		// A newline would end the command line and start another one, and control characters make the tool's own output
		// unreadable. Quoting covers them anyway; refusing here keeps a pasted paragraph off the shell.
		if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) {
			return "A search term cannot contain newlines or control characters."
		}
		return null
	}
	/**
	 * The read-only command that asks Docker Hub for names, or null when [problem] says the query is unusable.
	 *
	 * `--` ends option parsing, so a term that starts with a dash searches for a dash rather than becoming a flag, and the
	 * term itself goes through the same shell quoting as every other value this app sends to Termux.
	 */
	fun commandFor(query: String): String? {
		if (problem(query) != null) {
			return null
		}
		return "proot-distro search --quiet --limit $REQUEST_LIMIT -- ${TermuxRunCommandClient.shq(query.trim())}"
	}

	/**
	 * Turn what Termux answered into one of the three states.
	 *
	 * Primitives rather than [TermuxUiRunner.Output] so this is exercisable without an Android context — the same reason
	 * [DistroInstallModel] exists.
	 */
	fun classify(
		query: String,
		stdout: String,
		stderr: String,
		exitCode: Int?,
		failure: String?,
	): DistroSearchOutcome {
		if (failure != null) {
			return DistroSearchOutcome.Failed("The search did not start: $failure")
		}
		if (exitCode == EXIT_COMMAND_NOT_FOUND) {
			return DistroSearchOutcome.Failed(
				"Termux does not have proot-distro installed, so there is nothing to search. Open Termux and run " +
					"pkg install -y proot-distro, then come back.",
			)
		}
		if (exitCode != 0) {
			val detail = stderr.trim().ifBlank { stdout.trim() }
			val why = detail.ifBlank { "the command exited ${exitCode ?: "without a code"}" }
			return DistroSearchOutcome.Failed("Could not search Docker Hub — it needs a network connection.\n\n$why")
		}
		val images = parse(stdout)
		if (images.isEmpty()) {
			return DistroSearchOutcome.NoMatches(query.trim())
		}
		return DistroSearchOutcome.Found(images, atLimit = images.size >= REQUEST_LIMIT)
	}

	/**
	 * The repository names in the command's stdout.
	 *
	 * `-q` should leave nothing but names, so anything that is not a valid image reference is dropped rather than offered:
	 * these strings are what [DistroInstallModel.commandFor] will put into a shell command later, and they arrive from a
	 * network service this app does not control. Lines with spaces go for the same reason plus a practical one — a stray info
	 * line ("Showing 3 of 291103 matches.") can never be a repository name.
	 */
	fun parse(stdout: String): List<String> =
		stdout.lineSequence()
			.map { it.trim() }
			.filter { !it.contains(' ') && DistroInstallModel.IMAGE.matches(it) }
			.distinct()
			.take(REQUEST_LIMIT)
			.toList()

	/** What a result list looks like once operating systems are told apart from everything else. */
	data class SearchSplit(val distributions: List<String>, val others: List<String>) {
		val total: Int
			get() = distributions.size + others.size
	}

	/**
	 * Split a result list into operating systems and the rest, keeping Docker Hub's order inside both.
	 *
	 * This is the answer to "why does searching `rust` offer me twenty things that are not distros": Hub ranks by
	 * popularity, so an application image with the word in it outranks the OS nobody thought to name after it. The split is
	 * a grouping rather than a deletion — [DistroManagerActivity] puts the rest one tap below — because a wrong call here
	 * would otherwise cost someone the exact image they came for.
	 */
	fun split(images: List<String>): SearchSplit =
		SearchSplit(
			distributions = images.filter { looksLikeDistribution(it) },
			others = images.filterNot { looksLikeDistribution(it) },
		)

	/**
	 * Whether a Hub result is a Linux distribution rather than an application image.
	 *
	 * Docker Hub cannot answer this: its search has no operating-system facet (every container image reports `os=linux`,
	 * including nginx), and `proot-distro search` exposes no filter flag — only `--limit` and `--quiet`. So the comparison is
	 * made against names the tool itself vouches for, read off a device running proot-distro 5.10.3:
	 *
	 *  - `install --help` closes with a **RECOMMENDED IMAGES** list of distribution image references;
	 *  - the v4 line that preceded the Python rewrite shipped rootfs tarballs for fifteen named distributions
	 *    (adelie, alpine, archlinux, artix, chimera, debian, deepin, fedora, manjaro, openkylin, opensuse, pardus,
	 *    rockylinux, ubuntu, void), which is the closest thing to an official set of "distros proot-distro is built around".
	 *
	 * A short list of well-known OS base images (CentOS, AlmaLinux, Oracle Linux, Clear Linux, Kali, Gentoo, …) rides along,
	 * since people search for them by name and they are distributions whatever the tool's help happens to say.
	 *
	 * **Matching is exact, per repository — never by namespace.** That was measured rather than assumed: querying live Hub for
	 * `suse` and `gentoo` returns `opensuse/portus`, `opensuse/clair`, `opensuse/python` and `gentoo/portage`, `gentoo/python`,
	 * and `rockylinux` answers with `rockylinux/rocky-toolbox`. A distribution's Docker organisation publishes its tooling
	 * alongside its root filesystems, so "under the opensuse org" says nothing about being an operating system. The exact list
	 * costs nothing here because every image the tool recommends is reachable by its full name — `opensuse/leap`,
	 * `gentoo/stage3`, `archlinux/archlinux` are all spelled out above.
	 *
	 * A repository that is not on the list is not rejected, only filed lower: see [split].
	 */
	fun looksLikeDistribution(image: String): Boolean = repositoryOf(image) in DISTRIBUTION_IMAGES

	/**
	 * The repository a reference points at: lower-cased, without its tag or digest, and without Docker's `library/` prefix.
	 *
	 * The tag is what makes `ubuntu:24.04` and `ubuntu:14.04` different strings while both are Ubuntu; the digest likewise.
	 * A port in a registry host (`localhost:5000/foo`) must survive, so a colon only ends the reference when nothing after it
	 * is a path separator.
	 */
	private fun repositoryOf(image: String): String {
		val withoutDigest = image.trim().lowercase().substringBefore('@')
		val colon = withoutDigest.lastIndexOf(':')
		val base = if (colon >= 0 && !withoutDigest.substring(colon).contains('/')) {
			withoutDigest.substring(0, colon)
		} else {
			withoutDigest
		}
		return when {
			base.startsWith("docker.io/library/") -> base.removePrefix("docker.io/library/")
			base.startsWith("library/") -> base.removePrefix("library/")
			else -> base
		}
	}

	/**
	 * The exact repositories this screen will call a distribution — see [looksLikeDistribution] for where each block comes
	 * from and why nothing matches by namespace.
	 */
	private val DISTRIBUTION_IMAGES = setOf(
		// `proot-distro install --help` → RECOMMENDED IMAGES (5.10.3).
		"alpine",
		"archlinux/archlinux",
		"danhunsaker/archlinuxarm",
		"chimeralinux/chimera",
		"debian",
		"fedora",
		"gentoo/stage3",
		"manjarolinux/base",
		"nixos/nix",
		"opensuse/leap",
		"opensuse/tumbleweed",
		"rockylinux/rockylinux",
		"aclemons/slackware",
		"termux/termux-docker",
		"arfshl/trisquel",
		"ubuntu",
		"ghcr.io/void-linux/void-musl",
		// The aliases proot-distro 4.x shipped rootfs tarballs for.
		"adelie",
		"artix",
		"chimera",
		"deepin",
		"manjaro",
		"openkylin",
		"pardus",
		"void",
		// Official base images of distributions people search for by name.
		"almalinux",
		"almalinux/almalinux",
		"archlinux",
		"centos",
		"centos/centos",
		"clear-linux-os",
		"devuan",
		"gentoo",
		"kalilinux/kali-rolling",
		"nixos",
		"opensuse",
		"oraclelinux",
		"rockylinux",
		"slackware",
	)
}

