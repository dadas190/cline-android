import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import type { PendingResponse } from "../types/chatTypes"
import { isPendingResponseUnconfirmed, withPendingUserMessage } from "./pendingResponse"

const pending: PendingResponse = { id: 1, turnStateSeq: 7, messageCount: 2 }

describe("isPendingResponseUnconfirmed", () => {
	it("stays pending while the backend TurnState is unchanged", () => {
		expect(isPendingResponseUnconfirmed(pending, { phase: "completed", seq: 7 }, 2)).toBe(true)
	})

	it("retires on any fresher TurnState so terminal failures cannot leave a forced loader", () => {
		expect(isPendingResponseUnconfirmed(pending, { phase: "streaming", seq: 8 }, 2)).toBe(false)
		expect(isPendingResponseUnconfirmed(pending, { phase: "error", seq: 8 }, 2)).toBe(false)
	})

	it("retires when TurnState first appears after a legacy submission", () => {
		expect(isPendingResponseUnconfirmed({ ...pending, turnStateSeq: undefined }, { phase: "streaming", seq: 1 }, 2)).toBe(
			false,
		)
	})

	it("uses backend message growth as the fallback when TurnState is unavailable", () => {
		expect(isPendingResponseUnconfirmed(pending, undefined, 2)).toBe(true)
		expect(isPendingResponseUnconfirmed(pending, undefined, 3)).toBe(false)
	})
})

describe("withPendingUserMessage", () => {
	it("provides an immediate task row before the backend transcript exists", () => {
		const task: ClineMessage = { ts: 10, type: "say", say: "task", text: "new task", partial: false }

		expect(withPendingUserMessage([], { afterTs: 0, message: task })).toEqual([task])
	})

	it("replaces the optimistic task with its backend confirmation without duplication", () => {
		const optimistic: ClineMessage = { ts: 10, type: "say", say: "task", text: "new task", partial: false }
		const confirmed: ClineMessage = { ...optimistic, ts: 11 }

		expect(withPendingUserMessage([confirmed], { afterTs: 0, message: optimistic })).toEqual([confirmed])
	})

	it("keeps a follow-up bubble until the matching backend message arrives", () => {
		const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "task" }
		const followup: ClineMessage = { ts: 3, type: "say", say: "user_feedback", text: "more" }

		expect(withPendingUserMessage([task], { afterTs: 1, message: followup })).toEqual([task, followup])
	})

	it("treats a task row as confirmation of a follow-up bubble that restarted the task", () => {
		const followup: ClineMessage = { ts: 3, type: "say", say: "user_feedback", text: "revised prompt" }
		const restarted: ClineMessage = { ts: 4, type: "say", say: "task", text: "revised prompt" }

		expect(withPendingUserMessage([restarted], { afterTs: 2, message: followup })).toEqual([restarted])
	})

	it("confirms a bubble when the host retags an ask row into the reply in place", () => {
		// Android answers an `ask_question` by rewriting the ask row itself (`approvals.ts`
		// `replaceRow`: "the answer never becomes a transcript row of its own"), so the confirming
		// row keeps the ask row's `ts`, which the transcript already held at submit time. The
		// `ts > afterTs` test can never fire, and without the retag branch the optimistic bubble
		// stays appended above the composer for the rest of the session.
		const askRow: ClineMessage = { ts: 5, type: "ask", ask: "followup", text: "which option?" }
		const retagged: ClineMessage = { ts: 5, type: "say", say: "user_feedback", text: "the second one" }
		const optimistic: ClineMessage = { ts: 99, type: "say", say: "user_feedback", text: "the second one" }

		// Nothing was user-authored at submit time - the only row was the ask card.
		const pending = { afterTs: 5, userAuthoredTsAtSubmit: new Set<number>(), message: optimistic }

		expect(withPendingUserMessage([askRow], pending)).toEqual([askRow, optimistic])
		expect(withPendingUserMessage([retagged], pending)).toEqual([retagged])
	})

	it("keeps requiring a newer ts when the host reports no pre-submit snapshot", () => {
		const retagged: ClineMessage = { ts: 5, type: "say", say: "user_feedback", text: "the second one" }
		const optimistic: ClineMessage = { ts: 99, type: "say", say: "user_feedback", text: "the second one" }

		expect(withPendingUserMessage([retagged], { afterTs: 5, message: optimistic })).toEqual([retagged, optimistic])
	})
})
