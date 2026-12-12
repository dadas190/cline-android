/**
 * Owned by the webview's vitest run: the bun unit runner globs `apps/vscode/src` only, so a
 * `bun:test` import here reaches no runner — vitest cannot load it, and the file silently ran
 * nowhere. Keep the imports on `vitest` and the timers web-compatible.
 */
import { describe, expect, test } from "vitest"
import { attachmentOpenProgress, IDLE_CLEAR_MS, setIdleClearMsForTests } from "./attachmentOpenProgress"

describe("attachmentOpenProgress", () => {
	test("a named frame opens the bar at its percentage", () => {
		attachmentOpenProgress.apply({ bytesSent: 25, totalBytes: 100, fileName: "big.bin" })
		expect(attachmentOpenProgress.get()).toEqual({ fileName: "big.bin", sentBytes: 25, totalBytes: 100 })
	})

	test("a later frame for the same or a newer tap moves or replaces the bar", () => {
		attachmentOpenProgress.apply({ bytesSent: 25, totalBytes: 100, fileName: "big.bin" })
		attachmentOpenProgress.apply({ bytesSent: 75, totalBytes: 100, fileName: "big.bin" })
		expect(attachmentOpenProgress.get()).toEqual({ fileName: "big.bin", sentBytes: 75, totalBytes: 100 })
		attachmentOpenProgress.apply({ bytesSent: 5, totalBytes: 900, fileName: "other.bin" })
		expect(attachmentOpenProgress.get()).toEqual({ fileName: "other.bin", sentBytes: 5, totalBytes: 900 })
	})

	test("the done frame takes the bar down", () => {
		attachmentOpenProgress.apply({ bytesSent: 100, totalBytes: 100, fileName: "big.bin" })
		expect(attachmentOpenProgress.get()).toBeNull()
	})

	test("nameless frames are the upload list's and are ignored here", () => {
		attachmentOpenProgress.apply({ bytesSent: 10, totalBytes: 100 })
		expect(attachmentOpenProgress.get()).toBeNull()
	})

	test("a frame with no total yet says nothing", () => {
		attachmentOpenProgress.apply({ bytesSent: 10, totalBytes: 0, fileName: "big.bin" })
		expect(attachmentOpenProgress.get()).toBeNull()
	})

	test("a subscriber hears the current state at subscribe time and on every change", () => {
		attachmentOpenProgress.apply({ bytesSent: 25, totalBytes: 100, fileName: "big.bin" })
		const seen: Array<{ fileName: string } | null> = []
		const unsubscribe = attachmentOpenProgress.subscribe((progress) => seen.push(progress))
		expect(seen).toEqual([{ fileName: "big.bin", sentBytes: 25, totalBytes: 100 }])
		attachmentOpenProgress.apply({ bytesSent: 100, totalBytes: 100, fileName: "big.bin" })
		expect(seen).toEqual([{ fileName: "big.bin", sentBytes: 25, totalBytes: 100 }, null])
		unsubscribe()
	})

	test("a bar that stops being reported expires on its own", async () => {
		setIdleClearMsForTests(40)
		attachmentOpenProgress.apply({ bytesSent: 25, totalBytes: 100, fileName: "big.bin" })
		expect(attachmentOpenProgress.get()).not.toBeNull()
		await new Promise((resolve) => setTimeout(resolve, 90))
		expect(attachmentOpenProgress.get()).toBeNull()
		setIdleClearMsForTests(IDLE_CLEAR_MS)
	})
})
