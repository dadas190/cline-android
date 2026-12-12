/**
 * The tapped-file hand-off's progress, as one bar.
 *
 * A tap streams straight to disk and opens in the phone's viewer; between the tap and the viewer a big file leaves
 * the page staring at nothing for seconds. The app frames that transfer's progress on the same rail the upload list
 * uses (`cline_transfer_progress`), and a frame carrying a file name is exactly one of these — so this store turns
 * named frames into the single bar the page shows, and nothing else: no call site changes, no request carries state.
 *
 * The bar clears on the done frame (bytes sent equals the total), on a newer tap's first frame, or on idle: a
 * transfer that stops reporting without ever saying done leaves the bar to expire on its own.
 */
export type AttachmentOpenProgress = { fileName: string; sentBytes: number; totalBytes: number }

export type AttachmentOpenProgressListener = (progress: AttachmentOpenProgress | null) => void

/** How long a bar may sit without a frame before the page assumes the transfer died and clears it. */
export const IDLE_CLEAR_MS = 120_000

let idleClearMs = IDLE_CLEAR_MS

/** Test hook: the idle guard is the one part of the store whose whole point is waiting. */
export function setIdleClearMsForTests(ms: number): void {
	idleClearMs = ms
}

let current: AttachmentOpenProgress | null = null
const listeners = new Set<AttachmentOpenProgressListener>()
let idleTimer: ReturnType<typeof setTimeout> | null = null

function notify(): void {
	for (const listener of listeners) {
		try {
			listener(current)
		} catch {
			// One bad listener is its own problem; the rest still hear about the transfer.
		}
	}
}

function clear(): void {
	current = null
	if (idleTimer !== null) {
		clearTimeout(idleTimer)
		idleTimer = null
	}
	notify()
}

export const attachmentOpenProgress = {
	/** What the bar shows right now, or null when nothing is opening. */
	get(): AttachmentOpenProgress | null {
		return current
	},

	/**
	 * One `cline_transfer_progress` frame. Nameless frames are the upload list's and are ignored here; a frame
	 * whose bytes have caught up with its total is the done signal and takes the bar with it.
	 */
	apply(frame: { bytesSent: number; totalBytes: number; fileName?: string }): void {
		const fileName = frame.fileName
		if (!fileName || frame.totalBytes <= 0) {
			return
		}
		if (frame.bytesSent >= frame.totalBytes) {
			clear()
			return
		}
		current = { fileName, sentBytes: frame.bytesSent, totalBytes: frame.totalBytes }
		if (idleTimer !== null) {
			clearTimeout(idleTimer)
		}
		idleTimer = setTimeout(clear, idleClearMs)
		notify()
	},

	/** Watch the bar. A subscriber hears the current state immediately, the way useSyncExternalStore expects. */
	subscribe(listener: AttachmentOpenProgressListener): () => void {
		listeners.add(listener)
		listener(current)
		return () => {
			listeners.delete(listener)
		}
	},
}
