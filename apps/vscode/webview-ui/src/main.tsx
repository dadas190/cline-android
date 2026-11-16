import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "./main.css"
import "./index.css"
// Dark by default for a standalone build: applyHostTheme() scopes the palette in before the first render.
import "./standalone-theme.css"
import App from "./App.tsx"
import { applyHostTheme } from "./config/host-theme"

// Before the first render: a panel painted while the theme variables are still missing renders with
// unset colours (white-on-white text), and that flash is what made the Android app look broken.
console.log("[host_theme]", applyHostTheme())

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<App />
	</StrictMode>,
)
