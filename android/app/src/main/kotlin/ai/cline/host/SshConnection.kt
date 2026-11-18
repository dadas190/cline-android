package ai.cline.host

import org.json.JSONObject

/**
 * One saved SSH connection: a machine Cline can run on, remembered so the user does not retype it.
 *
 * No password field, deliberately. A password that has to survive an app restart would sit in this app's storage and be
 * handed to a shell on every single command. Instead [SshConnectionsActivity] uses the password once, at save time, to
 * authorize a device key in Termux (`~/.ssh/cline-<id>`), and every later connection authenticates with that key. The
 * secret then lives where SSH secrets belong — inside Termux, mode 600, next to the client that uses it — and removing
 * the connection here does not leave a password behind.
 *
 * [host], [port] and [user] are copied into the active [WorkspaceProfile] at pick time because the host's
 * `TargetDescriptor` (`android/host/src/exec/target-transport.ts`) reads those three; [id] is also carried so a deleted
 * connection can invalidate the workspace that pointed at it.
 */
data class SshConnection(
	val id: String,
	val name: String,
	val host: String,
	val port: Int = DEFAULT_SSH_PORT,
	val user: String,
) {
	/** The file name (relative to Termux's `$HOME/.ssh`) of this connection's device key. */
	val keyFileName: String get() = "cline-$id"

	/** What the picker and the manager list show: `dev-box`, then how it is reached. */
	fun destination(): String = "$user@$host" + if (port == DEFAULT_SSH_PORT) "" else ":$port"

	/** Why this cannot be saved, or null when it can. Checked before anything touches the network. */
	fun problem(): String? = when {
		name.isBlank() -> "Give the connection a name so you can recognise it in the list."
		!HOST.matches(host) ->
			"The host must be an address like 192.168.1.20 or example.com, or a name from Termux's ~/.ssh/config."
		port !in 1..65535 -> "The port must be between 1 and 65535."
		!USER.matches(user) -> "The SSH user may contain only letters, digits, dot, dash and underscore."
		else -> null
	}

	fun toJson(): JSONObject =
		JSONObject().apply {
			put("id", id)
			put("name", name)
			put("host", host)
			put("port", port)
			put("user", user)
		}

	companion object {
		const val DEFAULT_SSH_PORT = 22

		/**
		 * Deliberately narrower than what SSH accepts. These values go into a shell command inside Termux, so anything
		 * outside this set is rejected rather than quoted-and-hoped-for; `shq` still wraps every interpolation.
		 */
		private val HOST = Regex("^[A-Za-z0-9._-]{1,253}$")
		private val USER = Regex("^[A-Za-z0-9._-]{1,64}$")

		/** Lenient: a hand-edited store must not take the app down, it just drops the unreadable entry. */
		fun fromJson(json: JSONObject?): SshConnection? {
			if (json == null) {
				return null
			}
			val host = json.optString("host").ifBlank { return null }
			val user = json.optString("user").ifBlank { return null }
			if (!HOST.matches(host) || !USER.matches(user)) {
				return null
			}
			return SshConnection(
				id = json.optString("id").ifBlank { return null },
				name = json.optString("name").ifBlank { host },
				host = host,
				port = json.optInt("port", DEFAULT_SSH_PORT).takeIf { it in 1..65535 } ?: DEFAULT_SSH_PORT,
				user = user,
			)
		}
	}
}
