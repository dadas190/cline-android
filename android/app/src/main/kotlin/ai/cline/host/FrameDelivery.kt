package ai.cline.host

import org.json.JSONObject

/**
 * The `evaluateJavascript` scripts that deliver one host frame to the page.
 *
 * A full-transcript snapshot is tens of megabytes — the session that killed the app on 12-25 serialized a
 * 4019-row transcript into one 26,151,294-character frame — and quoting that into a single
 * `window.__clineDeliverFrame(…)` script allocates the escaped copy (~54M characters, 108 MB as UTF-16)
 * plus the template's own StringBuilder on top of the frame: two hundred-something MB in a 256 MB heap
 * that is already holding the store. Both ~108 MB allocations failed, and the fatal one took the process
 * down inside `MainActivity.deliverFrame` — twice in thirteen seconds, because the restart re-delivered
 * the same registration snapshot into the same wall.
 *
 * Chunking splits the frame before quoting, so no script holds more than [CHUNK_CHARS] characters plus
 * the quoting overhead (`JSONObject.quote` at worst doubles a chunk — every `"` and `\` gains a backslash,
 * and these frames are dense in both: the transcript rides inside a nested `stateJson`). The page
 * accumulates the chunks in `window.__clineFrameBuffer` and is handed exactly the string a single delivery
 * would have given it. `evaluateJavascript` runs scripts in the order they were posted to the same WebView,
 * and a whole sequence is built inside one main-thread call, so no other frame can land between chunks.
 *
 * A document swap mid-sequence loses the accumulator: the final script tolerates a missing buffer, the
 * page's `__clineDeliverFrame` (injected by the document-start script) tolerates anything that reaches it,
 * and the resume repair (`verifyPageCaughtUp` → hard resync) re-delivers the snapshot — a late frame, not
 * a broken page.
 */
object FrameDelivery {

	/**
	 * Characters per chunk. 512 Ki keeps the largest intermediate allocation of one script — the quoted
	 * chunk, the script string, the substring copy — at a few MB each, which is what has to fit a heap that
	 * is already nearly full; a 26M-character frame becomes ~50 scripts, which is nothing against
	 * evaluateJavascript's queue.
	 */
	const val CHUNK_CHARS = 512 * 1024

	/** First script of a chunked delivery: clears any accumulator an interrupted sequence left behind. */
	internal const val RESET_SCRIPT = "window.__clineFrameBuffer = [];"

	/**
	 * Last script of a chunked delivery: joins the chunks, hands the page the one string, and releases the
	 * accumulator. The buffer guard covers a document that swapped mid-sequence; the hook check covers the
	 * window before the document-start script has installed `__clineDeliverFrame`.
	 */
	internal const val DELIVER_SCRIPT =
		"(function(){var b=window.__clineFrameBuffer;" +
			"if(!b||typeof window.__clineDeliverFrame!==\"function\")return;" +
			"window.__clineDeliverFrame(b.join(\"\"));window.__clineFrameBuffer=null;})()"

	/**
	 * The scripts to run, in order, to deliver [json]: the one script every small frame has always had while
	 * it fits in [CHUNK_CHARS], and a reset, one push per chunk and the join-and-deliver otherwise.
	 */
	fun scripts(json: String): List<String> {
		if (json.length <= CHUNK_CHARS) {
			return listOf("window.__clineDeliverFrame(${JSONObject.quote(json)});")
		}
		val parts = chunks(json)
		val scripts = ArrayList<String>(parts.size + 2)
		scripts.add(RESET_SCRIPT)
		for (chunk in parts) {
			scripts.add("window.__clineFrameBuffer.push(${JSONObject.quote(chunk)});")
		}
		scripts.add(DELIVER_SCRIPT)
		return scripts
	}

	/**
	 * [json] sliced for [scripts]: at most [CHUNK_CHARS] characters per slice, and a slice boundary never
	 * splits a surrogate pair — an emoji landing exactly on the cut moves whole into the next slice, so no
	 * script carries a lone half and the page's join is plain concatenation. Concatenating the result always
	 * reproduces [json].
	 */
	fun chunks(json: String): List<String> {
		val chunks = ArrayList<String>(json.length / CHUNK_CHARS + 1)
		var start = 0
		while (start < json.length) {
			var end = minOf(start + CHUNK_CHARS, json.length)
			if (end < json.length && Character.isLowSurrogate(json[end])) {
				end--
			}
			chunks.add(json.substring(start, end))
			start = end
		}
		return chunks
	}
}