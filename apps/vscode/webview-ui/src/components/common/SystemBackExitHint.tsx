/**
 * "Press back again to exit" — the acknowledgement of a Back press that did **not** leave the app.
 *
 * Android's convention is a brief toast on the second-press-to-exit gesture; without it the first press looks like a
 * dropped tap, and users press again (or assume the app froze). Rendered from `useSystemBackNavigation`, which owns the
 * double-press window, so this stays a dumb presentational shell. Colors come from theme variables on purpose: it shows
 * up over both the chat and the welcome screen, in either theme.
 */
const hintStyle: React.CSSProperties = {
	position: "fixed",
	left: "50%",
	bottom: 96,
	transform: "translateX(-50%)",
	zIndex: 1000,
	padding: "8px 14px",
	borderRadius: 6,
	fontSize: 13,
	whiteSpace: "nowrap",
	background: "var(--vscode-editorWidget-background, var(--vscode-editor-background))",
	color: "var(--vscode-editorWidget-foreground, var(--vscode-foreground))",
	border: "1px solid var(--vscode-widget-border, var(--vscode-panel-border, transparent))",
	boxShadow: "0 4px 12px rgba(0, 0, 0, 0.35)",
}

export function SystemBackExitHint({ visible }: { visible: boolean }): React.JSX.Element | null {
	if (!visible) {
		return null
	}
	return <output style={hintStyle}>Press back again to exit</output>
}
