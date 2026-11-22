package ai.cline.host

import android.content.Context
import android.content.pm.PackageManager

/**
 * Whether a workspace that is already stored can still be run, and what [MainActivity] should do when Android creates it.
 *
 * Both questions live in one file because they are the same question asked twice: "is there somewhere Cline can actually
 * run commands right now?". The app used to answer it only for SSH — a profile whose saved connection had been forgotten
 * went back to the picker, while a Termux or distro profile booted unconditionally. Uninstall Termux and that stored
 * profile still looked valid: the app opened straight into a chat where every command failed, with nothing on screen
 * explaining why. So the cheap Android facts now decide it before the host is built, not after.
 *
 * Deliberately pure: [problem] and [WorkspaceLaunch.decide] take plain booleans so they can be unit-tested without an
 * Activity, a Context or a PackageManager. [problemFor] is the thin Android edge that reads those facts.
 */
object WorkspaceReadiness {

	/**
	 * What Android says about the things a stored profile depends on.
	 *
	 * [sshConnectionSaved] only means anything for an SSH profile: whether the [SshConnection] the profile was built from
	 * is still in [SshConnectionStore]. Everything else a profile needs — Termux, and inside it a distro — is covered by
	 * [termuxInstalled] plus what the host reports when it boots.
	 */
	data class Facts(
		val termuxInstalled: Boolean,
		val sshConnectionSaved: Boolean = true,
	)

	/** Why [profile] cannot be booted, or null when it can. Null is "nothing here says it is broken", not "it works". */
	fun problem(profile: WorkspaceProfile?, facts: Facts): String? {
		if (profile == null) {
			return "No workspace has been chosen yet, so there is nowhere to run commands."
		}
		return when (profile.kind) {
			// Termux is the whole execution path for both of these: its RUN_COMMAND service runs the command, and for a
			// distro `proot-distro login` is what Termux runs. With the package gone there is nothing to ask.
			WorkspaceKind.TERMUX, WorkspaceKind.PROOT ->
				if (facts.termuxInstalled) {
					null
				} else if (profile.kind == WorkspaceKind.PROOT) {
					"Termux is not installed — or has been switched off — and \"${profile.name}\" runs inside it, so this " +
						"workspace cannot start. Install or enable Termux, or choose another workspace."
				} else {
					"Termux is not installed — or has been switched off — and this workspace runs its commands through it. " +
						"Install or enable Termux, or choose another workspace."
				}
			WorkspaceKind.SSH ->
				// The profile carries its own copy of host/port/user, so it can outlive the connection it came from. That
				// copy is enough to build a command line and not enough to authenticate: every call would die on a key
				// this app no longer has. A profile with no connection id predates the id (or was hand-written) and uses
				// Termux's own ~/.ssh, which this app cannot inspect — leave it alone.
				if (profile.sshConnectionId.isNullOrBlank() || facts.sshConnectionSaved) {
					null
				} else {
					"The SSH connection \"${profile.name}\" was this workspace's, and it has been forgotten. " +
						"Save it again under \"Manage SSH connections\", or choose another workspace."
				}
		}
	}

	/** [problem] with the facts read from Android: three cheap lookups, and never a command against Termux. */
	fun problemFor(context: Context, profile: WorkspaceProfile?): String? = problem(profile, facts(context, profile))

	/** Read [Facts] for [profile]. Only an SSH profile pays for the connection-store read. */
	fun facts(context: Context, profile: WorkspaceProfile?): Facts {
		val connectionId = profile?.sshConnectionId
		return Facts(
			termuxInstalled = termuxInstalled(context.packageManager),
			sshConnectionSaved =
				connectionId.isNullOrBlank() || SshConnectionStore(context).get(connectionId.orEmpty()) != null,
		)
	}

	/**
	 * Whether `com.termux` is there to run commands.
	 *
	 * `enabled`, not merely "the package resolves": a Termux the user switched off still answers `getPackageInfo` exactly
	 * like an installed one — which is why `pm disable-user` does not simulate an uninstall for the picker's own checks —
	 * but it will not take a `RUN_COMMAND`, so for this decision it is gone. Named to match
	 * [TermuxRunCommandClient.isTermuxInstalled] rather than duplicating that call through a client that would also
	 * register itself as the app's screen client just to ask a question Android answers for free.
	 */
	fun termuxInstalled(packageManager: PackageManager): Boolean = try {
		packageManager.getApplicationInfo(TermuxRunCommandClient.TERMUX_PACKAGE, 0).enabled
	} catch (error: PackageManager.NameNotFoundException) {
		false
	}
}

/** What [MainActivity] does when Android creates it: ask for a workspace, or boot the host against one. */
sealed class LaunchGate {

	/** Show [WorkspaceSelectorActivity] first. [reason] explains why on that screen; null means an ordinary launch. */
	data class AskWorkspace(val reason: String?) : LaunchGate()

	/** Boot straight into Cline with [profile]. [reason] is for the log line, not the user. */
	data class BootWorkspace(val profile: WorkspaceProfile, val reason: String) : LaunchGate()
}

/**
 * The rule [MainActivity] follows at create time.
 *
 * **A launch asks where to work.** Cline used to open straight into the last workspace and show the picker only when
 * nothing had ever been chosen, which made the choice look like one-time setup rather than what it is: the target every
 * command runs on. Two things went wrong with that — an unusable stored workspace booted anyway (see
 * [WorkspaceReadiness]), and once a workspace was saved there was no way to see or change it except by pressing Back out
 * of the chat. Asking at the start fixes both, and costs one tap on a screen that already opens on the workspace in use.
 *
 * Two cases still boot directly, because making them ask would interrupt something already in progress:
 *
 *  - [answeredByPicker]: this instance exists because the picker just returned a choice and [MainActivity] called
 *    `recreate()` to rebuild the engine around it. Without this the picker would answer itself forever.
 *  - [sessionBootedHere] together with [restored]: a live session being recreated by a configuration change Android does
 *    not deliver in place (a foldable changing size class, say). Both flags are process-scoped, so an app restored after
 *    its process was killed asks again — that is a fresh launch by any definition that matters.
 */
object WorkspaceLaunch {

	fun decide(
		profile: WorkspaceProfile?,
		readinessProblem: String?,
		restored: Boolean,
		answeredByPicker: Boolean,
		sessionBootedHere: Boolean,
	): LaunchGate = when {
		profile == null -> LaunchGate.AskWorkspace("No workspace has been chosen yet, so there is nowhere to run commands.")
		readinessProblem != null -> LaunchGate.AskWorkspace(readinessProblem)
		answeredByPicker -> LaunchGate.BootWorkspace(profile, "the workspace was just chosen")
		restored && sessionBootedHere ->
			LaunchGate.BootWorkspace(profile, "a running session is being restored in this process")
		else -> LaunchGate.AskWorkspace(null)
	}
}

