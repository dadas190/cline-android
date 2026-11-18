package ai.cline.host

import android.content.Context
import org.json.JSONArray

/**
 * The SSH connections the user has saved.
 *
 * Same storage choice as [WorkspaceStore] and for the same reason: the picker reads this on the main thread before any
 * Javet runtime exists, and the host only writes its own files once it is running. Nothing secret is kept here — see
 * [SshConnection] for why the password is spent at save time on authorizing a device key instead of being stored.
 */
class SshConnectionStore(context: Context) {

	private val prefs = context.applicationContext.getSharedPreferences(NAME, Context.MODE_PRIVATE)

	/** In the order the user added them; the newest goes on top because that is the one they just made. */
	fun all(): List<SshConnection> = readList(prefs.getString(CONNECTIONS_KEY, null))

	fun get(id: String): SshConnection? = all().firstOrNull { it.id == id }

	/** Adds or replaces by id. */
	fun save(connection: SshConnection) {
		val updated = listOf(connection) + all().filterNot { it.id == connection.id }
		prefs.edit().putString(CONNECTIONS_KEY, JSONArray(updated.map { it.toJson() }).toString()).apply()
	}

	/**
	 * Forgets a connection and returns whether anything was removed.
	 *
	 * The device key in Termux is left alone: another saved connection could not share it (keys are named per id), but a
	 * workspace already running against this host would lose its authentication mid-session. `ssh-keygen` output is
	 * cheap, and the user can delete `~/.ssh/cline-<id>` from Termux if they want it gone.
	 */
	fun remove(id: String): Boolean {
		val remaining = all().filterNot { it.id == id }
		if (remaining.size == all().size) {
			return false
		}
		prefs.edit().putString(CONNECTIONS_KEY, JSONArray(remaining.map { it.toJson() }).toString()).apply()
		return true
	}

	private fun readList(json: String?): List<SshConnection> {
		if (json.isNullOrBlank()) {
			return emptyList()
		}
		return try {
			val array = JSONArray(json)
			(0 until array.length()).mapNotNull { SshConnection.fromJson(array.optJSONObject(it)) }
		} catch (error: Exception) {
			android.util.Log.w(TAG, "saved ssh connections are not readable: ${error.message}")
			emptyList()
		}
	}

	companion object {
		private const val NAME = "ssh_connections"
		private const val CONNECTIONS_KEY = "connections"
		private const val TAG = "ClineSshStore"
	}
}
