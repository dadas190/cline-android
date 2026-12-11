package ai.cline.host

import android.content.Context

/**
 * Whether a workspace that is already stored can still be run, and what [MainActivity] should do when Android creates it.
 *
 * Both questions live in one file because they are the same question asked twice: "is there somewhere Cline can actually
 * run commands right now?". The app used to answer it only for SSH — a profile whose saved connection had been forgotten
 * went back to the picker, while a distro profile booted unconditionally. Delete a distro under "Manage Linux distros"
 * and that stored profile still looked valid: the app opened straight into a chat where every command failed, with
 * nothing on screen explaining why. So the cheap local facts now decide it before the host is built, not after.
 *
 * Deliberately pure: [problem] and [WorkspaceLaunch.decide] take plain booleans so they can be unit-tested without an
 * Activity, a Context or a filesystem. [problemFor] is the thin Android edge that reads those facts.
 */
object WorkspaceReadiness {

	/**
	 * What this phone's own storage says about the things a stored profile depends on.
	 *
	 * [sshConnectionSaved] only means anything for an SSH profile: whether the [SshConnection] the profile was built from
	 * is still in [SshConnectionStore]. [distroInstalled] only means anything for a distro profile: whether its rootfs is
	 * still under `filesDir/proot/containers`. Both are cheap local reads — never a command against a target.
	 */
	data class Facts(
		val distroInstalled: Boolean = true,
		val sshConnectionSaved: Boolean = true,
	)

	/** Why [profile] cannot be booted, or null when it can. Null is "nothing here says it is broken", not "it works". */
	fun problem(profile: WorkspaceProfile?, facts: Facts): String? {
		if (profile == null) {
			return "No workspace has been chosen yet, so there is nowhere to run commands."
		}
		return when (profile.kind) {
			WorkspaceKind.PROOT -> {
				val distro = profile.prootDistro
				when {
					distro.isNullOrBlank() ->
						"\"${profile.name}\" names no distro, so there is nothing to run commands in. Choose another " +
							"workspace, or pick one under “Manage Linux distros”."
					!facts.distroInstalled ->
						"The distro \"${profile.name}\" is not installed on this phone any more, so this workspace cannot " +
							"start. Install it again under “Manage Linux distros”, or choose another workspace."
					else -> null
				}
			}
			WorkspaceKind.SSH ->
				// The profile carries its own copy of host/port/user, so it can outlive the connection it came from. That
				// copy is enough to build a command and not enough to authenticate: every call would die on a key this
				// app no longer has. A profile with no connection id was hand-written and has no key of its own to lose —
				// leave it alone.
				if (profile.sshConnectionId.isNullOrBlank() || facts.sshConnectionSaved) {
					null
				} else {
					"The SSH connection \"${profile.name}\" was this workspace's, and it has been forgotten. " +
						"Save it again under \"Manage SSH connections\", or choose another workspace."
				}
		}
	}

	/** [problem] with the facts read from this phone: two cheap lookups, and never a command against a target. */
	fun problemFor(context: Context, profile: WorkspaceProfile?): String? = problem(profile, facts(context, profile))

	/** Read [Facts] for [profile]. Only the profile's own kind pays for its lookup. */
	fun facts(context: Context, profile: WorkspaceProfile?): Facts {
		val connectionId = profile?.sshConnectionId
		return Facts(
			distroInstalled =
				profile?.prootDistro
					?.takeIf { it.isNotBlank() }
					?.let { DistroStore(context).rootfs(it) != null }
					?: true,
			sshConnectionSaved =
				connectionId.isNullOrBlank() || SshConnectionStore(context).get(connectionId.orEmpty()) != null,
		)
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

