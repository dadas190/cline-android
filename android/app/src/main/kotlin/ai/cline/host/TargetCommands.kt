package ai.cline.host

import android.content.Intent

/**
 * Where the native screens run a shell command.
 *
 * This is the picker's `Choice` lifted out of that Activity so [FolderPickerActivity] can be told about a target without
 * the two screens copying each other's `when`. The three cases are exactly the kinds a [WorkspaceProfile] can carry, and
 * they map onto [WorkspaceKind.wireName] — one vocabulary for "where do commands run", from the Intent extras down to the
 * profile written to disk.
 */
sealed class WorkspaceTarget {

	/** Termux's own shell: what `com.termux.RUN_COMMAND` gives us with nothing in between. */
	object Termux : WorkspaceTarget()

	/** A proot-distro userspace on this phone, reached through `proot-distro login`. */
	data class Distro(val name: String) : WorkspaceTarget()

	/** A machine reachable over SSH through a saved [SshConnection]. */
	data class Connection(val connection: SshConnection) : WorkspaceTarget()

	companion object {
		const val EXTRA_KIND = "cline.target_kind"
		const val EXTRA_DISTRO = "cline.target_distro"
		const val EXTRA_CONNECTION_ID = "cline.target_connection_id"

		/** Puts the target on an Intent so another screen can rebuild it — see [fromIntent]. */
		fun putOn(intent: Intent, target: WorkspaceTarget): Intent {
			intent.putExtra(EXTRA_KIND, TargetCommands.kind(target).wireName)
			when (target) {
				is Distro -> intent.putExtra(EXTRA_DISTRO, target.name)
				is Connection -> intent.putExtra(EXTRA_CONNECTION_ID, target.connection.id)
				Termux -> Unit
			}
			return intent
		}

		/**
		 * Rebuild the target a screen was opened for.
		 *
		 * Null rather than a fallback to Termux: browsing a distro's filesystem with Termux's shell would list the wrong
		 * tree and hand back a path that does not exist where the user meant, which is worse than the browser refusing to
		 * open. A forgotten SSH connection lands here too — [SshConnectionStore.get] returns null for it.
		 */
		fun fromIntent(intent: Intent?, sshStore: SshConnectionStore): WorkspaceTarget? {
			val kind = intent?.getStringExtra(EXTRA_KIND) ?: return null
			return when (kind) {
				WorkspaceKind.TERMUX.wireName -> Termux
				WorkspaceKind.PROOT.wireName ->
					intent.getStringExtra(EXTRA_DISTRO)?.takeIf { TargetCommands.isDistroName(it) }?.let(::Distro)
				WorkspaceKind.SSH.wireName ->
					sshStore.get(intent.getStringExtra(EXTRA_CONNECTION_ID).orEmpty())?.let(::Connection)
				else -> null
			}
		}
	}
}

/**
 * Every shell command the native screens send to a workspace target, composed in one place.
 *
 * These scripts mirror `android/host/src/exec/target-transport.ts`, which does the same wrapping for the runtime: the
 * picker probes a home directory and creates the project folder, the browser lists and makes folders (through
 * [FileCommands]'s listing and [createDirectory] here), and later the agent reads and writes files in that same folder.
 * If the two drifted — say the browser forgot `proot-distro login` — browsing would show Termux's tree while the
 * workspace lives inside the guest, and the path handed back would fail every tool call with "cannot enter workspace".
 *
 * Three constraints carried over from that file:
 *  1. **Nothing runs on the far side but a shell plus coreutils.** No helper binary; the scripts are plain POSIX so they
 *     travel as text through `proot-distro login … sh -c` and `ssh … '<script>'`.
 *  2. **Everything the user typed is data.** Paths, distro names and hosts are quoted (and distro names matched against
 *     an allow-pattern) before they reach a command line.
 *  3. **No bashisms.** A remote login shell can be dash, and `proot-distro login` hands the script to `sh`.
 */
object TargetCommands {

	/** Printed instead of a listing when the requested path is not a directory. */
	const val NOT_A_DIRECTORY = "CLINE_NOT_A_DIRECTORY"

	/** proot-distro's name grammar, matching `DISTRO_NAME` in `host/src/exec/target-transport.ts`. */
	private val DISTRO_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

	fun isDistroName(value: String): Boolean = DISTRO_NAME.matches(value)

	/** What to call this target in a sentence the user reads. */
	fun label(target: WorkspaceTarget): String =
		when (target) {
			is WorkspaceTarget.Termux -> "Termux"
			is WorkspaceTarget.Distro -> target.name
			is WorkspaceTarget.Connection -> target.connection.destination()
		}

	/** The kind a [WorkspaceProfile] records for this target. */
	fun kind(target: WorkspaceTarget): WorkspaceKind =
		when (target) {
			is WorkspaceTarget.Termux -> WorkspaceKind.TERMUX
			is WorkspaceTarget.Distro -> WorkspaceKind.PROOT
			is WorkspaceTarget.Connection -> WorkspaceKind.SSH
		}

	/**
	 * Hand [script] to a POSIX shell where [target]'s files live.
	 *
	 * An SSH target gets the bare `sh -c '<script>'` and nothing else: the connection is executed in-process by
	 * [NativeSsh], which already knows host, user, port and key, so there is no `ssh` command line to build here. That
	 * also means the far side runs `sh` rather than whatever the account's login shell is — the same rule the runtime
	 * transport follows in `host/src/exec/target-transport.ts`.
	 */
	fun wrap(target: WorkspaceTarget, script: String): String =
		when (target) {
			is WorkspaceTarget.Termux -> script
			is WorkspaceTarget.Distro -> "proot-distro login " + shq(target.name) + " -- sh -c " + shq(script)
			is WorkspaceTarget.Connection -> "sh -c " + shq(script)
		}

	/** Ask the target for its home directory; `pwd` runs there because both ssh and `proot-distro login` start in it. */
	fun homeProbe(target: WorkspaceTarget): String = wrap(target, "pwd")

	/** Create the workspace folder on the target and prove it can be entered. */
	fun ensureFolder(target: WorkspaceTarget, root: String): String =
		wrap(target, "mkdir -p ${shq(root)} && cd ${shq(root)} && pwd")

	/**
	 * Create one directory inside [parent].
	 *
	 * Refuses an existing name instead of succeeding quietly: the browser re-lists after this returns, and a "created"
	 * that was really a no-op would leave the user believing they had made a folder that was already there for some other
	 * reason. Exit 17 is arbitrary but distinct — Termux reports whatever the script exits with.
	 */
	fun createDirectory(target: WorkspaceTarget, parent: String, name: String): String {
		val full = joinPath(parent, name)
		val script =
			listOf(
				"p=${shq(full)}",
				"if [ -e \"\$p\" ]; then printf 'already there\\n'; exit 17; fi",
				"mkdir -p \"\$p\"",
			).joinToString("\n")
		return wrap(target, script)
	}

	/** Join a directory and one of its children without doubling the slash. */
	fun joinPath(parent: String, child: String): String {
		val leaf = child.trim().trim('/')
		val base = parent.trimEnd('/')
		return if (base.isEmpty()) "/$leaf" else "$base/$leaf"
	}

	/** The parent of an absolute path; "/" is its own parent so callers can stop on equality. */
	fun parentPath(path: String): String {
		val trimmed = path.trimEnd('/')
		if (trimmed.length <= 1) {
			return "/"
		}
		return trimmed.substringBeforeLast('/').ifEmpty { "/" }
	}
}

