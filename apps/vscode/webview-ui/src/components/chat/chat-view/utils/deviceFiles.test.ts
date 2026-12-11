import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: { uploadFiles: vi.fn() },
}))

import { FileServiceClient } from "@/services/grpc-client"
import {
	acceptAttribute,
	attachPickedFiles,
	isImageFile,
	MAX_PICKED_FILE_BYTES,
	readAsBase64,
	readAsBase64WithProgress,
} from "./deviceFiles"

const uploadFiles = vi.mocked(FileServiceClient.uploadFiles)

function textFile(name: string, contents = "hello"): File {
	return new File([contents], name, { type: "text/plain" })
}

/** jsdom computes `size` from the blob, so an oversized pick has to be fabricated. */
function withSize(file: File, size: number): File {
	Object.defineProperty(file, "size", { value: size })
	return file
}

beforeEach(() => {
	uploadFiles.mockReset()
})

describe("what the file sheet offers", () => {
	it("offers pictures only to a model that can see them", () => {
		const withImages = acceptAttribute(true)
		expect(withImages).toContain("image/*")
		expect(withImages).toContain(".md")

		const documentsOnly = acceptAttribute(false)
		expect(documentsOnly).not.toContain("image")
		expect(documentsOnly).toContain(".json")
	})
})

describe("telling a picture from a document", () => {
	it("trusts the mime type", () => {
		expect(isImageFile(new File(["x"], "shot", { type: "image/png" }))).toBe(true)
		expect(isImageFile(textFile("notes.txt"))).toBe(false)
	})

	it("falls back to the extension when the picker reports no type", () => {
		// A content:// pick often arrives with an empty mime type, and capital extensions are common off a camera.
		expect(isImageFile(new File(["x"], "IMG_0421.JPG", { type: "" }))).toBe(true)
		expect(isImageFile(new File(["x"], "report.PDF", { type: "" }))).toBe(false)
	})
})

describe("reading bytes", () => {
	it("hands back the payload without the data url wrapper", async () => {
		const base64 = await readAsBase64(textFile("notes.txt", "hi"))
		expect(base64).toBe(btoa("hi"))
	})

	it("reports the whole file after one read when it fits in a chunk", async () => {
		const seen: number[] = []
		const base64 = await readAsBase64WithProgress(textFile("notes.txt", "hi"), (loaded) => seen.push(loaded))
		expect(base64).toBe(btoa("hi"))
		expect(seen).toEqual([2])
	})

	it("reads a file bigger than one chunk in slices and reports each offset", async () => {
		// 500 KiB is past the 192 KiB chunk: three reads at 192, 384 and 500 KiB. The slices must rejoin
		// exactly — the chunk size is a multiple of three so base64 padding never lands mid-stream.
		const chunk = 3 * 64 * 1024
		const contents = "x".repeat(500 * 1024)
		const seen: number[] = []
		const base64 = await readAsBase64WithProgress(textFile("big.txt", contents), (loaded) => seen.push(loaded))
		expect(seen).toEqual([chunk, 2 * chunk, contents.length])
		expect(base64).toBe(btoa(contents))
	})
})

describe("attaching a pick", () => {
	it("writes documents into the workspace and returns the paths the host answered", async () => {
		uploadFiles.mockResolvedValue({ values1: [], values2: [".cline/uploads/notes.txt"] } as never)

		const attached = await attachPickedFiles([textFile("notes.txt")], true)

		expect(uploadFiles).toHaveBeenCalledTimes(1)
		const request = uploadFiles.mock.calls[0][0]
		expect(request.files).toHaveLength(1)
		expect(request.files[0].name).toBe("notes.txt")
		expect(request.files[0].dataBase64).toBe(btoa("hello"))
		expect(attached.files).toEqual([".cline/uploads/notes.txt"])
		expect(attached.images).toEqual([])
		expect(attached.rejected).toEqual([])
	})

	it("sends each document in its own request, in pick order", async () => {
		// One request per file is deliberate: the composer's progress describes the file the wire is actually
		// moving, and one refused file no longer takes the whole batch's paths down with it.
		uploadFiles.mockImplementation(async (request) => ({ values1: [], values2: [request.files[0].name] }) as never)

		const attached = await attachPickedFiles([textFile("a.txt"), textFile("b.txt")], true)

		expect(uploadFiles).toHaveBeenCalledTimes(2)
		expect(uploadFiles.mock.calls[0][0].files.map((file) => file.name)).toEqual(["a.txt"])
		expect(uploadFiles.mock.calls[1][0].files.map((file) => file.name)).toEqual(["b.txt"])
		expect(attached.files).toEqual(["a.txt", "b.txt"])
	})

	it("sends a picture to the model inline instead of writing it to disk", async () => {
		const attached = await attachPickedFiles([new File(["bits"], "shot.png", { type: "image/png" })], true)

		expect(uploadFiles).not.toHaveBeenCalled()
		expect(attached.images).toHaveLength(1)
		expect(attached.images[0].startsWith("data:image/png;base64,")).toBe(true)
		expect(attached.files).toEqual([])
	})

	it("refuses a picture for a model that cannot see it, rather than uploading it as a mystery blob", async () => {
		const attached = await attachPickedFiles([new File(["bits"], "shot.png", { type: "image/png" })], false)

		expect(uploadFiles).not.toHaveBeenCalled()
		expect(attached.images).toEqual([])
		expect(attached.rejected).toEqual(["shot.png (this model cannot see images)"])
	})

	it("names a file that is too big instead of reading it into a freeze", async () => {
		const attached = await attachPickedFiles([withSize(textFile("huge.log"), MAX_PICKED_FILE_BYTES + 1)], true)

		expect(uploadFiles).not.toHaveBeenCalled()
		expect(attached.rejected[0]).toContain("huge.log")
		expect(attached.rejected[0]).toContain("over the limit")
	})

	it("reports every document the host would not take", async () => {
		uploadFiles.mockRejectedValue(new Error("No workspace folder is attached") as never)

		const attached = await attachPickedFiles([textFile("a.txt"), textFile("b.txt")], true)

		expect(attached.files).toEqual([])
		expect(attached.rejected).toEqual(["a.txt (No workspace folder is attached)", "b.txt (No workspace folder is attached)"])
	})

	it("keeps the file that landed when the next one is refused", async () => {
		// Per-file sends mean a partial pick stays partial: the paths that did land are returned, and only
		// the refusal is named.
		uploadFiles
			.mockResolvedValueOnce({ values1: [], values2: ["a.txt"] } as never)
			.mockRejectedValueOnce(new Error("disk full") as never)

		const attached = await attachPickedFiles([textFile("a.txt"), textFile("b.txt")], true)

		expect(attached.files).toEqual(["a.txt"])
		expect(attached.rejected).toEqual(["b.txt (disk full)"])
	})

	it("keeps the pictures that did work when the documents fail", async () => {
		uploadFiles.mockRejectedValue(new Error("disk full") as never)

		const attached = await attachPickedFiles([new File(["bits"], "shot.png", { type: "image/png" }), textFile("a.txt")], true)

		expect(attached.images).toHaveLength(1)
		expect(attached.files).toEqual([])
		expect(attached.rejected).toEqual(["a.txt (disk full)"])
	})
})
