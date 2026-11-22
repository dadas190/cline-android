import type { ClineMessage } from "@shared/ExtensionMessage"

// The synthetic "Thinking..." row the messages list appends while the agent is working with nothing
// visibly streaming (see `useThinkingLoaderRow`).
//
// It is a placeholder, not a message: it belongs to no transcript and says nothing about what the
// agent has done. That distinction matters because `MessageRenderer` derives `isLast` from position
// in the rendered list, which includes this row — so while the loader is up, every real tail message
// silently loses `isLast`. A command row reads that as "not running, no output, not completed" and
// labels itself **Skipped** (`ChatRow.tsx` → `getCommandStatusText`), which on a phone is every
// command for its entire execution: Termux's RUN_COMMAND cannot stream, so the shell row has no
// output to show until it finishes, and "Pending" (the only state left) requires `isLast`.

/** Sentinel id for the placeholder — outside any clock time, so it can never collide with a message. */
export const WAITING_ROW_TS = Number.MIN_SAFE_INTEGER

/** The placeholder itself; rendered by `ChatRow` as the shimmering "Thinking..." row. */
export const WAITING_ROW: ClineMessage = {
	ts: WAITING_ROW_TS,
	type: "say",
	say: "reasoning",
	partial: true,
	text: "",
}

/** True for the appended placeholder rather than a real message or group of them. */
export function isWaitingRow(row: ClineMessage | ClineMessage[] | undefined): boolean {
	return row !== undefined && !Array.isArray(row) && row.ts === WAITING_ROW_TS
}

/**
 * Index of the newest real row in a rendered list, or -1 when it holds nothing but the placeholder.
 *
 * `isLast` means "nothing newer has happened", and the waiting row is the absence of anything to
 * show rather than something that happened — so it never gets to be the last message.
 */
export function lastRealMessageIndex(rows: readonly (ClineMessage | ClineMessage[])[]): number {
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		if (!isWaitingRow(rows[i])) {
			return i
		}
	}
	return -1
}
