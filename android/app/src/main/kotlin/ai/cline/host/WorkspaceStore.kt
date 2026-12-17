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

	/**
	 * The project folder the workspace with [id] most recently used, or null the first time that workspace is chosen.
	 *
	 * Per-workspace memory for the picker: rows are keyed by the same deterministic ids a saved profile carries (see
	 * [profileIdFor]), so switching to another workspace and back reopens each on the folder it last used instead of a
	 * fresh suggestion over it — which is what used to erase the pick. The workspace in use is checked first, it being
	 * the truth of what is running, then the recents, most recent first.
	 */
	fun lastRootFor(id: String): String? = rememberedRoot(listOfNotNull(active()) + recents(), id)

	companion object {
		private const val NAME = "workspaces"
		private const val ACTIVE_KEY = "active"
		private const val RECENTS_KEY = "recents"
		private const val MAX_RECENTS = 5
		private const val TAG = "ClineWorkspace"

		/**
		 * The id a row for [choice] saves under.
		 *
		 * Deterministic per target — the same row always saves under the same id — which is what lets the recents
		 * remember a project folder per workspace, and what the picker looks a used row up by when it is tapped.
		 */
		internal fun profileIdFor(choice: WorkspaceTarget): String = when (choice) {
			WorkspaceTarget.Termux -> "workspace-termux"
			is WorkspaceTarget.Distro -> "workspace-proot-${choice.name}"
			is WorkspaceTarget.Connection -> "workspace-ssh-${choice.connection.id}"
		}

		/** The pure half of [lastRootFor], so the precedence and the absolute-path rule test without a Context. */
		internal fun rememberedRoot(saved: List<WorkspaceProfile>, id: String): String? =
			saved.firstOrNull { it.id == id }?.workspaceRoot?.takeIf { it.startsWith("/") }
	}
}
