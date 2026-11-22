package ai.cline.host

/**
 * One image offered on the distro screen: what gets installed, what to call it, and the one line that says why you would
 * pick it over the others.
 *
 * [tag] is deliberately qualitative rather than a byte count — sizes change with every image push, and a stale "48 MB"
 * reads as a promise. "smallest" and "largest" stay true across tags.
 */
data class DistroSuggestion(val image: String, val label: String, val tag: String)

/**
 * The install half of [DistroManagerActivity] as data: what is offered, whether a choice is usable, and the exact command
 * that choice produces.
 *
 * Pulled out of the Activity for two reasons. The first is the one that matters: this file decides what reaches a shell,
 * and quoting and validation were previously only exercisable by tapping through a screen on an emulator. The second is the
 * flow itself — nothing may be copied before a distro has actually been chosen. The old screen prefilled the image field
 * with `ubuntu:24.04` and put a copy button under it, so one tap on entry handed over the largest download on the list
 * without anyone selecting anything. Here that state is not representable: [commandFor] answers null until an image is both
 * present and valid, and the screen has no copy control to show when it does.
 */
object DistroInstallModel {

	/**
	 * Images that exist for this device's architecture, smallest first so the cheap option is the one on the thumb.
	 *
	 * Anything typed into the advanced field goes to proot-distro unchanged, including a private registry reference or a
	 * rootfs archive — these four are suggestions, not a whitelist.
	 */
	val SUGGESTIONS = listOf(
		DistroSuggestion("alpine:latest", "Alpine Linux", "smallest · tens of MB"),
		DistroSuggestion("debian:stable", "Debian", "mid-sized · what most guides assume"),
		DistroSuggestion("ubuntu:24.04", "Ubuntu", "large · hundreds of MB"),
		DistroSuggestion("opensuse/leap:15.6", "openSUSE Leap", "mid-sized · enterprise defaults"),
	)

	/** proot-distro's own rule for container names, enforced here so a bad name fails before a download starts. */
	val CONTAINER_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

	/** Image references and rootfs URLs: no spaces, no shell metacharacters. Values are quoted regardless. */
	val IMAGE = Regex("^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")

	/**
	 * Why this selection cannot be installed, in the words the screen shows, or null when it can.
	 *
	 * Checked before anything is copied: a bad image reference should fail on this screen where it can be corrected, not
	 * three minutes later in a Termux scrollback someone has to read.
	 */
	fun problem(image: String, containerName: String): String? {
		val trimmed = image.trim()
		if (trimmed.isEmpty()) {
			return "Choose a distro above first — Cline will not pick one for you."
		}
		if (!IMAGE.matches(trimmed)) {
			return "That is not something proot-distro can install. Use an image reference like ubuntu:24.04, " +
				"ghcr.io/org/image:tag, or a URL to a rootfs archive — no spaces."
		}
		val name = containerName.trim()
		if (name.isNotEmpty() && !CONTAINER_NAME.matches(name)) {
			return "A container name must start with a letter or digit, and then contain only letters, digits, dot, " +
				"dash and underscore."
		}
		return null
	}

	/**
	 * The line proot-distro needs, quoted the way [TermuxRunCommandClient] would run it — or null while the selection is
	 * unusable.
	 *
	 * One value feeds both the preview on screen and the clipboard, so what a person reads before tapping *Copy* is
	 * byte-for-byte what they paste. `null` rather than an exception: "nothing chosen yet" is the screen's normal first
	 * state, not an error.
	 */
	fun commandFor(image: String, containerName: String): String? {
		if (problem(image, containerName) != null) {
			return null
		}
		val name = containerName.trim()
		return buildString {
			append("proot-distro install ")
			if (name.isNotEmpty()) {
				append("-n ").append(TermuxRunCommandClient.shq(name)).append(' ')
			}
			append(TermuxRunCommandClient.shq(image.trim()))
		}
	}

	/** Whether [image] is one of the four offered rows — what decides if the advanced field is "editing a suggestion". */
	fun isSuggested(image: String): Boolean = SUGGESTIONS.any { it.image == image.trim() }
}
