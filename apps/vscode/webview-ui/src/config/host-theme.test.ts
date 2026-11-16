import { beforeEach, describe, expect, it } from "vitest"
import { applyHostTheme, STANDALONE_THEME_CLASS, UNTHEMED_HOST_CLASS } from "./host-theme"
import { PLATFORM_CONFIG, PlatformType } from "./platform.config"

describe("applyHostTheme", () => {
	beforeEach(() => {
		document.documentElement.className = ""
	})

	it("turns dark on for a standalone host that provides nothing", () => {
		expect(applyHostTheme(true, () => false)).toBe("dark")
		expect(document.documentElement.classList.contains(STANDALONE_THEME_CLASS)).toBe(true)
		expect(document.documentElement.classList.contains(UNTHEMED_HOST_CLASS)).toBe(true)
	})

	// JetBrains ships this same bundle with its IDE's colours. The palette may still fill the names the theme left
	// out, but it must not take over the browser chrome, because `color-scheme` applies to everything below it.
	it("leaves a themed host its own browser chrome", () => {
		expect(applyHostTheme(true, () => true)).toBe("palette")
		expect(document.documentElement.classList.contains(STANDALONE_THEME_CLASS)).toBe(true)
		expect(document.documentElement.classList.contains(UNTHEMED_HOST_CLASS)).toBe(false)
	})

	it("does nothing in a VS Code build, where the workbench paints", () => {
		expect(applyHostTheme(false, () => false)).toBe("unsupported")
		expect(document.documentElement.className).toBe("")
	})

	it("adds each class once, so a hot reload cannot stack them", () => {
		applyHostTheme(true, () => false)
		applyHostTheme(true, () => false)

		expect(document.documentElement.className.split(/\s+/).filter(Boolean)).toEqual([
			STANDALONE_THEME_CLASS,
			UNTHEMED_HOST_CLASS,
		])
	})

	// The palette declares `--vscode-editor-background` & co. itself, so a probe that ran after it landed would
	// report the host as themed on every device and dark browser chrome would never switch on. Chromium did exactly
	// this before the order was pinned here.
	it("asks the host before it paints", () => {
		const paletteOnAtProbe: boolean[] = []

		applyHostTheme(true, () => {
			paletteOnAtProbe.push(document.documentElement.classList.contains(STANDALONE_THEME_CLASS))
			return false
		})

		expect(paletteOnAtProbe).toEqual([false])
	})

	// Which branch the no-argument call takes is decided by the `__PLATFORM__` define of the build running the
	// tests, so this pins the shape of the answer rather than one platform's half of it.
	it("falls back to the build-time platform", () => {
		const result = applyHostTheme()

		if (PLATFORM_CONFIG.type === PlatformType.STANDALONE) {
			expect(["dark", "palette"]).toContain(result)
			expect(document.documentElement.classList.contains(STANDALONE_THEME_CLASS)).toBe(true)
		} else {
			expect(result).toBe("unsupported")
			expect(document.documentElement.className).toBe("")
		}
	})
})
