package ai.cline.host

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The workspace the user picked, and the ones picked before it.
 *
 * SharedPreferences rather than the JSON state files the host keeps under `filesDir/host`: this has to be readable on
 * the main thread *before* a Javet runtime exists — the first launch shows the picker instead of booting the engine —
 * and the host only writes its own files once it is running. Nothing secret belongs in here either; see
 * [WorkspaceProfile] for why SSH credentials are not part of the profile.
 */
class WorkspaceStore(context: Context) {

	private val prefs = context.applicationContext.getSharedPreferences(NAME, Context.MODE_PRIVATE)

	/** The workspace to boot with, or null when the user has never chosen one. */
	fun active(): WorkspaceProfile? = read(prefs.getString(ACTIVE_KEY, null))

	fun saveActive(profile: WorkspaceProfile) {
		val editor = prefs.edit().putString(ACTIVE_KEY, profile.toJson().toString())
		// Recents are remembered so the picker opens on what was used rather than on a blank form after the third
		// round trip between a distro and a remote box.
		editor.putString(RECENTS_KEY, recents(profile).toString())
		editor.apply()
	}

	/** Most recent first, deduplicated by id, capped so the picker does not grow without bound. */
	fun recents(): List<WorkspaceProfile> = readList(prefs.getString(RECENTS_KEY, null))

	private fun recents(newest: WorkspaceProfile): JSONArray {
		val merged = mutableListOf(newest)
		merged.addAll(recents().filterNot { it.id == newest.id })
		return JSONArray().apply { merged.take(MAX_RECENTS).forEach { put(it.toJson()) } }
	}

	private fun read(json: String?): WorkspaceProfile? {
		if (json.isNullOrBlank()) {
			return null
		}
		return try {
			WorkspaceProfile.fromJson(JSONObject(json))
		} catch (error: Exception) {
			// A hand-edited or half-written file must not loop the app back into the picker with no explanation.
			android.util.Log.w(TAG, "stored workspace is not readable: ${error.message}")
			null
		}
	}

	private fun readList(json: String?): List<WorkspaceProfile> {
		if (json.isNullOrBlank()) {
			return emptyList()
		}
		return try {
			val array = JSONArray(json)
			(0 until array.length()).mapNotNull { WorkspaceProfile.fromJson(array.optJSONObject(it)) }
		} catch (error: Exception) {
			android.util.Log.w(TAG, "stored recents are not readable: ${error.message}")
			emptyList()
		}
	}

	companion object {
		private const val NAME = "workspaces"
		private const val ACTIVE_KEY = "active"
		private const val RECENTS_KEY = "recents"
		private const val MAX_RECENTS = 5
		private const val TAG = "ClineWorkspace"
	}
}
