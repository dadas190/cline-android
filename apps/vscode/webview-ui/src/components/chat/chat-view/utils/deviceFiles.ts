/**
 * Picking a file on a device that shares no filesystem with the workspace.
 *
 * On desktop the extension host and the project live on the same disk, so `FileService.selectFiles` can hand back a
 * path and the page is done. A standalone build (Android) has no such luck: its picker is the OS storage framework,
 * which returns bytes behind a URI only the app may open, and an agent working in Termux, a distro, or over SSH cannot
 * read that URI. So the page reads the bytes itself — images go to the model inline exactly as a pasted screenshot
 * does, and every other file is handed to `FileService.uploadFiles`, which writes it under `<workspace>/.cline/uploads`
 * and answers a workspace-relative path the composer attaches like any other file.
 */
import { StringArrays } from "@shared/proto/cline/common"
import { BeginUploadRequest, EndUploadRequest, PushUploadChunkRequest, UploadFilesRequest } from "@shared/proto/cline/file"
import { subscribeTransferProgress } from "@/services/android-native"
import { FileServiceClient } from "@/services/grpc-client"
import { attachmentProgress } from "./attachmentProgress"

/**
 * The extensions that count as a picture when a pick arrives without a usable MIME type (see [isImageFile]): a
 * `content://` pick often reports an empty type, and camera photos carry capitalised extensions. This is the only
 * type list left in this module — the sheet itself offers every file (see [acceptAttribute]).
 */
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"]

/**
 * Keep in step with `MAX_UPLOAD_BYTES` on the host. A pick is read into a base64 string in the page (in slices,
 * with progress, so a large file shows movement rather than freezing), so this ceiling is really a memory ceiling:
 * 100 MB of file is ~133 MB of base64 held while it is read and handed over. Catching an over-limit file here
 * names it in the composer instead of letting it disappear.
 */
export const MAX_PICKED_FILE_BYTES = 100 * 1024 * 1024

/**
 * Files at or below this size travel in one `uploadFiles` request — the proven path: one round trip, no session
 * ceremony. Above it the pick streams instead, because the single frame that would carry it whole is the one
 * thing this app cannot survive: a frame is duplicated across the webview↔host bridge and the heap is 256 MB,
 * and frames of 21-47 MB crashed it four times in an hour. 8 MB is where the single-request path was already
 * proven, so nothing that works today changes shape and nothing risky keeps its old one.
 */
const STREAM_UPLOAD_THRESHOLD_BYTES = 8 * 1024 * 1024

/**
 * How much base64 one `pushUploadChunk` carries. A multiple of four on purpose — base64 groups are independent
 * 4-character blocks, so a cut there is the one cut that survives being decoded piece by piece — and the same
 * size the host's image streams use, so both directions of the bridge move identically.
 */
const UPLOAD_CHUNK_CHARS = 768 * 1024

/**
 * What the `<input accept>` offers: every file type, via the wildcard that matches anything.
 *
 * The desktop narrows its picker to the types `extract-text.ts` can turn into inline context, because a desktop
 * attachment is inlined as text — a type it cannot extract it cannot attach. An Android attachment is not inlined:
 * it is written into the workspace under `.cline/uploads` and read by the agent's own tools, so a `.zip`, a
 * `.sqlite` or an `.apk` is exactly as attachable as a `.txt`. Narrowing the sheet would import a constraint this
 * flow does not have — which is how a `.zip` ended up unattachable.
 *
 * The rules that do apply here — the size ceiling, and pictures for a model that cannot see them — are enforced
 * when the pick is attached ([attachPickedFiles]), where each can name the file it refused.
 */
export function acceptAttribute(): string {
	return "*/*"
}

/** A picked file the model can be shown directly, rather than pointed at. */
export function isImageFile(file: File): boolean {
	if (file.type.startsWith("image/")) {
		return true
	}
	const extension = file.name.split(".").pop()?.toLowerCase() ?? ""
	return IMAGE_EXTENSIONS.includes(extension)
}

/** A file's bytes as base64, without the `data:` prefix the reader wraps them in. */
export function readAsBase64(file: File): Promise<string> {
	return readAsBase64WithProgress(file, () => {})
}

/**
 * How much of a file one read takes. A multiple of three on purpose: base64 encodes three-byte groups, and a chunk
 * boundary that splits one would make each chunk's encoding independently padded — concatenating them would no
 * longer be the file's encoding. 192 KiB keeps an 8 MB pick at ~43 reads, frequent enough for a smooth percentage.
 */
const READ_CHUNK_BYTES = 3 * 64 * 1024

/**
 * A file's bytes as base64, read in slices so a large pick reports progress instead of going silent.
 *
 * One `readAsDataURL` of the whole file is the simplest reader and the worst fit for a phone: an 8 MB pick sits
 * with nothing on screen for as long as the storage takes, and "nothing on screen" is indistinguishable from
 * "the button did nothing". Slicing reads the same bytes through the same API — each slice's base64 joins the next
 * exactly, because the slice size is a multiple of three — and hands the caller the offset after every slice.
 */
export function readAsBase64WithProgress(file: File, onProgress: (loadedBytes: number) => void): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: string[] = []
		let offset = 0
		const readNext = () => {
			const end = Math.min(offset + READ_CHUNK_BYTES, file.size)
			const reader = new FileReader()
			reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`))
			reader.onload = () => {
				const result = typeof reader.result === "string" ? reader.result : ""
				const comma = result.indexOf(",")
				chunks.push(comma === -1 ? "" : result.slice(comma + 1))
				offset = end
				onProgress(offset)
				if (offset < file.size) {
					readNext()
				} else {
					resolve(chunks.join(""))
				}
			}
			reader.readAsDataURL(file.slice(offset, end))
		}
		readNext()
	})
}

export interface AttachedPickedFiles {
	images: string[]
	files: string[]
	/** Names that could not be attached, with the reason — logged by the caller rather than swallowed. */
	rejected: string[]
}

/** One `uploadFiles` request for one file: the host answers with the workspace-relative path it wrote. */
async function uploadOnce(file: File, base64: string): Promise<string[]> {
	const response = await FileServiceClient.uploadFiles(
		UploadFilesRequest.create({
			files: [{ name: file.name, mimeType: file.type, dataBase64: base64 }],
		}),
	)
	const landed = response.values2 ?? []
	if (landed.length === 0) {
		throw new Error("the host wrote nothing")
	}
	return landed
}

/**
 * Push a large pick into the workspace in slices: `beginUpload` opens a session whose temp copy lands on the
 * phone's disk, each chunk is appended by one small frame (every ack is the backpressure that keeps the queue
 * from filling), and `endUpload` verifies the file is exactly what was announced, moves it in one command, and
 * answers its path.
 *
 * Progress needs nothing here: the app frames the temp write and the move as transfer progress, and the store
 * matches those frames to this file by the total size `beginUpload` announced.
 */
async function streamUploadFile(file: File, base64: string): Promise<string[]> {
	const begin = await FileServiceClient.beginUpload(
		BeginUploadRequest.create({ name: file.name, mimeType: file.type, totalBytes: file.size }),
	)
	const sessionId = begin.sessionId
	if (!sessionId) {
		throw new Error("the host opened no upload session")
	}
	try {
		for (let offset = 0; offset < base64.length; offset += UPLOAD_CHUNK_CHARS) {
			await FileServiceClient.pushUploadChunk(
				PushUploadChunkRequest.create({
					sessionId,
					dataBase64: base64.slice(offset, offset + UPLOAD_CHUNK_CHARS),
				}),
			)
		}
		const done = await FileServiceClient.endUpload(EndUploadRequest.create({ sessionId }))
		const landed = done.values2 ?? []
		if (landed.length === 0) {
			throw new Error("the host wrote nothing")
		}
		return landed
	} catch (error) {
		// The session's temp file must not outlive the attempt: ending again makes the host drop it — a short
		// upload is refused there, and that refusal is what cleans up — and the original error is the one to show.
		try {
			await FileServiceClient.endUpload(EndUploadRequest.create({ sessionId }))
		} catch {
			// Best effort: the host's own prune of old attachment temps is the backstop for a cleanup that cannot land.
		}
		throw error
	}
}

/**
 * Sort a pick into inline images and uploads, and put the uploads where the agent can reach them.
 *
 * Separate from the input element because this is the half carrying the rules: the size ceiling, what counts as an
 * image when the model cannot see one, and what happens when the host refuses the write.
 *
 * Files are processed one at a time — read, then send, then the next — and every stage reports into
 * [attachmentProgress], because the alternative this replaces showed nothing at all until the last byte landed: a
 * large pick read as a dead button, which is how the same file ends up picked three times. Sequential also keeps
 * the progress honest — the composer's percentage always describes the file the wire is actually moving — and keeps
 * one file's payload in memory at a time while the next waits its turn.
 */
export async function attachPickedFiles(files: readonly File[], acceptImages: boolean): Promise<AttachedPickedFiles> {
	const images: string[] = []
	const writtenPaths: string[] = []
	const rejected: string[] = []

	// The app frames transfer progress while it moves bytes; the store matches frames to the in-flight upload by
	// total size. Subscribed for the whole pass, so a frame that lands between files is simply unmatched and ignored.
	const unsubscribeTransferProgress = subscribeTransferProgress((bytesSent, totalBytes) => {
		attachmentProgress.transferProgress(bytesSent, totalBytes)
	})

	const reject = (reason: string) => {
		rejected.push(reason)
		// Visible, not just console: a picked file that quietly did not attach is the complaint this replaces.
		attachmentProgress.reportIssue(reason)
	}

	try {
		for (const file of files) {
			if (file.size > MAX_PICKED_FILE_BYTES) {
				reject(`${file.name} (${Math.ceil(file.size / (1024 * 1024))} MB is over the limit)`)
				continue
			}
			const image = isImageFile(file)
			if (image && !acceptImages) {
				reject(`${file.name} (this model cannot see images)`)
				continue
			}
			const trackedId = attachmentProgress.begin(file.name, file.size)
			try {
				const base64 = await readAsBase64WithProgress(file, (loadedBytes) => {
					attachmentProgress.setReadProgress(trackedId, loadedBytes)
				})
				if (!base64) {
					throw new Error("read nothing from it")
				}
				if (image) {
					images.push(`data:${file.type || "image/png"};base64,${base64}`)
					attachmentProgress.remove(trackedId)
					continue
				}
				attachmentProgress.beginSending(trackedId)
				// One file per hand-off: the host answers with the path this file landed at, so a failure names
				// this file alone instead of taking the batch down with it. A large pick streams in slices —
				// the single frame that would carry it whole is the one thing this app cannot survive.
				const landed =
					file.size > STREAM_UPLOAD_THRESHOLD_BYTES
						? await streamUploadFile(file, base64)
						: await uploadOnce(file, base64)
				writtenPaths.push(...landed)
				attachmentProgress.remove(trackedId)
			} catch (error) {
				reject(`${file.name} (${error instanceof Error ? error.message : String(error)})`)
				attachmentProgress.remove(trackedId)
			}
		}
	} finally {
		unsubscribeTransferProgress()
	}

	return { images, files: writtenPaths, rejected }
}

/**
 * Open the platform's file sheet and wait for what came back out of it.
 *
 * Chromium fires `cancel` on an abandoned picker; a WebView that does not leaves this pending, which is harmless —
 * nothing awaits it but the click handler, and the next tap builds a fresh input, exactly as any web form behaves.
 */
export function openDeviceFilePicker(): Promise<File[]> {
	return new Promise((resolve) => {
		const input = document.createElement("input")
		input.type = "file"
		input.multiple = true
		input.accept = acceptAttribute()
		// The page has no visible affordance for an input: keep it out of layout and out of the tab order.
		input.style.position = "fixed"
		input.style.left = "-9999px"
		input.setAttribute("aria-hidden", "true")

		const finish = (files: File[]) => {
			input.removeEventListener("change", onChange)
			input.removeEventListener("cancel", onCancel)
			input.remove()
			resolve(files)
		}
		function onChange() {
			finish(Array.from(input.files ?? []))
		}
		function onCancel() {
			finish([])
		}

		input.addEventListener("change", onChange)
		input.addEventListener("cancel", onCancel)
		document.body.appendChild(input)
		input.click()
	})
}

/**
 * The `+` button on a standalone build. It answers the same shape as the `selectFiles` RPC it stands in for, so the
 * caller's slot limits and image-first ordering never need to know which picker produced them.
 */
export async function selectDeviceFilesAndImages(acceptImages: boolean): Promise<StringArrays> {
	const picked = await openDeviceFilePicker()
	if (picked.length === 0) {
		return StringArrays.create({ values1: [], values2: [] })
	}
	const attached = await attachPickedFiles(picked, acceptImages)
	if (attached.rejected.length > 0) {
		console.error("Some picked files were not attached:", attached.rejected.join("; "))
	}
	return StringArrays.create({ values1: attached.images, values2: attached.files })
}
