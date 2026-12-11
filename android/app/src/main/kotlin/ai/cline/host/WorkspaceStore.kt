package ai.cline.host

import android.content.Context
import org.json.JSONArray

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
	fun active(): WorkspaceProfile? =
		JsonRecords.single(prefs.getString(ACTIVE_KEY, null), TAG, "stored workspace", WorkspaceProfile::fromJson)

	fun saveActive(profile: WorkspaceProfile) {
		val editor = prefs.edit().putString(ACTIVE_KEY, profile.toJson().toString())
		// Recents are remembered so the picker opens on what was used rather than on a blank form after the third
		// round trip between a distro and a remote box.
		editor.putString(RECENTS_KEY, recents(profile).toString())
		editor.apply()
	}

	/** Most recent first, deduplicated by id, capped so the picker does not grow without bound. */
	fun recents(): List<WorkspaceProfile> =
		JsonRecords.list(prefs.getString(RECENTS_KEY, null), TAG, "stored recents", WorkspaceProfile::fromJson)

	private fun recents(newest: WorkspaceProfile): JSONArray {
		val merged = mutableListOf(newest)
		merged.addAll(recents().filterNot { it.id == newest.id })
		return JSONArray().apply { merged.take(MAX_RECENTS).forEach { put(it.toJson()) } }
	}

	companion object {
		private const val NAME = "workspaces"
		private const val ACTIVE_KEY = "active"
		private const val RECENTS_KEY = "recents"
		private const val MAX_RECENTS = 5
		private const val TAG = "ClineWorkspace"
	}
}
