import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ClineAuthStatus } from "./ClineAuthStatus"

/**
 * The card a host's sign-in sentence turns into. Hosts word that sentence differently — the SDK uses a colon, the
 * Android device flow does not — and on a phone this is the only place the code appears beside the browser page that
 * asks for it, so both spellings have to yield a copyable code while a failed sign-in must stay a plain sentence.
 */
describe("ClineAuthStatus", () => {
	it("renders nothing when the host had nothing to say", () => {
		const { container } = render(<ClineAuthStatus message={null} />)

		expect(container).toBeEmptyDOMElement()
	})

	it("lifts the code out of the SDK's sentence and offers to copy it", () => {
		render(<ClineAuthStatus message="Enter this code in your browser: ABCD-EFGH" />)

		expect(screen.getByText("Enter this code in your browser:")).toBeInTheDocument()
		expect(screen.getByText("ABCD-EFGH")).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "Copy Cline sign-in code" })).toBeInTheDocument()
	})

	it("lifts the code out of the device flow's wording, which has no colon", () => {
		render(
			<ClineAuthStatus message="Enter code ABCD-EFGH in the browser to finish signing in (the code expires in about 5 minutes)." />,
		)

		expect(screen.getByText("ABCD-EFGH")).toBeInTheDocument()
	})

	it("shows a dead code as a sentence rather than dressing it up as a code", () => {
		render(<ClineAuthStatus message="That sign-in code expired before it was approved. Tap Sign in for a new one." />)

		expect(screen.getByText(/expired before it was approved/)).toBeInTheDocument()
		expect(screen.queryByRole("button", { name: "Copy Cline sign-in code" })).not.toBeInTheDocument()
	})
})
