/**
 * `Thumbnails`: the composer preview, the task card and the user rows all render their attachments through this,
 * and every one of them is tappable. The tap tests live here because the two things a tap can do both matter: the
 * RPC it makes, and the reason it answers with when the host refuses - a refusal that reached only the console made
 * an Android tap look ignored, on a phone where the refusals (a closed Termux gate, a missing viewer) are common.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import Thumbnails from "../Thumbnails"

const mocks = vi.hoisted(() => ({
	openImage: vi.fn(),
	openFile: vi.fn(),
}))

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: {
		openImage: mocks.openImage,
		openFile: mocks.openFile,
	},
}))

const IMAGE = "data:image/png;base64,aGVsbG8="

describe("Thumbnails", () => {
	beforeEach(() => {
		mocks.openImage.mockReset()
		mocks.openFile.mockReset()
	})

	it("opens an image thumbnail through FileService/openImage with its data URL", async () => {
		mocks.openImage.mockResolvedValue({})

		render(<Thumbnails files={[]} images={[IMAGE]} />)
		fireEvent.click(screen.getByAltText("Thumbnail image-1"))

		await waitFor(() => expect(mocks.openImage).toHaveBeenCalledTimes(1))
		const request = mocks.openImage.mock.calls[0]?.[0] as { value?: string }
		expect(request.value).toBe(IMAGE)
		expect(screen.queryByTestId("thumbnails-open-error")).toBeNull()
	})

	it("names the reason under the thumbnails when the host refuses the tap", async () => {
		mocks.openImage.mockRejectedValue(
			new Error("Could not open /w/.cline/uploads/open-images/temp_image_1.png: termux-open: allow-external-apps"),
		)

		render(<Thumbnails files={[]} images={[IMAGE]} />)
		fireEvent.click(screen.getByAltText("Thumbnail image-1"))

		const line = await screen.findByTestId("thumbnails-open-error")
		expect(line).toHaveTextContent("allow-external-apps")
	})

	it("opens a file chip through FileService/openFile and reports a refusal the same way", async () => {
		mocks.openFile.mockRejectedValue(new Error("openFileRelativePath was given no path to open"))

		render(<Thumbnails files={["src/a.ts"]} images={[]} />)
		fireEvent.click(screen.getByTitle("a.ts"))

		expect(await screen.findByTestId("thumbnails-open-error")).toHaveTextContent("no path to open")
	})

	it("clears a previous refusal when the next tap is made", async () => {
		mocks.openImage.mockRejectedValueOnce(new Error("first refusal"))
		mocks.openImage.mockResolvedValue({})

		render(<Thumbnails files={[]} images={[IMAGE]} />)
		const thumb = screen.getByAltText("Thumbnail image-1")
		fireEvent.click(thumb)
		await screen.findByTestId("thumbnails-open-error")

		fireEvent.click(thumb)
		await waitFor(() => expect(screen.queryByTestId("thumbnails-open-error")).toBeNull())
	})
})
