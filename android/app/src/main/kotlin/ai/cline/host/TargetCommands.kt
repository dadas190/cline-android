package ai.cline.host

import android.content.Intent

/**
 * Where the native screens run a shell command.
 *
 * This is the picker's `Choice` lifted out of that Activity so [FolderPickerActivity] can be told about a target without
 * the two screens copying each other's `when`. The cases are exactly the kinds a [WorkspaceProfile] can carry, and they
 * map onto [WorkspaceKind.wireName] — one vocabulary for "where do commands run", from the Intent extras down to the
 * profile written to disk.
 */
sealed class WorkspaceTarget {

	/** A distro rootfs this app owns, run by its own proot binary ([ProotRuntime] + [LocalProotCommandClient]). */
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
			}
			return intent
		}

		/**
		 * Rebuild the target a screen was opened for.
		 *
		 * Null rather than a fallback: browsing the wrong tree and handing back a path that does not exist where the
		 * user meant is worse than the browser refusing to open. A forgotten SSH connection lands here too —
		 * [SshConnectionStore.get] returns null for it — and so does a target written by a build before the in-app
		 * runtime existed, which this screen can no longer honestly reach.
		 */
		fun fromIntent(intent: Intent?, sshStore: SshConnectionStore): WorkspaceTarget? {
			val kind = intent?.getStringExtra(EXTRA_KIND) ?: return null
			return when (kind) {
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
 * picker probes a home directory and creates the project folder, the browser lists directories and makes new ones, and
 * the agent reads and writes files in that same folder. If the two drifted — say the browser forgot to enter the distro
 * — browsing would show the app's own sandbox while the workspace lives in the guest, and the path handed back would
 * fail every tool call with "cannot enter workspace".
 *
 * Three constraints carried over from that file:
 *  1. **Nothing runs on the far side but a shell plus coreutils.** No helper binary; the scripts are plain POSIX, and
 *     both targets hand them to a `sh -c` — the in-app distro's [LocalProotCommandClient] runs it under proot's own
 *     `sh`, and [NativeSsh] runs it on an exec channel where the account's login shell could be fish.
 *  2. **Everything the user typed is data.** Paths, distro names and hosts are quoted (and distro names matched against
 *     an allow-pattern) before they reach a command line.
 *  3. **No bashisms.** A remote login shell can be dash, and BusyBox `ash` is what a minirootfs has.
 */
object TargetCommands {

	/** Printed instead of a listing when no existing directory could be found at or above the requested path. */
	const val NOT_A_DIRECTORY = "CLINE_NOT_A_DIRECTORY"

	/** Prefix of the line that reports the directory actually listed, when the request had to walk up to it. */
	const val RESOLVED_PREFIX = "CLINE_DIR "

	/** The in-app runtime's name grammar, matching `DISTRO_NAME` in `host/src/exec/target-transport.ts`. */
	private val DISTRO_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

	fun isDistroName(value: String): Boolean = DISTRO_NAME.matches(value)

	/** What to call this target in a sentence the user reads. */
	fun label(target: WorkspaceTarget): String =
		when (target) {
			is WorkspaceTarget.Distro -> target.name
			is WorkspaceTarget.Connection -> target.connection.destination()
		}

	/** The kind a [WorkspaceProfile] records for this target. */
	fun kind(target: WorkspaceTarget): WorkspaceKind =
		when (target) {
			is WorkspaceTarget.Distro -> WorkspaceKind.PROOT
			is WorkspaceTarget.Connection -> WorkspaceKind.SSH
		}

	/**
	 * Hand [script] to a POSIX shell where [target]'s files live.
	 *
	 * A distro gets the bare script: [LocalProotCommandClient] owns the proot invocation and its `sh -c` boundary, so
	 * wrapping here would ask the guest for `proot-distro`, which is not installed in it. An SSH target gets the same
	 * bare `sh -c '<script>'`: the connection is executed in-process by [NativeSsh], which already knows host, user,
	 * port and key, so there is no `ssh` command line to build — and the far side runs `sh` rather than whatever the
	 * account's login shell is, the same rule the runtime transport follows in
	 * `host/src/exec/target-transport.ts`.
	 */
	fun wrap(target: WorkspaceTarget, script: String): String =
		when (target) {
			is WorkspaceTarget.Distro -> script
			is WorkspaceTarget.Connection -> "sh -c " + shq(script)
		}

	/** Ask the target for its home directory; `pwd` runs there because both proot and ssh start in it. */
	fun homeProbe(target: WorkspaceTarget): String = wrap(target, "pwd")

	/** Create the workspace folder on the target and prove it can be entered. */
	fun ensureFolder(target: WorkspaceTarget, root: String): String =
		wrap(target, "mkdir -p ${shq(root)} && cd ${shq(root)} && pwd")

	/**
	 * List the directories inside [path], one name per line.
	 *
	 * The path is walked upward until a directory exists, and the directory actually listed is reported on its own
	 * [RESOLVED_PREFIX] line: the picker suggests `<home>/cline-workspace` before it has been created, and "that folder
	 * does not exist" is a dead end in a browser whose whole job is to find one. Walking costs nothing when the path is
	 * already there, and doing it shell-side keeps the round trip to one command — over SSH each attempt would be its own
	 * connection.
	 *
	 * Directories only, since this picks where to work; `[ -d ]` follows symlinks, so a linked project directory is
	 * offered like any other. A name containing a newline cannot survive a line protocol — accepted, because the
	 * alternative (NUL-delimited output) would make the script unreadable for the sake of a name no workspace uses.
	 */
	fun listDirectories(target: WorkspaceTarget, path: String, showHidden: Boolean): String {
		// `"$p"/*` stays literal in an empty directory and `[ -d ]` then skips it; with hidden entries on, `"$p"/.*`
		// always matches at least "." and "..", which the case below drops.
		val globs = if (showHidden) "\"\$p\"/.* \"\$p\"/*" else "\"\$p\"/*"
		val script =
			listOf(
				"p=${shq(path)}",
				"walked=0",
				"while [ ! -d \"\$p\" ]; do",
				"  walked=1",
				"  if [ \"\$p\" = / ]; then break; fi",
				"  p=\${p%/*}",
				"  if [ -z \"\$p\" ]; then p=/; fi",
				"done",
				"if [ ! -d \"\$p\" ]; then printf '%s\\n' $NOT_A_DIRECTORY; exit 0; fi",
				"if [ \"\$walked\" = 1 ]; then printf '%s%s\\n' '$RESOLVED_PREFIX' \"\$p\"; fi",
				"for f in $globs; do",
				"  n=\${f##*/}",
				"  case \"\$n\" in .|..) continue ;; esac",
				"  if [ -d \"\$f\" ]; then printf '%s\\n' \"\$n\"; fi",
				"done",
			).joinToString("\n")
		return wrap(target, script)
	}

	/**
	 * Create one directory inside [parent].
	 *
	 * Refuses an existing name instead of succeeding quietly: the browser re-lists after this returns, and a "created"
	 * that was really a no-op would leave the user believing they had made a folder that was already there for some other
	 * reason. Exit 17 is arbitrary but distinct — the channel reports whatever the script exits with.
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

