/**
 * Splitting oversized frames at the source.
 *
 * A full-transcript snapshot can be tens of megabytes — the session that crashed the app on 12-25 and
 * again on 12-26 serialized a 4019-row transcript into one 26,151,294-character frame — and whatever
 * crosses `bridge.postToWebView` becomes a Java String in the app process (26M characters = 52 MB on a
 * 256 MB heap that is already holding the store). Chunking here, where the frame still lives as a V8
 * string, means the Java heap never sees the big one at all: `slice` on a V8 string is a cheap view,
 * and the page's injected script (MainActivity's DOCUMENT_START_SCRIPT, `__clineReassembleChunk`)
 * rebuilds the pieces and dispatches the assembled document exactly as if it had arrived whole.
 *
 * The Kotlin side's own chunking (`FrameDelivery`) stays as a backstop for anything that still arrives
 * oversized; this is the fix that scales with the session instead of the heap.
 */

/** A frame string this size or below crosses as-is. */
export const FRAME_CHUNK_THRESHOLD = 256 * 1024;

/**
 * Characters of frame per piece. Each wrapper stays far below Kotlin's own chunk bound (512K chars)
 * even at worst-case escaping — a piece that is all quotes doubles — so the page receives every
 * wrapper on the single-script path.
 */
export const FRAME_CHUNK_PIECE = 128 * 1024;

/** Wire type for the pieces; the injected script intercepts it before dispatch. */
export const FRAME_CHUNK_TYPE = "cline_frame_chunk";

let sequence = 0;

/**
 * When [json] exceeds [FRAME_CHUNK_THRESHOLD], splits it into [FRAME_CHUNK_PIECE]-character pieces and
 * posts each as a serialized wrapper frame; returns true. When the frame fits, returns false and
 * [json] is posted by the caller.
 *
 * Pieces are raw substrings, so one can end mid-surrogate-pair — that round-trips fine, because
 * `JSON.stringify` escapes the lone half (ES2019 well-formed stringify) and the page joins the pieces
 * before parsing. Ids are unique per call, so two interleaved sequences cannot corrupt each other.
 */
export function chunkFrameForBridge(json: string, post: (wrapper: string) => void): boolean {
	if (json.length <= FRAME_CHUNK_THRESHOLD) {
		return false;
	}
	const id = `fc-${++sequence}-${Date.now()}`;
	const count = Math.ceil(json.length / FRAME_CHUNK_PIECE);
	for (let index = 0; index < count; index++) {
		const piece = json.slice(index * FRAME_CHUNK_PIECE, (index + 1) * FRAME_CHUNK_PIECE);
		post(
			JSON.stringify({
				type: FRAME_CHUNK_TYPE,
				id,
				index,
				count,
				data: piece,
			}),
		);
	}
	return true;
}