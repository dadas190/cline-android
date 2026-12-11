package ai.cline.host

import org.json.JSONObject

/**
 * Where commands run, chosen once by the user in [WorkspaceSelectorActivity].
 *
 * The wire names are not ours to invent: they are `TargetDescriptor.kind` in
 * `android/host/src/exec/target-transport.ts`, which is what turns this choice into a shell command. A name that does
 * not match there silently becomes "no transport" and every tool call fails.
 */
enum class WorkspaceKind(val wireName: String, val label: String, val hint: String) {
	PROOT(
		"proot",
		"A Linux distro on this phone",
		"Commands run inside a distro this app runs itself (proot) — `node`, `git` and whatever you install are the " +
			"guest's. Nothing else needs to be installed on the phone.",
	),
	SSH(
		"ssh",
		"A remote machine over SSH",
		"Commands run on another machine over an SSH connection saved in this app, authenticated with the device key " +
			"it generated. Nothing has to be installed anywhere but the server.",
	)
}

/**
 * One workspace choice. [workspaceRoot] is always the path *the target* sees: a guest path like `/root/code` inside a
 * distro, or a path on the remote machine for SSH.
 *
 * Deliberately absent: anything secret. An SSH passphrase or private key would have to live in this app's storage; the
 * SSH target instead relies on the connection saved in [SshConnectionStore], whose key this app generated and keeps in
 * app-private storage.
 */
data class WorkspaceProfile(
	val id: String,
	val name: String,
	val kind: WorkspaceKind,
	val workspaceRoot: String,
	val prootDistro: String? = null,
	val prootUser: String? = null,
	val sshHost: String? = null,
	val sshPort: Int? = null,
	val sshUser: String? = null,
	/**
	 * The [SshConnection] in [SshConnectionStore] this profile was built from.
	 *
	 * Kept alongside the copied host/port/user because those three are what the host's transport needs, while this is
	 * what tells [MainActivity] the connection has since been forgotten — a workspace pointing at a deleted connection
	 * should go back to the picker rather than boot and fail every command.
	 */
	val sshConnectionId: String? = null,
) {
	/** Why this profile cannot be used yet, or null when it is ready to save. */
	fun problem(): String? {
		if (!workspaceRoot.startsWith("/")) {
			return "The workspace path must be absolute — it is the directory commands start in on the target."
		}
		return when (kind) {
			WorkspaceKind.PROOT ->
				if (prootDistro.isNullOrBlank() || !DISTRO_NAME.matches(prootDistro)) {
					"Name the distro this workspace runs in (letters, digits, dot, dash or underscore), and install it " +
						"under “Manage Linux distros” first."
				} else {
					null
				}
			WorkspaceKind.SSH ->
				if (sshHost.isNullOrBlank() || !SSH_HOST.matches(sshHost)) {
					"Enter the SSH host as an address or a name. A user or port goes in their own fields."
				} else if (sshPort != null && (sshPort < 1 || sshPort > 65535)) {
					"The SSH port must be between 1 and 65535."
				} else {
					null
				}
		}
	}

	fun toJson(): JSONObject =
		JSONObject().apply {
			put("id", id)
			put("name", name)
			put("kind", kind.wireName)
			put("workspaceRoot", workspaceRoot)
			if (!prootDistro.isNullOrBlank()) put("prootDistro", prootDistro)
			if (!prootUser.isNullOrBlank()) put("prootUser", prootUser)
			if (!sshHost.isNullOrBlank()) {
				put("ssh", JSONObject().apply {
					put("host", sshHost)
					if (sshPort != null && sshPort > 0) put("port", sshPort)
					if (!sshUser.isNullOrBlank()) put("user", sshUser)
				})
			}
			// Outside the `ssh` block on purpose: that one is the shape `TargetDescriptor` parses, and this is ours.
			if (!sshConnectionId.isNullOrBlank()) put("sshConnectionId", sshConnectionId)
		}

	/** The one-line summary the app shows after the choice is made. */
	fun summary(): String =
		when (kind) {
			WorkspaceKind.PROOT -> "${prootDistro ?: "distro"} · $workspaceRoot"
			WorkspaceKind.SSH -> "${sshUser?.plus("@") ?: ""}${sshHost ?: "remote"} · $workspaceRoot"
		}

	companion object {
		/** Same shape the host validates with, in `exec/target-transport.ts`. */
		private val DISTRO_NAME = Regex("^[A-Za-z0-9._-]{1,64}$")
		private val SSH_HOST = Regex("^[A-Za-z0-9._-]{1,253}$")

		/**
		 * Read a stored profile, migrating the kinds this app no longer has.
		 *
		 * A stored workspace is a *choice*, not a config file: someone who picked a distro meant to work in that distro,
		 * and the delivery under it changed in Phase 2 of the in-app-proot plan (Termux's `proot-distro login` → this
		 * app's own proot). So `termux-proot` becomes [WorkspaceKind.PROOT] with the same distro name and the same
		 * workspace root, and a bare `termux` — a workspace that *was* Termux's shell, with no distro of its own — has
		 * no honest translation and comes back null, which sends the app to the picker instead of booting a host whose
		 * every command would fail. Both old wire names keep validating here so the migration can read them even after
		 * the enum stopped carrying them.
		 *
		 * Lenient on purpose beyond that: a file edited by hand or written by an older build must not brick the app.
		 * Null only when nothing usable is there.
		 */
		fun fromJson(json: JSONObject?): WorkspaceProfile? {
			if (json == null) {
				return null
			}
			val wireKind = json.optString("kind")
			val migrated =
				when (wireKind) {
					"termux-proot" -> WorkspaceKind.PROOT
					// A distro name the in-app runtime cannot host (an old `installed-rootfs` name is fine; one with a
					// space is not) is better dropped than migrated into a profile that cannot run.
					"termux" -> return null
					else -> WorkspaceKind.values().firstOrNull { it.wireName == wireKind } ?: return null
				}
			val root = json.optString("workspaceRoot").ifBlank { return null }
			val ssh = json.optJSONObject("ssh")
			return WorkspaceProfile(
				id = json.optString("id").ifBlank { "workspace-${migrated.wireName}" },
				name = json.optString("name").ifBlank { migrated.label },
				kind = migrated,
				workspaceRoot = root,
				prootDistro = json.optString("prootDistro").ifBlank { null },
				prootUser = json.optString("prootUser").ifBlank { null },
				sshHost = ssh?.optString("host")?.ifBlank { null },
				sshPort = ssh?.optInt("port", 0)?.takeIf { it > 0 },
				sshUser = ssh?.optString("user")?.ifBlank { null },
				sshConnectionId = json.optString("sshConnectionId").ifBlank { null },
			)
		}
	}
}
