/**
 * The few things only the Android app can do, asked for over the same bridge the gRPC frames ride.
 *
 * The page's whole world is a WebView: it cannot open a system file sheet, and it cannot write outside
 * its own origin. Everything the app *can* do arrives as a `ClineAndroid` message and comes back as a
 * frame, so this is the small correlation layer on top — one id per call, one reply matched to it.
 *
 * Replies ride `window.__clineDeliverFrame`, which the app's document-start script already turns into a
 * `message` event, so there is no second channel to install. A distinct `type` is what keeps them from
 * being read as gRPC responses by `grpc-client-base`.
 *
 * Nothing here is available on another host: `window.ClineAndroid` is what `MainActivity` injects and
 * nothing else does (see `isAndroidHost` in `config/platform.config`). Callers gate on that and read the
 * rejection as "this build cannot do it", never as a crash.
 */

/** One in-flight call, keyed by the id the app was given. */
interface PendingNativeCall {
	resolve(value: unknown): void
	reject(error: Error): void
	timer: ReturnType<typeof setTimeout>
}

/**
 * A listener for the app's transfer-progress frames: `(bytes on the wire, total, file name or undefined)`, emitted
 * while a bulk transfer moves bytes (see `ClineHostEngine.emitTransferProgress` on the Kotlin side). The composer
 * matches them to the file being attached by their total size; a named frame is a tapped file's hand-off and the
 * open-progress bar points at it by name.
 */
export type TransferProgressListener = (bytesSent: number, totalBytes: number, fileName?: string) => void

const pending = new Map<string, PendingNativeCall>()
const progressListeners = new Set<TransferProgressListener>()

/** How long a call may take. A file sheet waits on a human, so this is minutes, not milliseconds. */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

let listenerInstalled = false

function installReplyListener(): void {
	if (listenerInstalled || typeof window === "undefined") {
		return
	}
	listenerInstalled = true
	window.addEventListener("message", (event: MessageEvent) => {
		const frame = event.data as
			| {
					type?: string
					bytesSent?: number
					totalBytes?: number
					fileName?: string
					cline_native_response?: { id?: string; ok?: boolean; value?: unknown; error?: string }
			  }
			| undefined
		if (frame?.type === "cline_transfer_progress") {
			// Unsolicited, fire-and-forget: a listener that throws must not take the reply channel with it.
			const bytesSent = Number(frame.bytesSent) || 0
			const totalBytes = Number(frame.totalBytes) || 0
			const fileName = typeof frame.fileName === "string" && frame.fileName.length > 0 ? frame.fileName : undefined
			for (const listener of progressListeners) {
				try {
					listener(bytesSent, totalBytes, fileName)
				} catch {
					// One bad listener is its own problem; the rest still hear about the transfer.
				}
			}
			return
		}
		if (frame?.type !== "cline_native_response") {
			return
		}
		const id = frame.cline_native_response?.id
		if (!id) {
			return
		}
		const call = pending.get(id)
		if (!call) {
			// A reply for something already settled (a timeout, or a page that navigated). Dropping it is
			// the only option: the id is gone and a second resolve would be a no-op anyway.
			return
		}
		pending.delete(id)
		clearTimeout(call.timer)
		if (frame.cline_native_response?.ok === false) {
			call.reject(new Error(frame.cline_native_response.error ?? "The app could not complete that."))
			return
		}
		call.resolve(frame.cline_native_response?.value)
	})
}

/**
 * Hear about every bulk transfer the app is running, as it runs it.
 *
 * The frames arrive whether or not this page started the transfer — the attachment flow matches them to its own
 * in-flight upload by total size and ignores the rest — so subscribing is always safe, and unsubscribing is only
 * needed to stop the work when a page is done caring.
 */
export function subscribeTransferProgress(listener: TransferProgressListener): () => void {
	installReplyListener()
	progressListeners.add(listener)
	return () => {
		progressListeners.delete(listener)
	}
}

/** True when this page can ask the app for something. */
export function hasAndroidNativeBridge(): boolean {
	return typeof window !== "undefined" && window.ClineAndroid !== undefined
}

/**
 * Ask the app to do something and wait for its answer.
 *
 * @param kind What the app should do — `"save_file"` today. An unknown kind is answered with an error
 *   frame rather than silence, so a typo surfaces as a message instead of a spinner that never ends.
 * @param payload Kind-specific arguments, carried to the app verbatim.
 */
export function callAndroidNative<T = unknown>(kind: string, payload: Record<string, unknown> = {}): Promise<T> {
	installReplyListener()
	if (!hasAndroidNativeBridge()) {
		return Promise.reject(new Error("This build cannot do that: the app's bridge is not present."))
	}
	const id = `${kind}-${Date.now()}-${Math.random().toString(36).slice(2)}`
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			pending.delete(id)
			reject(new Error(`The app did not answer the ${kind} request.`))
		}, DEFAULT_TIMEOUT_MS)
		pending.set(id, {
			resolve: (value) => resolve(value as T),
			reject,
			timer,
		})
		window.ClineAndroid?.postMessage(
			JSON.stringify({ type: "cline_native_request", cline_native_request: { id, kind, payload } }),
		)
	})
}

/**
 * Send one native request the app answers with silence: nothing to wait for, nothing to correlate, and
 * the empty id is what lets the app's reply layer drop the frame instead of answering a listener that
 * never asked.
 */
function fireAndForgetNativeRequest(kind: string, payload: Record<string, unknown> = {}): void {
	if (!hasAndroidNativeBridge()) {
		return
	}
	window.ClineAndroid?.postMessage(
		JSON.stringify({
			type: "cline_native_request",
			cline_native_request: { id: "", kind, payload },
		}),
	)
}

/**
 * Tell the app that this page's touch handler owns the current gesture.
 *
 * The app's pager gate decides page switches by finger speed, but on a horizontally scrollable card — a
 * file-edit diff — a reading drag and a page flick are the same motion, and only the page knows the
 * finger landed on scrollable content. Firing this from a touchstart makes the gate leave the gesture
 * to the page for its whole length; a reading drag then pans the card instead of turning the page.
 *
 * A no-op on any host without the bridge — the card's own touch panning works everywhere either way.
 */
export function claimPageGesture(): void {
	fireAndForgetNativeRequest("claim_page_gesture")
}

/**
 * Ask the app to turn to the next (+1) or previous (-1) page, smoothly.
 *
 * This is edge chaining: a drag that ran to the end of a horizontally scrollable card has nowhere left
 * to go inside the card, so the finger's further travel belongs to the pager instead. The page decides
 * when the gesture has run past the edge; the app decides which page that is, and ignores a direction
 * that would leave the ends of the page list.
 *
 * A no-op on any host without the bridge, where there is no pager to turn.
 */
export function switchPageGesture(direction: number): void {
	fireAndForgetNativeRequest("switch_page", { direction })
}
