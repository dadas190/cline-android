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
import { UploadFilesRequest } from "@shared/proto/cline/file"
import { FileServiceClient } from "@/services/grpc-client"

/**
 * Mirrors the desktop's picker (`src/integrations/misc/process-files.ts`): the same kinds of file, so the `+` button
 * offers what a person expects it to offer on every platform.
 */
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"]
const DOCUMENT_EXTENSIONS = ["xml", "json", "txt", "log", "md", "docx", "ipynb", "pdf", "xlsx", "csv"]

/**
 * Keep in step with `MAX_UPLOAD_BYTES` on the host: reading a 40 MB video into a base64 string stalls a phone with
 * nothing on screen, and the host would refuse it anyway. Catching it here means the file is named in the console
 * instead of disappearing.
 */
export const MAX_PICKED_FILE_BYTES = 8 * 1024 * 1024

/** What an `<input accept>` should offer, given whether the model can see images. */
export function acceptAttribute(acceptImages: boolean): string {
	const documents = DOCUMENT_EXTENSIONS.map((extension) => `.${extension}`).join(",")
	return acceptImages ? `image/*,${IMAGE_EXTENSIONS.map((e) => `.${e}`).join(",")},${documents}` : documents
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
	return new Promise((resolve, reject) => {
		const reader = new FileReader()
		reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`))
		reader.onload = () => {
			const result = typeof reader.result === "string" ? reader.result : ""
			const comma = result.indexOf(",")
			resolve(comma === -1 ? "" : result.slice(comma + 1))
		}
		reader.readAsDataURL(file)
	})
}

export interface AttachedPickedFiles {
	images: string[]
	files: string[]
	/** Names that could not be attached, with the reason — logged by the caller rather than swallowed. */
	rejected: string[]
}

/**
 * Sort a pick into inline images and uploads, and put the uploads where the agent can reach them.
 *
 * Separate from the input element because this is the half carrying the rules: the size ceiling, what counts as an
 * image when the model cannot see one, and what happens when the host refuses the write.
 */
export async function attachPickedFiles(files: readonly File[], acceptImages: boolean): Promise<AttachedPickedFiles> {
	const images: string[] = []
	const uploads: { name: string; mimeType: string; dataBase64: string }[] = []
	const rejected: string[] = []

	for (const file of files) {
		if (file.size > MAX_PICKED_FILE_BYTES) {
			rejected.push(`${file.name} (${Math.ceil(file.size / (1024 * 1024))} MB is over the limit)`)
			continue
		}
		const image = isImageFile(file)
		if (image && !acceptImages) {
			rejected.push(`${file.name} (this model cannot see images)`)
			continue
		}
		try {
			const base64 = await readAsBase64(file)
			if (!base64) {
				throw new Error("read nothing from it")
			}
			if (image) {
				images.push(`data:${file.type || "image/png"};base64,${base64}`)
			} else {
				uploads.push({ name: file.name, mimeType: file.type, dataBase64: base64 })
			}
		} catch (error) {
			rejected.push(`${file.name} (${error instanceof Error ? error.message : String(error)})`)
		}
	}

	if (uploads.length === 0) {
		return { images, files: [], rejected }
	}

	try {
		const response = await FileServiceClient.uploadFiles(UploadFilesRequest.create({ files: uploads }))
		return { images, files: response.values2 ?? [], rejected }
	} catch (error) {
		// The bytes were read and the host would not take them — no workspace attached, or the write failed. Name every
		// file that is missing rather than letting a silent failure look like the `+` button does nothing.
		const reason = error instanceof Error ? error.message : String(error)
		return { images, files: [], rejected: [...rejected, ...uploads.map((upload) => `${upload.name} (${reason})`)] }
	}
}

/**
 * Open the platform's file sheet and wait for what came back out of it.
 *
 * Chromium fires `cancel` on an abandoned picker; a WebView that does not leaves this pending, which is harmless —
 * nothing awaits it but the click handler, and the next tap builds a fresh input, exactly as any web form behaves.
 */
export function openDeviceFilePicker(acceptImages: boolean): Promise<File[]> {
	return new Promise((resolve) => {
		const input = document.createElement("input")
		input.type = "file"
		input.multiple = true
		input.accept = acceptAttribute(acceptImages)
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
	const picked = await openDeviceFilePicker(acceptImages)
	if (picked.length === 0) {
		return StringArrays.create({ values1: [], values2: [] })
	}
	const attached = await attachPickedFiles(picked, acceptImages)
	if (attached.rejected.length > 0) {
		console.error("Some picked files were not attached:", attached.rejected.join("; "))
	}
	return StringArrays.create({ values1: attached.images, values2: attached.files })
}
