import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { attachmentProgress, resetAttachmentProgress, useAttachIssues, useAttachingFiles } from "./attachmentProgress"

/**
 * The composer's attachment store: what a picked file shows while it is being read and sent, and what happens
 * to a file that did not make it. The store is module state shared by the flow in `deviceFiles.ts` and the
 * rendering in `ChatTextArea`, so the tests reset it between cases through the exported seam.
 */
describe("attachment progress store", () => {
	beforeEach(() => {
		resetAttachmentProgress()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
		resetAttachmentProgress()
	})

	it("tracks a picked file from its first byte through the wire", () => {
		const { result } = renderHook(() => useAttachingFiles())

		let id = ""
		act(() => {
			id = attachmentProgress.begin("notes.md", 300)
		})
		expect(result.current).toEqual([{ id, name: "notes.md", totalBytes: 300, phase: "reading", loadedBytes: 0 }])

		act(() => {
			attachmentProgress.setReadProgress(id, 150)
		})
		expect(result.current[0].loadedBytes).toBe(150)

		act(() => {
			attachmentProgress.beginSending(id)
		})
		expect(result.current[0]).toMatchObject({ phase: "sending", loadedBytes: 0 })

		act(() => {
			attachmentProgress.transferProgress(300, 300)
		})
		expect(result.current[0].loadedBytes).toBe(300)

		act(() => {
			attachmentProgress.remove(id)
		})
		expect(result.current).toEqual([])
	})

	it("ignores a progress frame no in-flight upload claims", () => {
		// A transfer this page did not start, or one that already finished: guessing would put a stranger's
		// percentage on the user's file.
		const { result } = renderHook(() => useAttachingFiles())
		act(() => {
			attachmentProgress.transferProgress(50, 999)
		})
		expect(result.current).toEqual([])
	})

	it("does not match a frame against a file that is still reading", () => {
		const { result } = renderHook(() => useAttachingFiles())
		let id = ""
		act(() => {
			id = attachmentProgress.begin("big.bin", 999)
		})
		act(() => {
			attachmentProgress.transferProgress(50, 999)
		})
		expect(result.current[0].loadedBytes).toBe(0)
	})

	it("keeps concurrent files distinct", () => {
		const { result } = renderHook(() => useAttachingFiles())
		let first = ""
		let second = ""
		act(() => {
			first = attachmentProgress.begin("a.txt", 10)
			second = attachmentProgress.begin("b.txt", 20)
			attachmentProgress.setReadProgress(first, 5)
			attachmentProgress.beginSending(second)
		})
		expect(result.current.map((file) => [file.name, file.phase, file.loadedBytes])).toEqual([
			["a.txt", "reading", 5],
			["b.txt", "sending", 0],
		])
		act(() => {
			attachmentProgress.remove(first)
		})
		expect(result.current.map((file) => file.name)).toEqual(["b.txt"])
		expect(second).toBeTruthy()
	})

	it("shows why a file did not make it, and takes the notice back down on its own", () => {
		const { result } = renderHook(() => useAttachIssues())

		act(() => {
			attachmentProgress.reportIssue("huge.log (8 MB is over the limit)")
		})
		expect(result.current).toHaveLength(1)
		expect(result.current[0].message).toContain("huge.log")

		act(() => {
			vi.advanceTimersByTime(15_001)
		})
		expect(result.current).toEqual([])
	})
})
