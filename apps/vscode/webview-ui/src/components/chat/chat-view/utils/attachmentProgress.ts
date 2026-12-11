/**
 * What the composer shows while a picked file is on its way into the workspace.
 *
 * The read-then-upload round trip for one file is seconds on a phone and minutes over a slow link, and before this
 * store the composer showed nothing at all until the very end — a large pick looked exactly like the `+` button doing
 * nothing, which is what makes people press it again (and again, each press a fresh multi-megabyte read). The store
 * is module state rather than props because the flow that fills it lives in a util (`deviceFiles.ts`) and the thing
 * that renders it lives three components away (`ChatTextArea`); `useSyncExternalStore` keeps the two in sync without
 * threading a new prop through the tree.
 *
 * Two kinds of record: files being attached (name, phase, fraction landed) and issues — picked files that did not
 * make it, with the reason. Issues auto-expire: they are a "hey, this happened" nudge next to the composer, not a
 * log; the console keeps the full story either way.
 */
import { useSyncExternalStore } from "react"

/** One picked file currently being read or uploaded, with the fraction of it that has landed so far. */
export interface AttachingFile {
	id: string
	name: string
	totalBytes: number
	/** `reading` = bytes coming out of the device's storage; `sending` = bytes on the wire to the workspace. */
	phase: "reading" | "sending"
	loadedBytes: number
}

/** A picked file that did not make it, and why — shown in the composer instead of only the console. */
export interface AttachIssue {
	id: string
	message: string
}

let files: AttachingFile[] = []
let issues: AttachIssue[] = []
const listeners = new Set<() => void>()
let nextId = 1

function notify(): void {
	for (const listener of listeners) {
		listener()
	}
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}

/** How long an issue stays in the composer — long enough to read, short enough that it is never in the way. */
const ISSUE_TTL_MS = 15_000

export function useAttachingFiles(): AttachingFile[] {
	return useSyncExternalStore(
		subscribe,
		() => files,
		() => files,
	)
}

export function useAttachIssues(): AttachIssue[] {
	return useSyncExternalStore(
		subscribe,
		() => issues,
		() => issues,
	)
}

/** Test seam: the store is module state and tests share the module between cases. */
export function resetAttachmentProgress(): void {
	files = []
	issues = []
	notify()
}

function patch(id: string, changes: Partial<AttachingFile>): void {
	let changed = false
	const next = files.map((file) => {
		if (file.id !== id) {
			return file
		}
		const merged = { ...file, ...changes }
		changed = merged.phase !== file.phase || merged.loadedBytes !== file.loadedBytes
		return merged
	})
	if (changed) {
		files = next
		notify()
	}
}

export const attachmentProgress = {
	/** Track a picked file from its first byte; returns the id the rest of the flow updates. */
	begin(name: string, totalBytes: number): string {
		const id = `attach-${nextId++}`
		files = [...files, { id, name, totalBytes, phase: "reading", loadedBytes: 0 }]
		notify()
		return id
	},

	/** How much of the file the device has handed over so far, during the read phase. */
	setReadProgress(id: string, loadedBytes: number): void {
		patch(id, { loadedBytes })
	},

	/** The read finished; the bytes are now going to the workspace. */
	beginSending(id: string): void {
		patch(id, { phase: "sending", loadedBytes: 0 })
	},

	/**
	 * A `cline_transfer_progress` frame from the app. Matched to the in-flight upload by its total size: uploads
	 * run one at a time, so at most one tracked file can claim a given total, and a frame that matches none — a
	 * transfer this page did not start, or one that already finished — is ignored rather than guessed at.
	 */
	transferProgress(bytesSent: number, totalBytes: number): void {
		const match = files.find((file) => file.phase === "sending" && file.totalBytes === totalBytes)
		if (!match) {
			return
		}
		patch(match.id, { loadedBytes: Math.min(bytesSent, totalBytes) })
	},

	/** Drop a tracked file — it landed, or it failed and the failure is being reported separately. */
	remove(id: string): void {
		files = files.filter((file) => file.id !== id)
		notify()
	},

	/** A picked file that could not be attached, and why. Expires on its own after [ISSUE_TTL_MS]. */
	reportIssue(message: string): void {
		const id = `issue-${nextId++}`
		issues = [...issues, { id, message }]
		notify()
		setTimeout(() => {
			issues = issues.filter((issue) => issue.id !== id)
			notify()
		}, ISSUE_TTL_MS)
	},
}
