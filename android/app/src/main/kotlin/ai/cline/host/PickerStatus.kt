package ai.cline.host

/**
 * How loudly a chip speaks, mirroring the two tiers the picker has always had.
 *
 * [BLOCKER] is red and means phone work cannot start; [NOTICE] is muted and means one option is short of something while
 * the rest of the screen works. Nothing in between: the old cards used `ERROR` for a Termux that would not run and `MUTED`
 * for everything optional, and collapsing the two would make "proot-distro is missing" look as urgent as "Termux refuses
 * commands" — which is how people uninstall a working install.
 */
enum class IssueTone { BLOCKER, NOTICE }

/**
 * One thing standing between this phone and a workspace, split into what is always visible and what is behind a tap.
 *
 * [summary] is the chip's single line and has to survive being ellipsised at ~30 characters; everything else — the full
 * sentence, the command to paste, the buttons — belongs in the detail sheet it opens. Both halves live in one value so they
 * cannot drift: a screen cannot render a blocker with no way out, because its sheet is built from this same row.
 */
data class PickerIssue(
	/** Stable identity, so a re-render does not treat the same problem as a new one. */
	val id: String,
	val summary: String,
	val title: String,
	val body: String,
	val tone: IssueTone,
	/** The command to show in a copyable block, when the fix is "run this in Termux". */
	val command: String? = null,
	val fixes: List<Fix> = emptyList(),
)

/**
 * Which chips the workspace picker shows, and what each one says.
 *
 * Pure — no Context, no views, no PackageManager — because the tiering rules below are the part that has been wrong before
 * and were only checkable on a device while they lived inside `renderRequirements`. The README's warning-tier table is the
 * contract these tests pin: what gets an explanation, what stays quiet, and in which order.
 */
object PickerStatus {

	/**
	 * The chips to show, most blocking first, and at most one required-tier issue.
	 *
	 * The rules that are easy to get wrong, each learned from a report:
	 *
	 *  - **While the probe is in flight, nothing.** The rows are already dimmed and the header spins; a chip for an answer
	 *    that has not arrived becomes a warning that retracts itself.
	 *  - **A Termux that is simply absent gets no chip.** That is the first screen every fresh device sees, and a card about
	 *    an app the visitor has not decided to want buries the SSH rows that do work. The picker's one-line tip covers it.
	 *  - **One required issue at a time.** A missing Termux makes proot-distro unanswerable, so listing both sends someone
	 *    chasing an install command that cannot work until the first thing is fixed.
	 *  - **Optional packages and broken hosts are notices**, shown only once commands actually run.
	 */
	fun issues(
		blocker: TermuxBlocker,
		checking: Boolean,
		environment: Requirements.Environment,
		brokenHosts: List<String>,
		detail: String = "",
	): List<PickerIssue> {
		if (checking) {
			return emptyList()
		}
		if (blocker == TermuxBlocker.NONE) {
			return optionalIssues(environment, brokenHosts)
		}
		if (blocker == TermuxBlocker.NOT_INSTALLED) {
			return emptyList()
		}
		val summary = when (blocker) {
			TermuxBlocker.PERMISSION -> "Termux permission not granted"
			TermuxBlocker.PERMISSION_UNAVAILABLE -> "This Termux is too old for Cline"
			TermuxBlocker.NEVER_OPENED -> "Open Termux once to finish setup"
			TermuxBlocker.EXTERNAL_APPS -> "Termux blocks commands from other apps"
			TermuxBlocker.UNRESPONSIVE -> "Termux is not answering"
			TermuxBlocker.UNKNOWN -> "Termux could not run a command"
			TermuxBlocker.NONE, TermuxBlocker.NOT_INSTALLED -> ""
		}
		return listOf(
			PickerIssue(
				id = "termux:${blocker.name}",
				summary = summary,
				title = if (blocker == TermuxBlocker.PERMISSION_UNAVAILABLE) {
					"This Termux is too old for Cline"
				} else {
					"Termux is not ready"
				},
				// `Requirements.message` already carries the command to paste and the "run it there, come back here" round
				// trip, so the sheet does not restate it.
				body = Requirements.message(blocker, detail),
				tone = IssueTone.BLOCKER,
				command = blockerCommand(blocker),
				fixes = Requirements.fixes(blocker),
			),
		)
	}

	/**
	 * The command a blocker's sheet should show, or null when the fix is not a command.
	 *
	 * Only [TermuxBlocker.EXTERNAL_APPS] is fixed by pasting a line; for the rest a code block would be decoration beside
	 * buttons that already do the work — a permission dialog, Termux's page, an uninstall.
	 */
	private fun blockerCommand(blocker: TermuxBlocker): String? =
		if (blocker == TermuxBlocker.EXTERNAL_APPS) Requirements.EXTERNAL_APPS_COMMAND else null

	private fun optionalIssues(
		environment: Requirements.Environment,
		brokenHosts: List<String>,
	): List<PickerIssue> {
		val issues = mutableListOf<PickerIssue>()
		for (pkg in TermuxPackage.entries) {
			if (!environment.has(pkg)) {
				issues.add(
					PickerIssue(
						id = "package:${pkg.command}",
						summary = "${pkg.label} is not installed",
						title = "${pkg.label} is not installed",
						body = Requirements.missingPackageMessage(pkg),
						tone = IssueTone.NOTICE,
						command = pkg.installCommand,
						fixes = listOf(Fix.COPY_COMMAND),
					),
				)
			}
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
