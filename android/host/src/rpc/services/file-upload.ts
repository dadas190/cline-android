/**
 * `cline.FileService/uploadFiles` — getting a file the user picked on the phone into the workspace.
 *
 * A desktop picker hands back a path, so `selectFiles` is enough there. Android's storage framework hands back bytes
 * behind a `content://` URI only the app can read, and an agent working in Termux, a distro, or over SSH cannot open
 * that — so the webview passes the bytes here and this service puts them where tools can reach them: under
 * `<workspace>/.cline/uploads/`, answered as a workspace-relative path the page attaches like any other file.
 *
 * Two rules shape the implementation. A pick is never overwritten (an upload that quietly replaced last week's file
 * loses data nobody agreed to lose), and nothing about a picker's filename is trusted: it can contain spaces, emoji,
 * or a path of its own.
 */
import { decodeBase64 } from "../../exec/payload";
import { DIRECT_TRANSFER_LIMIT_BYTES } from "../../exec/transfer";
import type { RpcRouter } from "../router";

const SERVICE = "FileService";

/** Where picked files land, relative to the workspace root. Dotted so it reads as tool state, not project source. */
export const UPLOAD_DIRECTORY = ".cline/uploads";

/**
 * Ceilings. A pick travels as base64 through a JSON frame and then on to the workspace, so a large file costs
 * seconds of progress on a phone rather than freezing it; these numbers bound that while accepting the documents,
 * logs, and archives people actually attach. `MAX_BATCH_BYTES` matches the per-file ceiling because the composer
 * uploads one file per request — raise it here if that ever becomes real batching.
 */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_BATCH_BYTES = 100 * 1024 * 1024;
/** Pickers report names like "Screenshot from 2025-01-01 at 09.41.22.png"; keep them usable in a shell path. */
export const MAX_NAME_LENGTH = 80;

/** The write half of an execution target, as this service needs it. */
export interface UploadTarget {
	stat(path: string): Promise<{ exists: boolean }>;
	writeBytes(path: string, data: Uint8Array): Promise<{ bytesWritten: number }>;
	/**
	 * Move a payload that is too big to be worth chunking through the command channel. Optional because not every target
	 * has a route (a remote SSH host cannot dial the phone), and `writeBytes` stays correct for anything small.
	 */
	bulkWrite?(path: string, data: Uint8Array): Promise<{ bytesWritten: number }>;
	/**
	 * Move a file that already sits on the phone's disk into `path`, whatever its size — the leg a chunked upload
	 * (`rpc/services/upload-session.ts`) finishes with, where the page's slices accumulated on the phone before this
	 * carries them out in one command. Optional for the same reason `bulkWrite` is: not every target has a route that
	 * can stream from disk, and a caller must name that rather than fall back to the heap.
	 */
	bulkWriteFromFile?(path: string, filePath: string, expectedBytes: number): Promise<{ bytesWritten: number }>;
}

/**
 * Below this, one command beats a loopback transfer: writing 4 KiB of base64 inside a `RUN_COMMAND` costs no round trip
 * that the slot dance does not also cost, and it keeps the temp-file ceremony out of the workspace. Above it, the
 * per-72-KiB chunking of `writeBytes` dominates and one fetch wins whatever the server's startup costs.
 *
 * This is deliberately the same number `TermuxRunCommandBackend.writeBytes` uses to pick its own route: an upload and a
 * patched file that are the same size should not travel differently, and a threshold decided twice drifts.
 */
export const DIRECT_WRITE_LIMIT_BYTES = DIRECT_TRANSFER_LIMIT_BYTES;

/** Which route a payload of this size should take, given what the target can do. */
export function writeRouteFor(target: UploadTarget, byteLength: number): "direct" | "bulk" {
	return target.bulkWrite && byteLength > DIRECT_WRITE_LIMIT_BYTES ? "bulk" : "direct";
}

export interface FileUploadDeps {
	/** The target to write to, or null while no workspace is attached. Read lazily: the router is wired first. */
	target: () => UploadTarget | null;
	workspaceRoot?: () => string;
	log?: (message: string) => void;
	/**
	 * Called with the workspace-relative paths after files land, so the `@` menu's cached listings can be dropped.
	 * Without this a file uploaded seconds ago stays invisible to mention search until its cache entry ages out.
	 */
	onWritten?: (relativePaths: string[]) => void;
}

/** `UploadedFile` as it arrives over JSON — both the camelCase and snake_case spellings of each optional field. */
export interface UploadFilePayload {
	name?: string;
	mimeType?: string;
	mime_type?: string;
	dataBase64?: string;
	data_base64?: string;
}

/** Keep a name short without losing what it is: the stem gives way, the extension does not. */
function clampName(name: string): string {
	if (name.length <= MAX_NAME_LENGTH) {
		return name;
	}
	const dot = name.lastIndexOf(".");
	const extension = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
	return `${name.slice(0, Math.max(1, MAX_NAME_LENGTH - extension.length))}${extension}`;
}

/**
 * Turn whatever the picker reported into a single safe path segment.
 *
 * A `content://` URI's last segment is often already a filename, but it can be an opaque id, a Windows-style path, or
 * contain characters Termux's shell would treat specially. Everything that could escape a directory or break a quoted
 * command becomes `_`; a name that is only dots (".", "..") has nothing left to keep and falls back to "upload".
 */
export function sanitizeUploadName(raw: string | undefined): string {
	const base = (raw ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
	const cleaned = base
		.replace(/[\u0000-\u001f<>:"|?*]/g, "_")
		.replace(/^\.+$/, "")
		.trim();
	return clampName(cleaned) || "upload";
}
/** A decided destination for one picked file: its path in the workspace, and on the target. */
export interface UploadDestination {
	relative: string;
	absolute: string;
}

/**
 * Pick a name in `directory` that nothing is using yet.
 *
 * Stat-then-write races with any other writer of the same path, but this RPC is the only one, and the alternative (a
 * random suffix on every upload) makes the mention unreadable. 50 attempts covers someone attaching `invoice.pdf`
 * repeatedly; past that, asking them to rename one beats silently overwriting it.
 */
export async function uniqueUploadDestination(
	target: Pick<UploadTarget, "stat">,
	directory: string,
	name: string,
): Promise<UploadDestination> {
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const extension = dot > 0 ? name.slice(dot) : "";
	for (let attempt = 1; attempt <= 50; attempt += 1) {
		const candidate = attempt === 1 ? name : `${stem}-${attempt}${extension}`;
		const absolute = `${directory}/${candidate}`;
		const existing = await target.stat(absolute).catch(() => ({ exists: false }));
		if (!existing.exists) {
			return { relative: `${UPLOAD_DIRECTORY}/${candidate}`, absolute };
		}
	}
	throw new Error(`Too many files already named "${name}" in ${UPLOAD_DIRECTORY}; rename one and try again.`);
}

function megabytes(bytes: number): string {
	return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

export function registerFileUploadService(router: RpcRouter, deps: FileUploadDeps): void {
	router.registerUnary(SERVICE, "uploadFiles", async (request) => {
		const payload = (request ?? {}) as { files?: UploadFilePayload[] };
		const offered = payload.files ?? [];
		const target = deps.target();
		const root = deps.workspaceRoot?.()?.trim();
		if (!target || !root) {
			throw new Error(
				"Cannot save the picked file: no execution target is attached. Choose a workspace (Termux, a distro, or an SSH host) first.",
			);
		}
		if (offered.length === 0) {
			return { values1: [], values2: [] };
		}

		const directory = `${root.replace(/\/+$/, "")}/${UPLOAD_DIRECTORY}`;
		const written: string[] = [];
		const skipped: string[] = [];
		let batchBytes = 0;

		for (const file of offered) {
			const name = sanitizeUploadName(file.name);
			const encoded = file.dataBase64 ?? file.data_base64 ?? "";
			const bytes = encoded ? decodeBase64(encoded) : new Uint8Array();
			if (bytes.byteLength === 0) {
				skipped.push(`${name} (empty)`);
				continue;
			}
			if (bytes.byteLength > MAX_UPLOAD_BYTES) {
				skipped.push(`${name} (${megabytes(bytes.byteLength)}, too large)`);
				continue;
			}
			if (batchBytes + bytes.byteLength > MAX_BATCH_BYTES) {
				skipped.push(`${name} (${megabytes(bytes.byteLength)}, over the per-message limit)`);
				continue;
			}
			try {
				const destination = await uniqueUploadDestination(target, directory, name);
				// A big pick goes over loopback in one fetch; a small one is cheaper as a single command. Both end with
				// the file at the same path — only the number of round trips differs.
				if (writeRouteFor(target, bytes.byteLength) === "bulk") {
					await target.bulkWrite?.(destination.absolute, bytes);
				} else {
					await target.writeBytes(destination.absolute, bytes);
				}
				batchBytes += bytes.byteLength;
				written.push(destination.relative);
			} catch (error) {
				// One file failing must not lose the ones already written — those are attached and the agent will be
				// told their paths. Report what did not make it in the same breath.
				skipped.push(`${name} (${error instanceof Error ? error.message : String(error)})`);
			}
		}

		if (skipped.length > 0) {
			deps.log?.(`uploadFiles: skipped ${skipped.join("; ")}`);
		}
		deps.log?.(`uploadFiles: wrote ${written.length} of ${offered.length} picked file(s) to ${directory}`);

		// Whatever listing covered this workspace is now wrong: a file the `@` menu never saw exists.
		if (written.length > 0) {
			deps.onWritten?.(written);
		}

		if (written.length === 0) {
			throw new Error(
				skipped.length > 0 ? `Could not attach: ${skipped.join("; ")}` : "No file was received from the picker.",
			);
		}
		// `values1` is the images half of `StringArrays`; a picked image goes to the model inline and never reaches this
		// RPC, so it stays empty. `values2` carries workspace-relative paths — what `selectFiles` returns on a desktop
		// and what the page attaches as files, which every tool here resolves against the workspace root.
		return { values1: [], values2: written };
	});
}

