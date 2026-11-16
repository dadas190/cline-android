import { PLATFORM_CONFIG, PlatformType } from "./platform.config"

/**
 * The class that turns the built-in dark palette on: `standalone-theme.css` scopes every colour to it.
 *
 * A standalone build always carries it — see `applyHostTheme` for what keeps a themed host in charge of its own
 * colours.
 */
export const STANDALONE_THEME_CLASS = "cline-standalone-dark"

/**
 * The class that additionally asks the browser to draw dark chrome on its own accord: scrollbars, caret,
 * autofill, and the colour shown when the page is overscrolled.
 *
 * Kept apart from [STANDALONE_THEME_CLASS] because it is the one thing here that cannot merely fill a gap:
 * `color-scheme` is inherited whole and cannot be scoped per property, so forcing it would repaint the widgets
 * of a host that themes itself. It goes on only when the host supplied nothing — Android's WebView, in practice.
 */
export const UNTHEMED_HOST_CLASS = "cline-standalone-unthemed"

/**
 * Probing these answers "did the host paint anything?" without depending on which element it painted: VS Code
 * injects its computed theme on `body`, JetBrains does the same from its plugin, and a host that sets one of
 * them sets all of them.
 */
const HOST_THEME_PROBES = ["--vscode-editor-background", "--vscode-sideBar-background", "--vscode-foreground"]

/** True when the embedding host supplied VS Code theme variables of its own. */
export function hostProvidesTheme(): boolean {
	if (typeof document === "undefined") {
		return false
	}
	const elements = [document.documentElement, document.body].filter((element): element is HTMLElement => !!element)
	return HOST_THEME_PROBES.some((name) =>
		elements.some((element) => getComputedStyle(element).getPropertyValue(name).trim() !== ""),
	)
}

/**
 * - `"dark"`: a standalone host with no theme of its own — palette, and dark browser chrome.
 * - `"palette"`: a standalone host that themes itself; the palette is on but only fills what it left unset.
 * - `"unsupported"`: not a standalone build (VS Code paints from the workbench), or no DOM to paint on.
 */
export type HostThemeResult = "dark" | "palette" | "unsupported"

/**
 * Make dark the default look of a standalone webview.
 *
 * Everything this UI paints is coloured through `--vscode-*` variables, and only VS Code and JetBrains supply
 * them. On Android's WebView each one resolved to nothing, so the app painted white panels with white-on-white
 * text (the settings screen's "Done" button was invisible that way). A standalone build therefore turns the
 * palette on every time rather than waiting to prove the host is unthemed.
 *
 * That is safe beside a themed host because the palette lives in a CSS cascade layer, and an unlayered
 * declaration always beats a layered one: wherever JetBrains or VS Code declares a value, theirs is used and
 * this file's only fills the names it left out. `color-scheme` is the exception — inherited whole, not per
 * property — so it waits for [UNTHEMED_HOST_CLASS] and the probe below.
 *
 * Called from `main.tsx` before the first render: a panel painted while the variables are still missing renders
 * with unset colours, and that flash is what made the Android app look broken.
 *
 * The two arguments exist so a test can drive both branches without re-wiring the module or depending on how
 * well jsdom handles custom properties; nothing else should pass them.
 */
export function applyHostTheme(
	isStandalonePlatform: boolean = PLATFORM_CONFIG.type === PlatformType.STANDALONE,
	providesHostTheme: () => boolean = hostProvidesTheme,
): HostThemeResult {
	if (!isStandalonePlatform || typeof document === "undefined") {
		return "unsupported"
	}
	const root = document.documentElement
	// Measured before painting, not after: the palette declares the very variables this probe looks for, so asking
	// once the class is on would read our own colours as the host's and leave a themeless host without dark chrome.
	const themed = providesHostTheme()
	root.classList.add(STANDALONE_THEME_CLASS)
	if (themed) {
		return "palette"
	}
	root.classList.add(UNTHEMED_HOST_CLASS)
	return "dark"
}
