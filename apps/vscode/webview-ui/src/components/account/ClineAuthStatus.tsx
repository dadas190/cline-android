import { useState } from "react"
import { Button } from "@/components/ui/button"

interface ClineAuthStatusProps {
	message: string | null
}

/**
 * A device code inside whatever sentence the host sent with it.
 *
 * Hosts word the ask differently: the SDK says "Enter this code in your browser: ABCD-EFGH", the Android device flow
 * says "Enter code ABCD-EFGH in the browser to finish signing in…". So the separator is any run of spaces and colons,
 * and the optional "in your browser" stays optional. The token itself has to look like a code — uppercase
 * alphanumerics, optionally dashed — because the same sentence can also read "That sign-in code expired before it was
 * approved", and blowing the word after "code" up into a copyable code would dress a failure out as something to act
 * on.
 */
const CODE_IN_TEXT = /\bcode(?:\s+in\s+your\s+browser)?[\s:]+([^\s,.;:()]+)/i

function authCodeIn(message: string): string | undefined {
	const candidate = message.match(CODE_IN_TEXT)?.[1]
	return candidate && /^[A-Z0-9][A-Z0-9-]{3,}$/.test(candidate) ? candidate : undefined
}

export const ClineAuthStatus = ({ message }: ClineAuthStatusProps) => {
	const [didCopy, setDidCopy] = useState(false)

	if (!message) {
		return null
	}

	const authCode = authCodeIn(message)
	const displayMessage = authCode ? "Enter this code in your browser:" : message

	const handleCopy = async () => {
		if (!authCode) {
			return
		}

		try {
			await navigator.clipboard.writeText(authCode)
		} catch {
			const textArea = document.createElement("textarea")
			textArea.value = authCode
			textArea.style.position = "fixed"
			textArea.style.opacity = "0"
			document.body.appendChild(textArea)
			textArea.focus()
			textArea.select()
			document.execCommand("copy")
			document.body.removeChild(textArea)
		}

		setDidCopy(true)
		window.setTimeout(() => setDidCopy(false), 1_500)
	}

	return (
		<div className="rounded border border-neutral-500/30 bg-vscode-editor-background p-3 text-vscode-foreground text-center">
			<div className="text-sm">{displayMessage}</div>
			{authCode ? (
				<div className="mt-2 flex items-center justify-center gap-2">
					<div className="font-mono text-2xl font-semibold tracking-wider">{authCode}</div>
					<Button aria-label="Copy Cline sign-in code" onClick={handleCopy} size="sm" variant="secondary">
						{didCopy ? "Copied" : "Copy"}
					</Button>
				</div>
			) : null}
		</div>
	)
}
