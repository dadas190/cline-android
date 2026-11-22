import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { isWaitingRow, lastRealMessageIndex, WAITING_ROW, WAITING_ROW_TS } from "./waitingRow"

const message = (ts: number): ClineMessage => ({ type: "say", say: "command", text: `npm test ${ts}`, ts })

describe("isWaitingRow", () => {
	it("recognizes the placeholder and nothing else", () => {
		expect(isWaitingRow(WAITING_ROW)).toBe(true)
		expect(isWaitingRow(message(1))).toBe(false)
		expect(isWaitingRow([message(1), message(2)])).toBe(false)
		expect(isWaitingRow(undefined)).toBe(false)
	})

	it("sends a real message that happens to carry the sentinel timestamp down the same path", () => {
		// `isLast` is derived from position, so anything wearing this id must be treated as the
		// placeholder it stands for; nothing mints timestamps that low.
		expect(isWaitingRow({ ...message(WAITING_ROW_TS), say: "text" })).toBe(true)
	})
})

describe("lastRealMessageIndex", () => {
	it("points at the newest message when no loader is shown", () => {
		expect(lastRealMessageIndex([message(1), message(2)])).toBe(1)
	})

	// The regression this pins: the "Thinking..." row used to be counted as the last item, so the real
	// tail message lost `isLast` for the length of every wait — and a command row with no output yet
	// labeled itself "Skipped" while it was still running.
	it("keeps the newest message last while the loader is appended", () => {
		expect(lastRealMessageIndex([message(1), message(2), WAITING_ROW])).toBe(1)
	})

	it("counts a grouped row as a real item", () => {
		const group = [message(1), message(2)]
		expect(lastRealMessageIndex([message(0), group, WAITING_ROW])).toBe(1)
	})

	it("reports nothing when the list holds only placeholders", () => {
		expect(lastRealMessageIndex([WAITING_ROW])).toBe(-1)
		expect(lastRealMessageIndex([])).toBe(-1)
	})
})
