import { StringRequest } from "@shared/proto/cline/common"
import { useCallback, useEffect, useRef, useState } from "react"
import { TaskServiceClient } from "@/services/grpc-client"

/**
 * How long an open has to be in flight before the row shows a spinner. Opening a conversation
 * stored on this device usually settles well inside this, and a spinner that only lives for a
 * few milliseconds reads as a glitch; a remote conversation is copied over from the execution
 * target first, and a multi-megabyte transcript takes seconds.
 */
const SPINNER_DELAY_MS = 250

/**
 * Opening a stored conversation, with visible progress.
 *
 * `TaskServiceClient.showTaskWithId` can take seconds on a remote session — the host copies the
 * conversation from the execution target before it can answer — and the page used to sit on the
 * tap with no feedback at all, which read as a dead button. `openingId` is the id whose spinner
 * should render; a tap while one is already in flight is ignored, and the id clears when the RPC
 * settles either way: a rejection is only logged here, but the spinner must not be the one thing
 * still spinning afterwards.
 */
export function useOpeningTask(): { openingId: string | null; openTask: (id: string) => void } {
	const [openingId, setOpeningId] = useState<string | null>(null)
	// A ref, not the state: taps arrive faster than the render that reflects them, and two
	// presses inside one frame would otherwise start two imports of the same session.
	const openingRef = useRef(false)
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const disposedRef = useRef(false)

	useEffect(
		() => () => {
			disposedRef.current = true
			if (timerRef.current !== undefined) {
				clearTimeout(timerRef.current)
			}
		},
		[],
	)

	const openTask = useCallback((id: string) => {
		if (openingRef.current) {
			return
		}
		openingRef.current = true
		timerRef.current = setTimeout(() => setOpeningId(id), SPINNER_DELAY_MS)
		TaskServiceClient.showTaskWithId(StringRequest.create({ value: id }))
			.catch((error) => console.error("Error showing task:", error))
			.finally(() => {
				if (timerRef.current !== undefined) {
					clearTimeout(timerRef.current)
					timerRef.current = undefined
				}
				openingRef.current = false
				// On success the app navigates to the conversation and this view unmounts, and the
				// settle can land after that — a state update from a disposed hook is noise.
				if (!disposedRef.current) {
					setOpeningId(null)
				}
			})
	}, [])

	return { openingId, openTask }
}
