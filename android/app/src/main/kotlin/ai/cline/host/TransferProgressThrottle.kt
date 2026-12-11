package ai.cline.host

/**
 * Decides which transfer-progress samples are worth a frame to the page.
 *
 * A bulk transfer reports progress from the byte pump — every chunk JSch pulls or curl takes. Framing every sample
 * would flood the bridge (and the page's renderer, which is already the fragile part of this app) with hundreds of
 * messages a second for an 8 MB file, so a sample only becomes a frame when at least [minIntervalMs] passed since
 * the last one — or when the transfer completed, because "done" is the one sample the page must not miss.
 *
 * Time comes from [nowMs] so a unit test can drive the clock instead of sleeping through it.
 */
internal class TransferProgressThrottle(
	private val minIntervalMs: Long = DEFAULT_MIN_INTERVAL_MS,
	private val nowMs: () -> Long = System::currentTimeMillis,
) {
	/** When the last frame rode, or `null` before the first one — the first sample always rides, whatever the clock reads. */
	private var lastEmitMs: Long? = null

	/** True when [sent]/[total] should be emitted now; calling this records the emit decision. */
	fun shouldEmit(sent: Long, total: Long): Boolean {
		if (total <= 0L) {
			return false
		}
		val now = nowMs()
		// Completion always rides, even inside the quiet window: a page stuck at 95% while the file already
		// landed reads as a hung transfer. The first sample of a transfer rides for the same reason.
		if (sent < total) {
			val last = lastEmitMs
			if (last != null && now - last < minIntervalMs) {
				return false
			}
		}
		lastEmitMs = now
		return true
	}

	companion object {
		/** Five frames a second is smooth for a percentage bar and still far below what a byte pump produces. */
		const val DEFAULT_MIN_INTERVAL_MS = 200L
	}
}