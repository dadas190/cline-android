/**
 * Extension → MIME type, for handing a stored attachment to Android with a type it can resolve: `ACTION_VIEW` with
 * `application/octet-stream` resolves to nothing on most devices, while `application/pdf` or `image/jpeg` opens the
 * viewer the user already has. An extension not in the list gets the fallback and Android's own "no app" message
 * explains the rest — better than a guess that sends a PDF to a text editor.
 */
const BY_EXTENSION: Readonly<Record<string, string>> = {
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	heic: "image/heic",
	heif: "image/heif",
	avif: "image/avif",
	txt: "text/plain",
	md: "text/markdown",
	csv: "text/csv",
	tsv: "text/tab-separated-values",
	json: "application/json",
	jsonc: "application/json",
	xml: "application/xml",
	yaml: "application/yaml",
	yml: "application/yaml",
	log: "text/plain",
	html: "text/html",
	htm: "text/html",
	css: "text/css",
	js: "text/javascript",
	mjs: "text/javascript",
	ts: "text/typescript",
	py: "text/x-python",
	rs: "text/x-rust",
	go: "text/x-go",
	sh: "application/x-sh",
	sql: "text/x-sql",
	zip: "application/zip",
	gz: "application/gzip",
	tar: "application/x-tar",
	apk: "application/vnd.android.package-archive",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	ogg: "audio/ogg",
	flac: "audio/flac",
	mp4: "video/mp4",
	mkv: "video/x-matroska",
	webm: "video/webm",
	mov: "video/quicktime",
	doc: "application/msword",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xls: "application/vnd.ms-excel",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	ppt: "application/vnd.ms-powerpoint",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	odt: "application/vnd.oasis.opendocument.text",
};

/** What Android does with an extension it does not know: try anyway with a generic binary type. */
export const FALLBACK_MIME = "application/octet-stream";

/** The MIME type for a file name's extension, case-insensitively, or the fallback when there is none. */
export function mimeForFileName(fileName: string): string {
	const dot = fileName.lastIndexOf(".");
	if (dot < 0 || dot === fileName.length - 1) {
		return FALLBACK_MIME;
	}
	return BY_EXTENSION[fileName.slice(dot + 1).toLowerCase()] ?? FALLBACK_MIME;
}