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
	TERMUX(
		"termux",
		"Termux on this phone",
		"Commands run in Termux's own shell. No extra setup beyond Termux itself.",
	),
	PROOT(
		"termux-proot",
		"A Linux distro inside Termux (proot-distro)",
		"Commands run inside the distro, so `node`, `git` and apt-installed tools are the guest's. The project stays on the phone, under a path the distro sees.",
	),
	SSH(
		"ssh",
		"A remote machine over SSH",
		"Commands run on another machine through Termux's `ssh`. Authentication uses the keys and hosts already in Termux's ~/.ssh — this app never stores a key.",
	)
}

/**
 * One workspace choice. [workspaceRoot] is always the path *the target* sees: Termux's `/data/data/com.termux/...` for
 * [WorkspaceKind.TERMUX], a guest path like `/root/code` inside a distro, or a path on the remote machine for SSH.
 *
 * Deliberately absent: anything secret. An SSH passphrase or private key would have to live in this app's storage and
 * be handed to a shell on every command; instead the connection relies on Termux's own `~/.ssh/config`, agent and keys,
 * which is both safer and what people already have configured.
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
			WorkspaceKind.TERMUX -> null
			WorkspaceKind.PROOT ->
				if (prootDistro.isNullOrBlank() || !DISTRO_NAME.matches(prootDistro)) {
					"Enter the distro name as `proot-distro list` shows it (letters, digits, dot, dash or underscore)."
				} else {
					null
				}
			WorkspaceKind.SSH ->
				if (sshHost.isNullOrBlank() || !SSH_HOST.matches(sshHost)) {
					"Enter the SSH host as an address or a name from Termux's ~/.ssh/config. A user or port goes in their own fields."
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
			WorkspaceKind.TERMUX -> "Termux · $workspaceRoot"
			WorkspaceKind.PROOT -> "${prootDistro ?: "distro"} · $workspaceRoot"
			WorkspaceKind.SSH -> "${sshUser?.plus("@") ?: ""}${sshHost ?: "remote"} · $workspaceRoot"
		}

	companion object {
		/** Same shape the host validates with, in `exec/target-transport.ts`. */
		private val DISTRO_NAME = Regex("^[A-Za-z0-9._-]{1,64}$")
		private val SSH_HOST = Regex("^[A-Za-z0-9._-]{1,253}$")

		/** Lenient on purpose: a file edited by hand or written by an older build must not brick the app. Null only when nothing usable is there. */
		fun fromJson(json: JSONObject?): WorkspaceProfile? {
			if (json == null) {
				return null
			}
			val kind = WorkspaceKind.values().firstOrNull { it.wireName == json.optString("kind") } ?: return null
			val root = json.optString("workspaceRoot").ifBlank { return null }
			val ssh = json.optJSONObject("ssh")
			return WorkspaceProfile(
				id = json.optString("id").ifBlank { "workspace-${kind.wireName}" },
				name = json.optString("name").ifBlank { kind.label },
				kind = kind,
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
