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
 * Chunking splits the frame before quoting, so no single script holds more than [CHUNK_CHARS] characters
 * plus the quoting overhead (`JSONObject.quote` at worst doubles a chunk — every `"` and `\` gains a
 * backslash, and these frames are dense in both: the transcript rides inside a nested `stateJson`). The
 * first chunked fix still died on 12-26, one level down: it built every chunk and every quoted script
 * into a list before delivering any of them, and that list — ~100 MB for this frame — was the heap's
 * last headroom (255/256 MB live, 36 KB freeable, a 1 MB slice refusing to allocate). Delivery is
 * streamed instead ([forEachScript]): one script built, emitted, left to die, the next one built — the
 * peak on top of the frame is a few MB. The page accumulates the chunks in `window.__clineFrameBuffer`
 * and is handed exactly the string a single delivery would have given it; `evaluateJavascript` runs
 * scripts in the order they were posted to the same WebView, and a whole sequence is emitted inside one
 * main-thread call, so no other frame can land between chunks.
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
	 * Emits the scripts that deliver [json], in order: the one script every small frame has always had
	 * while it fits in [CHUNK_CHARS], and a reset, one push per chunk from [chunks] and the
	 * join-and-deliver otherwise. Each script is emitted the moment it is built and before the next is
	 * built — consumers must not accumulate them, because that accumulation is the failure this shape
	 * exists to prevent (logcat 12-26: a list of the whole frame's scripts OOM'd a heap already holding
	 * the 26M-char frame).
	 */
	fun forEachScript(json: String, emit: (String) -> Unit) {
		if (json.length <= CHUNK_CHARS) {
			emit("window.__clineDeliverFrame(${JSONObject.quote(json)});")
			return
		}
		emit(RESET_SCRIPT)
		for (chunk in chunks(json)) {
			emit("window.__clineFrameBuffer.push(${JSONObject.quote(chunk)});")
		}
		emit(DELIVER_SCRIPT)
	}

	/**
	 * [json] sliced for delivery: at most [CHUNK_CHARS] characters per slice, and a slice boundary never
	 * splits a surrogate pair — an emoji landing exactly on the cut moves whole into the next slice, so no
	 * script carries a lone half and the page's join is plain concatenation. Lazy by design: slices exist
	 * one at a time as the consumer asks for them, and concatenating them always reproduces [json].
	 */
	fun chunks(json: String): Sequence<String> = sequence {
		var start = 0
		while (start < json.length) {
			var end = minOf(start + CHUNK_CHARS, json.length)
			if (end < json.length && Character.isLowSurrogate(json[end])) {
				end--
			}
			yield(json.substring(start, end))
			start = end
		}
	}
}