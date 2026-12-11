package ai.cline.host

/**
 * How loudly a chip speaks, mirroring the two tiers the picker has always had.
 *
 * [BLOCKER] is red and means work cannot start on this phone at all; [NOTICE] is muted and means one option is short of
 * something while the rest of the screen works. Nothing in between: collapsing the two would make "no distro installed
 * yet" look as urgent as "this phone cannot run a distro" — and the second is the one that needs a decision.
 */
enum class IssueTone { BLOCKER, NOTICE }

/**
 * One thing standing between this phone and a workspace, split into what is always visible and what is behind a tap.
 *
 * [summary] is the chip's single line and has to survive being ellipsised at ~30 characters; everything else — the full
 * sentence, the buttons — belongs in the detail sheet it opens. Both halves live in one value so they cannot drift: a
 * screen cannot render a blocker with no way out, because its sheet is built from this same row.
 */
data class PickerIssue(
	/** Stable identity, so a re-render does not treat the same problem as a new one. */
	val id: String,
	val summary: String,
	val title: String,
	val body: String,
	val tone: IssueTone,
	val fixes: List<Fix> = emptyList(),
)

/** What a detail sheet's button does. Every case opens the screen that can actually fix the thing it names. */
enum class Fix(val label: String) {
	/** Install a distro — the only way to get a phone workspace, now that installs happen in this app. */
	OPEN_DISTRO_MANAGER("Install a distro"),

	/** Re-authorize a key, or add the host again. */
	OPEN_SSH_MANAGER("Manage SSH connections"),
}

/**
 * Which chips the workspace picker shows, and what each one says.
 *
 * Pure — no Context, no views — because the tiering rules below are the part that has been wrong before and were only
 * checkable on a device while they lived inside `renderRequirements`. The README's warning-tier table is the contract
 * these tests pin: what gets an explanation, what stays quiet, and in which order.
 *
 * There is far less to say than there used to be. Commands used to need four gates outside this app (Termux installed,
 * a runtime permission, opened once, `allow-external-apps`), each with its own card and its own paste-able fix; now a
 * phone workspace needs exactly two things this app can check itself — a distro is installed, and this device's ABI has
 * a proot build in the APK. Both answers are synchronous, so there is no "still looking" state to hide chips for.
 */
object PickerStatus {

	/**
	 * The chips to show, most blocking first.
	 *
	 * The rules that are easy to get wrong, each learned from a report:
	 *
	 *  - **No distro installed is a notice, not a blocker.** It is the normal first state of a fresh install, and the
	 *    group's own "+ Manage Linux distros" action is right there under it — a red chip would bury the SSH rows that
	 *    work today.
	 *  - **A phone that cannot run a distro at all is a blocker**, because nothing the user can tap will fix it: the APK
	 *    carries no proot build for this ABI. It says so plainly rather than offering a button that cannot help, and it
	 *    comes on its own — a distro that could not be installed and a host that rejects the key are both beside the point
	 *    once the ceiling is the device.
	 *  - **Broken hosts are notices**, shown only once commands actually run.
	 */
	fun issues(
		prootSupported: Boolean,
		distroCount: Int,
		brokenHosts: List<String>,
	): List<PickerIssue> {
		if (!prootSupported) {
			return listOf(
				PickerIssue(
					id = "proot:abi",
					summary = "This phone cannot run a distro",
					title = "This device cannot run a Linux distro",
					body =
						"Cline runs distros with its own proot binary, and this build of the app carries one only for " +
							"arm64-v8a and x86_64. This device reports something else, so a distro workspace cannot start " +
							"here — an SSH workspace can, and needs nothing installed on the phone.",
					tone = IssueTone.BLOCKER,
				),
			)
		}
		val issues = mutableListOf<PickerIssue>()
		if (distroCount == 0) {
			issues.add(
				PickerIssue(
					id = "distro:none",
					summary = "No distro installed yet",
					title = "No distro installed yet",
					body =
						"A distro is a small Linux system Cline installs into its own storage and runs commands inside — " +
							"it is where `node`, `git` and a package manager live for phone workspaces. Install one under " +
							"“Manage Linux distros”; it takes a minute and nothing else has to be set up.",
					tone = IssueTone.NOTICE,
					fixes = listOf(Fix.OPEN_DISTRO_MANAGER),
				),
			)
		}
		if (brokenHosts.isNotEmpty()) {
			issues.add(
				PickerIssue(
					id = "ssh-key:${brokenHosts.joinToString(",")}",
					summary = if (brokenHosts.size == 1) {
						"1 server rejects this phone's key"
					} else {
						"${brokenHosts.size} servers reject this phone's key"
					},
					title = if (brokenHosts.size == 1) {
						"One SSH connection cannot be used"
					} else {
						"${brokenHosts.size} SSH connections cannot be used"
					},
					body =
						brokenHosts.joinToString(" ") +
							" did not accept this phone's key. Open “Manage SSH connections” and enter the password " +
							"once to authorize it — or copy that screen's public key line into the server's authorized_keys.",
					tone = IssueTone.NOTICE,
					fixes = listOf(Fix.OPEN_SSH_MANAGER),
				),
			)
		}
		return issues
	}
}