package ai.cline.host

import java.util.ArrayDeque

/**
 * Outbound frames produced while the page is not ready to receive them.
 *
 * [MainActivity.deliverFrame] queues here between a WebView being created (or rebuilt after a renderer death) and its
 * first `onPageFinished` — host responses that would otherwise be dropped on a document that has no
 * `__clineDeliverFrame` yet — and while the activity is paused: a hidden page is not compositing, so its frames are
 * JS work and GC churn in a renderer one memory-pressure kill away from being taken, and they replay on resume
 * instead. A page that never finishes loading — a renderer that died, a document stuck on an error —
 * must not be able to turn that queue into a memory leak: [maxFrames] and [maxBytes] both bound it, evicting the
 * **oldest** frame first. Oldest-first is the safe direction to evict in: the rebuilt page re-subscribes on boot and
 * the host answers the boot RPCs with current state, so a queued frame only ever describes state that a newer frame —
 * or the boot re-sync itself — supersedes.
 *
 * `droppedCount` makes the eviction visible in the log instead of silent: a queue that has been shedding frames is a
 * page that is not reading them, which is worth knowing before the screen goes grey.
 *
 * Not thread-safe by design: every call happens on the main thread — `deliverFrame` is the engine's frame sink, which
 * the engine posts to the main looper before handing over.
 */
class EarlyFrameQueue(
	private val maxFrames: Int = DEFAULT_MAX_FRAMES,
	private val maxBytes: Int = DEFAULT_MAX_BYTES,
) {
	private val frames = ArrayDeque<String>()
	private var bytes = 0L

	/** How many frames the queue has had to evict to stay inside its bounds. */
	var droppedCount: Int = 0
		private set

	/**
	 * Clears [droppedCount] once the app has acted on the evictions — a resume that re-synced the page
	 * with a whole snapshot ([ClineHostEngine.resyncStateToPage]), or a fresh page whose registration
	 * emit seeded it with the full state. The counter then means "dropped since the last acknowledgement"
	 * rather than "dropped ever", so the next quiet stretch does not pay for an unnecessary re-sync.
	 */
	fun acknowledgeDrops() {
		droppedCount = 0
	}

	val isEmpty: Boolean
		get() = frames.isEmpty()

	val size: Int
		get() = frames.size

	fun add(json: String) {
		frames.addLast(json)
		bytes += json.length
		while (frames.size > maxFrames || bytes > maxBytes) {
			val evicted = frames.removeFirst()
			bytes -= evicted.length
			droppedCount++
		}
	}

	fun removeFirst(): String {
		val frame = frames.removeFirst()
		bytes -= frame.length
		return frame
	}

	fun clear() {
		frames.clear()
		bytes = 0
	}

	companion object {
		/**
		 * Generous for a boot: the frames a cold page actually needs are the ones its own boot RPCs produce, and those
		 * are issued after `onPageFinished` — this queue only holds what the host produced unsolicited in between.
		 */
		const val DEFAULT_MAX_FRAMES = 300

		/**
		 * 8 MiB of queued JSON, counted in characters (close enough to bytes for a bound like this). A multi-MB state
		 * snapshot fits several times over; past that, holding frames for a page that is not reading them is the same
		 * memory pressure that kills renderers in the first place.
		 */
		const val DEFAULT_MAX_BYTES = 8 * 1024 * 1024
	}
}