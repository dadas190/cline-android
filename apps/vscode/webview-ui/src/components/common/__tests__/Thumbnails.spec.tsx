/**
 * `Thumbnails`: the composer preview, the task card and the user rows all render their attachments through this,
 * and every one of them is tappable. A tap enlarges the image in the app — the bytes are already in the page, and a
 * device without a viewer app (an SSH workspace's phone, for one) has nowhere else to put them — while handing the
 * image to an external viewer is an explicit action inside the preview. Both the preview and the refusals it can
 * collect are tested here: a refusal that reached only the console made an Android tap look ignored, on a phone
 * where the refusals (a closed gate, a missing viewer) are common.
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

	it("enlarges an image thumbnail in the app without asking the host", async () => {
		render(<Thumbnails files={[]} images={[IMAGE]} />)
		fireEvent.click(screen.getByAltText("Thumbnail image-1"))

		const lightbox = await screen.findByTestId("image-lightbox")
		expect(lightbox.querySelector("img")).toHaveAttribute("src", IMAGE)
		// No round trip: the data URL the page already holds is the image, whatever kind of workspace this is.
		expect(mocks.openImage).not.toHaveBeenCalled()
	})

	it("hands the image to an external viewer on request and closes the preview when it takes it", async () => {
		mocks.openImage.mockResolvedValue({})

		render(<Thumbnails files={[]} images={[IMAGE]} />)
		fireEvent.click(screen.getByAltText("Thumbnail image-1"))
		fireEvent.click(screen.getByTestId("lightbox-open-external"))

		await waitFor(() => expect(mocks.openImage).toHaveBeenCalledTimes(1))
		const request = mocks.openImage.mock.calls[0]?.[0] as { value?: string }
		expect(request.value).toBe(IMAGE)
		await waitFor(() => expect(screen.queryByTestId("image-lightbox")).toBeNull())
		expect(screen.queryByTestId("thumbnails-open-error")).toBeNull()
	})

	it("names the reason inside the preview when the host refuses the external open", async () => {
		mocks.openImage.mockRejectedValue(
			new Error("Could not open /tmp/cline-open-images/temp_image_1.png: termux-open: not found"),
		)

		render(<Thumbnails files={[]} images={[IMAGE]} />)
		fireEvent.click(screen.getByAltText("Thumbnail image-1"))
		fireEvent.click(screen.getByTestId("lightbox-open-external"))

		expect(await screen.findByTestId("lightbox-open-error")).toHaveTextContent("termux-open: not found")
		expect(screen.getByTestId("image-lightbox")).toBeTruthy()

		// Closing the preview leaves the reason where the tap happened, under the thumbnails.
		fireEvent.click(screen.getByTestId("lightbox-close"))
		expect(await screen.findByTestId("thumbnails-open-error")).toHaveTextContent("termux-open: not found")
	})

	it("clears a previous refusal when the next external open is attempted", async () => {
		mocks.openImage.mockRejectedValueOnce(new Error("first refusal"))
		mocks.openImage.mockResolvedValue({})

		render(<Thumbnails files={[]} images={[IMAGE]} />)
		fireEvent.click(screen.getByAltText("Thumbnail image-1"))
		fireEvent.click(screen.getByTestId("lightbox-open-external"))
		await screen.findByTestId("lightbox-open-error")

		fireEvent.click(screen.getByTestId("lightbox-open-external"))
		await waitFor(() => expect(screen.queryByTestId("image-lightbox")).toBeNull())
		expect(screen.queryByTestId("thumbnails-open-error")).toBeNull()
	})

	it("closes the preview on its close button and on Escape", async () => {
		render(<Thumbnails files={[]} images={[IMAGE]} />)
		fireEvent.click(screen.getByAltText("Thumbnail image-1"))
		expect(screen.getByTestId("image-lightbox")).toBeTruthy()
		fireEvent.click(screen.getByTestId("lightbox-close"))
		expect(screen.queryByTestId("image-lightbox")).toBeNull()

		fireEvent.click(screen.getByAltText("Thumbnail image-1"))
		fireEvent.keyDown(window, { key: "Escape" })
		expect(screen.queryByTestId("image-lightbox")).toBeNull()
	})

	it("opens a file chip through FileService/openFile and reports a refusal the same way", async () => {
		mocks.openFile.mockRejectedValue(new Error("openFileRelativePath was given no path to open"))

		render(<Thumbnails files={["src/a.ts"]} images={[]} />)
		fireEvent.click(screen.getByTitle("a.ts"))

		expect(await screen.findByTestId("thumbnails-open-error")).toHaveTextContent("no path to open")
	})
})
