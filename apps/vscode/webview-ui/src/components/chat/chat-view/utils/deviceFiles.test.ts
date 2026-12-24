import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: {
		uploadFiles: vi.fn(),
		beginUpload: vi.fn(),
		pushUploadChunk: vi.fn(),
		endUpload: vi.fn(),
	},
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
const beginUpload = vi.mocked(FileServiceClient.beginUpload)
const pushUploadChunk = vi.mocked(FileServiceClient.pushUploadChunk)
const endUpload = vi.mocked(FileServiceClient.endUpload)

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
	beginUpload.mockReset()
	pushUploadChunk.mockReset()
	endUpload.mockReset()
})

describe("what the file sheet offers", () => {
	it("offers every file, because an attachment becomes a workspace file here rather than inline text", () => {
		// The desktop narrows its picker to the types it can extract into context; this flow writes the pick into
		// the workspace and lets the agent's tools read it, so there is no type the sheet should refuse. A curated
		// list here is exactly what made a .zip unattachable.
		expect(acceptAttribute()).toBe("*/*")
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

	it("uploads an archive — a type the old curated list left out — into the workspace", async () => {
		// The reported case. A .zip is on no text-extraction list, and on Android that list does not apply anyway:
		// the pick lands in the workspace like any other file, for the agent's tools to read.
		uploadFiles.mockResolvedValue({ values1: [], values2: [".cline/uploads/photos.zip"] } as never)
		const archive = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "photos.zip", { type: "application/zip" })

		const attached = await attachPickedFiles([archive], true)

		expect(uploadFiles).toHaveBeenCalledTimes(1)
		expect(uploadFiles.mock.calls[0][0].files[0].name).toBe("photos.zip")
		expect(attached.files).toEqual([".cline/uploads/photos.zip"])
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

describe("streaming a large pick", () => {
	// The threshold is 8 MB: at or below it a pick rides the proven single request; above it, the one frame that
	// would carry it whole is the thing this app cannot survive, so it goes as begin + slices + end instead.
	const bigFile = (name: string, megabytes: number) =>
		new File(["x".repeat(megabytes * 1024 * 1024)], name, { type: "application/octet-stream" })

	it("sends a pick over the threshold in slices and returns the host's path", async () => {
		const file = bigFile("big.bin", 9)
		beginUpload.mockResolvedValue({ sessionId: "ups-1" } as never)
		pushUploadChunk.mockResolvedValue({} as never)
		endUpload.mockResolvedValue({ values1: [], values2: [".cline/uploads/big.bin"] } as never)

		const attached = await attachPickedFiles([file], true)

		expect(uploadFiles).not.toHaveBeenCalled()
		expect(beginUpload).toHaveBeenCalledTimes(1)
		const beginRequest = beginUpload.mock.calls[0][0]
		expect(beginRequest.name).toBe("big.bin")
		expect(beginRequest.totalBytes).toBe(file.size)
		// Every chunk but possibly the last is a whole number of 4-char groups — the cut that survives being
		// decoded piece by piece — and full chunks are exactly the agreed slice size.
		const chunks = pushUploadChunk.mock.calls.map((call) => call[0].dataBase64)
		expect(chunks.length).toBeGreaterThan(1)
		for (const chunk of chunks.slice(0, -1)) {
			expect(chunk.length).toBe(768 * 1024)
			expect(chunk.length % 4).toBe(0)
		}
		// The slices rejoin to the file's own encoding: no character dropped or duplicated at a cut.
		expect(chunks.join("")).toBe(btoa("x".repeat(9 * 1024 * 1024)))
		expect(endUpload).toHaveBeenCalledTimes(1)
		expect(endUpload.mock.calls[0][0].sessionId).toBe("ups-1")
		expect(attached.files).toEqual([".cline/uploads/big.bin"])
		expect(attached.rejected).toEqual([])
	})

	it("keeps the single-request path for a pick at or below the threshold", async () => {
		uploadFiles.mockResolvedValue({ values1: [], values2: [".cline/uploads/notes.txt"] } as never)

		const attached = await attachPickedFiles([textFile("notes.txt")], true)

		expect(uploadFiles).toHaveBeenCalledTimes(1)
		expect(beginUpload).not.toHaveBeenCalled()
		expect(attached.files).toEqual([".cline/uploads/notes.txt"])
	})

	it("ends the session again when a chunk failed, so the host drops the temp", async () => {
		const file = bigFile("big.bin", 9)
		beginUpload.mockResolvedValue({ sessionId: "ups-9" } as never)
		pushUploadChunk.mockRejectedValue(new Error("bridge hiccup") as never)
		endUpload.mockResolvedValue({ values1: [], values2: [] } as never)

		const attached = await attachPickedFiles([file], true)

		// The cleanup end is the host's refusal channel for a short upload — whatever it answers, the original
		// error is the one the composer names.
		expect(attached.files).toEqual([])
		expect(attached.rejected).toEqual(["big.bin (bridge hiccup)"])
		expect(endUpload).toHaveBeenCalledTimes(1)
	})

	it("names a file the host would not open a session for", async () => {
		const file = bigFile("big.bin", 9)
		beginUpload.mockRejectedValue(new Error("no execution target is attached") as never)

		const attached = await attachPickedFiles([file], true)

		expect(attached.rejected).toEqual(["big.bin (no execution target is attached)"])
		expect(pushUploadChunk).not.toHaveBeenCalled()
		// No session was ever opened, so there is nothing to clean up — and no cleanup to attempt.
		expect(endUpload).not.toHaveBeenCalled()
	})
})
