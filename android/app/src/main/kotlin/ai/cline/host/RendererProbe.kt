package ai.cline.host

/**
 * Asking the page whether it is merely alive, or actually rendering — and decoding the answer.
 *
 * The resume probe in [MainActivity] used to evaluate `document.readyState` alone, which a live JS context
 * answers instantly *even when the app inside it is gone*: a renderer whose React tree was unmounted by an
 * uncaught error, a page whose state hydration died partway, a document stuck blank — all of them answer
 * `complete` with an empty `<div id="root">`, and all of them are the grey screen a person maximizes back
 * into with a big conversation on screen. A big conversation is precisely the page state most likely to end
 * that way: the transcript, its images and the diff views all live in the renderer's heap, and the re-layout
 * a resize back to full screen forces is when a tired heap gives out.
 *
 * So the probe now asks a question the answer cannot fake: what is the document's state, and does the app's
 * root element have anything in it? [SCRIPT] reports both as one `readyState|rootChildCount` string — no
 * dependency on the page's own code, so it reads the truth even from a page whose JavaScript has died.
 * [outcome] turns what [android.webkit.WebView.evaluateJavascript] hands back into a verdict; the round and
 * rebuild policy around it stays in [MainActivity], which owns the WebView.
 *
 * Deliberately pure and file-local the way [WorkspaceLaunch] is: the verdict table is the part worth pinning
 * down with a unit test, and the Android edge that feeds it stays thin.
 */
object RendererProbe {

	/**
	 * One probe, read-only against the DOM: the document's `readyState`, and how many element children the
	 * app's `#root` holds (`-1` when there is no `#root` at all — this is not the page, or the DOM is broken
	 * past recognition). Wrapped so a throwing `document` still answers instead of going silent.
	 *
	 * `childElementCount` rather than `innerHTML.length`: React mounts elements into `#root`, and a mounted
	 * tree always has at least one — while markup a crash left half-written is still markup, and would read
	 * as "rendered" when the screen says otherwise.
	 */
	const val SCRIPT: String =
		"(function () {" +
			"try {" +
			"var root = document.getElementById('root');" +
			"return document.readyState + '|' + (root ? root.childElementCount : -1);" +
			"} catch (error) {" +
			"return 'error|-1';" +
			"}" +
			"})()"

	/** What one probe round concluded about the page. */
	enum class Outcome {
		/** The document finished loading *and* the app has rendered into it. The only healthy answer. */
		RENDERED,

		/** The document finished loading but `#root` holds nothing (or does not exist): the grey screen. */
		EMPTY,

		/** The document has not finished loading yet — too early to judge, worth another round. */
		LOADING,

		/** The page did not answer at all, or answered something unrecognisable: treat the renderer as gone. */
		SILENT,
	}

	/**
	 * Decode one [SCRIPT] answer.
	 *
	 * `evaluateJavascript` hands strings back JSON-encoded, so the raw text arrives quoted
	 * (`"complete|3"`); the quotes are trimmed rather than unescaped because the script's own vocabulary —
	 * three fixed `readyState` names and an integer — cannot contain anything that needs it. Anything
	 * else (no answer, no pipe, a count that is not a number, a `readyState` that is not a real one) is
	 * [Outcome.SILENT]: an answer this app cannot read is not an answer the page can be trusted on.
	 */
	fun outcome(raw: String?): Outcome {
		if (raw == null) {
			return Outcome.SILENT
		}
		val parts = raw.trim('"').split("|", limit = 2)
		if (parts.size != 2) {
			return Outcome.SILENT
		}
		val children = parts[1].toIntOrNull() ?: return Outcome.SILENT
		return when (parts[0]) {
			"complete" -> if (children > 0) Outcome.RENDERED else Outcome.EMPTY
			"loading", "interactive" -> Outcome.LOADING
			else -> Outcome.SILENT
		}
	}
}