package ai.cline.host

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The file manager's and viewer's hands: [FileCommands]' scripts, run one after another against a [WorkspaceTarget]
 * by [WorkspaceCommands], until a whole file has moved.
 *
 * The chunk loop lives here rather than in the screens because both ends of it are mechanical — read until the
 * header's total is reached, write until the verify agrees — and because every answer already arrives on the main
 * thread, the loop can chain from there without a second dispatcher. What must *not* happen on the main thread is
 * turning megabytes of base64 into bytes or a bitmap, so the decodes run on this class's single worker and their
 * results are posted back; a thumbnail fetch that stalled the UI would be noticed the first time someone opened a
 * folder of photos.
 *
 * One target at a time, and only because [TermuxUiRunner] refuses overlapping commands: the loops here are
 * sequential by construction, and the screens disable their controls while one is in flight, so the refusal never
 * surfaces. [WorkspaceCommands] itself may be shared with the picker's screens — it owns no per-caller state.
 */
class WorkspaceFileOps(private val commands: WorkspaceCommands) {

	/** One worker, because the decodes are the only background work and a queue of them is exactly the order wanted. */
	private val decoder = Executors.newSingleThreadExecutor { runnable ->
		Thread(runnable, "cline-file-decode").apply { isDaemon = true }
	}

	private val disposed = AtomicBoolean(false)

	/**
	 * What [list] came back with, including the two answers that are not rows. [directoriesOnly] is the folder
	 * picker's listing — the far side skips its file branches, so no size is ever computed for a folder nobody
	 * shows — but the answer shape is the same either way.
	 */
	fun list(
		target: WorkspaceTarget,
		path: String,
		showHidden: Boolean,
		directoriesOnly: Boolean = false,
		onDone: (FileCommands.Listing) -> Unit,
	) {
		if (!commands.ready(target)) {
			onDone(FileCommands.Listing.Failed(TERMUX_NOT_READY_MESSAGE))
			return
		}
		commands.run(target, FileCommands.listScript(target, path, showHidden, directoriesOnly)) { output ->
			if (disposed.get()) {
				return@run
			}
			onDone(
				if (output.ok) {
					FileCommands.parseListing(output.stdout)
				} else {
					FileCommands.Listing.Failed(output.detail().ifBlank { "the listing command failed" })
				},
			)
		}
	}

	/** What [read] came back with: whole bytes, or the reason there are none. */
	sealed class ReadOutcome {
		/** [bytes] is the whole file; [totalBytes] is the size the far side announced, which for a settled file agrees. */
		data class Contents(val bytes: ByteArray, val totalBytes: Long) : ReadOutcome()
		data class TooBig(val sizeBytes: Long) : ReadOutcome()
		object NotAFile : ReadOutcome()
		data class Failed(val message: String) : ReadOutcome()
	}

	/**
	 * Read [path] whole, up to [maxBytes], in [FileCommands.READ_CHUNK_RAW_BYTES] slices.
	 *
	 * [onProgress] fires per chunk with `(bytes so far, announced total)` on the main thread, so a slow SSH read can
	 * show a percentage instead of a spinner that has been lying for ten seconds. A file that shrinks mid-read ends
	 * the loop early with what arrived — the viewer says so rather than presenting a partial file as whole.
	 */
	fun read(
		target: WorkspaceTarget,
		path: String,
		maxBytes: Long,
		onProgress: (doneBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
		onDone: (ReadOutcome) -> Unit,
	) {
		if (!commands.ready(target)) {
			onDone(ReadOutcome.Failed(TERMUX_NOT_READY_MESSAGE))
			return
		}
		val content = StringBuilder()
		// The header can lie about nothing useful, but a loop that trusts it completely could spin forever on a
		// target that answers the same first chunk twice; the chunk budget is the loop's real ceiling.
		val maxChunks = (maxBytes / FileCommands.READ_CHUNK_RAW_BYTES).toInt() + 2
		fun step(offset: Long, chunksLeft: Int) {
			if (disposed.get()) {
				return
			}
			if (chunksLeft <= 0) {
				finish(content, offset, onDone)
				return
			}
			commands.run(target, FileCommands.readScript(target, path, offset, FileCommands.READ_CHUNK_RAW_BYTES, maxBytes)) { output ->
				if (disposed.get()) {
					return@run
				}
				if (!output.ok) {
					onDone(ReadOutcome.Failed(output.detail().ifBlank { "the read command failed" }))
					return@run
				}
				when (val header = FileCommands.parseReadHeader(output.stdout)) {
					is FileCommands.ReadHeader.TooBig -> onDone(ReadOutcome.TooBig(header.sizeBytes))
					FileCommands.ReadHeader.NotAFile -> onDone(ReadOutcome.NotAFile)
					is FileCommands.ReadHeader.Ok -> {
						content.append(header.chunkBase64)
						val decodedNow = decodedLengthOf(header.chunkBase64)
						val done = offset + decodedNow
						onProgress(done, header.totalBytes)
						if (header.chunkBase64.isEmpty() || done >= header.totalBytes) {
							finish(content, header.totalBytes, onDone)
						} else {
							step(done, chunksLeft - 1)
						}
					}
				}
			}
		}
		step(0L, maxChunks)
	}

	/** What [write] came back with. */
	sealed class WriteOutcome {
		object Saved : WriteOutcome()
		data class Failed(val message: String) : WriteOutcome()
	}

	/**
	 * Write [bytes] to [path] through [FileCommands.writeScripts], one command at a time, then trust the verify.
	 *
	 * [onProgress] fires per command with `(commands done, commands planned)`; a save of a 200 KB text file is three
	 * chunks plus the verify, and over SSH each is a round trip, so the percentage is the difference between a save
	 * that looks instant and one that looks hung. The verify is what makes a half-written file a failure instead of
	 * a surprise: the far side reports the size it ended with, and anything other than the size sent is an error.
	 */
	fun write(
		target: WorkspaceTarget,
		path: String,
		bytes: ByteArray,
		onProgress: (done: Int, total: Int) -> Unit = { _, _ -> },
		onDone: (WriteOutcome) -> Unit,
	) {
		if (!commands.ready(target)) {
			onDone(WriteOutcome.Failed(TERMUX_NOT_READY_MESSAGE))
			return
		}
		val scripts = FileCommands.writeScripts(target, path, bytes)
		val total = scripts.size
		fun step(index: Int) {
			if (disposed.get()) {
				return
			}
			commands.run(target, scripts[index]) { output ->
				if (disposed.get()) {
					return@run
				}
				if (!output.ok) {
					onDone(WriteOutcome.Failed(output.detail().ifBlank { "the write command failed" }))
					return@run
				}
				onProgress(index + 1, total)
				if (index == total - 1) {
					val written = FileCommands.parseWrittenSize(output.stdout)
					if (written != bytes.size.toLong()) {
						onDone(
							WriteOutcome.Failed(
								"the file on the far side ended up $written bytes, but $bytes.size was sent",
							),
						)
					} else {
						Log.i(TAG, "wrote ${bytes.size} bytes to $path in $total commands")
						onDone(WriteOutcome.Saved)
					}
					return@run
				}
				step(index + 1)
			}
		}
		step(0)
	}

	/** Create one folder, reusing the picker's script: exit 17 there means the name is already taken. */
	fun createFolder(target: WorkspaceTarget, parent: String, name: String, onDone: (ok: Boolean, message: String?) -> Unit) {
		if (!commands.ready(target)) {
			onDone(false, TERMUX_NOT_READY_MESSAGE)
			return
		}
		commands.run(target, TargetCommands.createDirectory(target, parent, name)) { output ->
			if (disposed.get()) {
				return@run
			}
			when {
				output.ok -> onDone(true, null)
				output.exitCode == 17 -> onDone(false, "A folder named \"$name\" is already there.")
				else -> onDone(false, output.detail().ifBlank { "the folder could not be created" })
			}
		}
	}

	/**
	 * A downsampled bitmap of an image file, or null when there is nothing to draw.
	 *
	 * Thumbnails are read whole but capped at [FileCommands.THUMB_SOURCE_CAP_BYTES] — a bigger photo is a row with
	 * the image icon instead, because decoding eight megabytes to paint a 36dp tile is a trade the folder never
	 * asked for. The read and the decode both happen off the caller; the bitmap arrives on the main thread.
	 */
	fun thumbnail(target: WorkspaceTarget, path: String, onDone: (Bitmap?) -> Unit) {
		read(
			target,
			path,
			FileCommands.THUMB_SOURCE_CAP_BYTES,
			onDone = { outcome ->
				val bytes = (outcome as? ReadOutcome.Contents)?.bytes
				if (bytes == null) {
					onDone(null)
					return@read
				}
				decodeOffMain(bytes, THUMB_MAX_DIM) { bitmap -> onDone(bitmap) }
			},
		)
	}

	/**
	 * Decode whole bytes for the viewer, sampled so the largest edge is near [maxDim] pixels.
	 *
	 * The viewer asks for a screen-sized decode rather than the file's: an 8 MP photo is 32 MB of ARGB pixels, and
	 * a phone that just opened it in a pager cannot also hold two of those. [maxDim] of a bit over 2000 keeps a
	 * pinch-zoomable preview sharp without the allocation.
	 */
	fun decodeForViewer(bytes: ByteArray, maxDim: Int, onDone: (Bitmap?) -> Unit) {
		decodeOffMain(bytes, maxDim, onDone)
	}

	/** Decode the accumulated base64 off the main thread and hand back the bytes (or why it failed). */
	private fun finish(content: StringBuilder, totalBytes: Long, onDone: (ReadOutcome) -> Unit) {
		val encoded = content.toString()
		if (encoded.isEmpty()) {
			onDone(ReadOutcome.Contents(ByteArray(0), totalBytes))
			return
		}
		decoder.execute {
			val outcome =
				try {
					ReadOutcome.Contents(java.util.Base64.getDecoder().decode(encoded), totalBytes)
				} catch (error: Exception) {
					// A chunk that arrived mangled — the transport's cap clipping one, most likely. Saying so beats
					// handing the viewer half a file that looks whole.
					Log.w(TAG, "a read's base64 did not decode: ${error.message}")
					ReadOutcome.Failed("the file's bytes did not survive the transfer intact")
				}
			mainPost { if (!disposed.get()) onDone(outcome) }
		}
	}

	/** The bytes a base64 line stands for: three per four characters, less however many `=` pad the end. */
	private fun decodedLengthOf(chunkBase64: String): Long {
		if (chunkBase64.isEmpty()) {
			return 0L
		}
		val padding = chunkBase64.length - chunkBase64.trimEnd('=').length
		return chunkBase64.length.toLong() / 4 * 3 - padding
	}

	private fun decodeOffMain(bytes: ByteArray, maxDim: Int, onDone: (Bitmap?) -> Unit) {
		decoder.execute {
			val bitmap =
				runCatching {
					val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
					BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
					if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
						null
					} else {
						val options = BitmapFactory.Options().apply { inSampleSize = sampleFor(bounds.outWidth, bounds.outHeight, maxDim) }
						BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
					}
				}.getOrNull()
			mainPost { if (!disposed.get()) onDone(bitmap) }
		}
	}

	/** The smallest power-of-two sample whose result is still at least [maxDim] on its long edge. */
	private fun sampleFor(width: Int, height: Int, maxDim: Int): Int {
		var sample = 1
		while (maxOf(width, height) / (sample * 2) >= maxDim) {
			sample *= 2
		}
		return sample
	}

	private fun mainPost(action: () -> Unit) {
		android.os.Handler(android.os.Looper.getMainLooper()).post { if (!disposed.get()) action() }
	}

	/** Call from the owning screen's `onDestroy`: a worker that outlives its screen posts into a dead view. */
	fun dispose() {
		if (disposed.compareAndSet(false, true)) {
			decoder.shutdownNow()
		}
	}

	companion object {
		private const val TAG = "ClineFileOps"

		/**
		 * What every operation answers when the target is a phone-side one Termux cannot currently serve. One
		 * phrasing for every file screen — the pager's manager and the picker's browser are the same screen now —
		 * because the fix is the same four gates and the user should not have to learn two of them.
		 */
		const val TERMUX_NOT_READY_MESSAGE =
			"Termux cannot run commands right now, so nothing can be listed or read. Install Termux and open it once, grant " +
				"Cline its RUN_COMMAND permission, and set allow-external-apps=true in ~/.termux/termux.properties."

		/** A thumbnail tile is ~36dp; 160px covers a 4x screen with room to spare and decodes fast. */
		private const val THUMB_MAX_DIM = 160
	}
}

/**
 * Whether a byte sequence is almost certainly not text: a NUL inside its first 8 KB.
 *
 * The same heuristic git uses, and deliberately crude — it exists so a stray binary opened as "text" shows a honest
 * "no preview" instead of a screen of replacement characters, not so the viewer can prove anything about a file.
 */
internal fun looksBinary(bytes: ByteArray): Boolean {
	val probe = minOf(bytes.size, 8192)
	for (index in 0 until probe) {
		if (bytes[index] == 0.toByte()) {
			return true
		}
	}
	return false
}