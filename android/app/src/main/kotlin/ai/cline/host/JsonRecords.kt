package ai.cline.host

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * The read half of the two SharedPreferences stores, in one place.
 *
 * [WorkspaceStore] and [SshConnectionStore] hold JSON in prefs and must survive whatever ends up in there: a
 * hand-edit, a value written half-way by a process that was killed, a file an older build meant differently. The policy
 * is the same in both and belongs to neither — a list that will not parse reads as empty, a record that will not parse
 * is dropped, and either way one warning line goes to Logcat. The picker reads these on the main thread before any
 * runtime exists, so "throw and let the screen crash" was never an option; stating the policy once, here, is what lets
 * the tests pin it without a Context.
 */
internal object JsonRecords {

	/** Parse a JSON array of records, dropping the ones [parse] refuses. Null or blank reads as an empty list. */
	fun <T> list(json: String?, tag: String, what: String, parse: (JSONObject?) -> T?): List<T> {
		if (json.isNullOrBlank()) {
			return emptyList()
		}
		return try {
			val array = JSONArray(json)
			(0 until array.length()).mapNotNull { parse(array.optJSONObject(it)) }
		} catch (error: Exception) {
			Log.w(tag, "$what are not readable: ${error.message}")
			emptyList()
		}
	}

	/** Parse one record. Null or blank reads as null. */
	fun <T> single(json: String?, tag: String, what: String, parse: (JSONObject?) -> T?): T? {
		if (json.isNullOrBlank()) {
			return null
		}
		return try {
			parse(JSONObject(json))
		} catch (error: Exception) {
			Log.w(tag, "$what is not readable: ${error.message}")
			null
		}
	}
}