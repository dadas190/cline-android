/**
 * `cline.FileService/beginUpload` + `pushUploadChunk` + `endUpload` — the chunked spelling of a picked-file upload,
 * for a file too large to cross the webview↔host bridge in one frame.
 *
 * `uploadFiles` carries a pick as base64 inside a single JSON frame, and frames that large have crashed this app:
 * a frame is duplicated across the bridge and the heap is 256 MB, so anything past ~15 MB of payload was a gamble.
 * The ceiling people actually want is 100 MB, so the page reads a large pick into memory itself (where ~133 MB of
 * base64 in JS is survivable) and pushes it here in 768 KiB slices: each slice lands on the phone's disk through
 * the same attachment-stream store the image opens use, and `endUpload` moves the finished file into the workspace
 * in one command — a loopback `stageFile` slot or an sftp `writeFile` op — so no layer in between ever holds the
 * whole file.
 *
 * The session is the protocol's memory: `beginUpload` opens one and answers its id, `pushUploadChunk` appends to
 * it, `endUpload` verifies exactly what was announced arrived, moves it, and drops the temp. A session that ends
 * short is refused and cleaned up — a truncated file quietly moved where tools read it is the failure this whole
 * design exists to avoid.
 */
import type { RpcRouter } from "../router";
import {
	MAX_UPLOAD_BYTES,
	sanitizeUploadName,
	uniqueUploadDestination,
	UPLOAD_DIRECTORY,
	type UploadTarget,
} from "./file-upload";

const SERVICE = "FileService";

/**
 * The phone-side temp store, as `javet-entry`'s bridge exposes it (`attachmentStreams`): every method answers ""
 * for success or a sentence to show for failure, synchronously, and `begin` answers JSON `{dest}` — the phone path
 * the session writes to — or `{error}`. `sink` is absent here because the move leg reads the temp back over
 * loopback (`stageFile`) rather than into a slot.
 */
export interface UploadTempStreams {
	begin(sessionId: string, fileName: string, mime: string, totalBytes: number): string;
	push(sessionId: string, dataBase64: string): string;
	abort(sessionId: string): string;
}

export interface UploadSessionDeps {
	/** The temp store, or undefined on an app build without it. Read lazily: the router is wired before a workspace exists. */
	streams: () => UploadTempStreams | undefined;
	/** The target to write to, or null while no workspace is attached. */
	target: () => UploadTarget | null;
	workspaceRoot?: () => string;
	log?: (message: string) => void;
	/** Same contract as `FileUploadDeps.onWritten`: the `@` menu's cached listings must not outlive a new file. */
	onWritten?: (relativePaths: string[]) => void;
}

/** One open upload: where its temp lives, what it will be called, and how much of it has arrived. */
interface UploadSession {
	dest: string;
	name: string;
	totalBytes: number;
	receivedBytes: number;
}

/** Session ids are keys and log lines; a counter keeps two uploads opened in the same millisecond apart. */
let sessionCounter = 0;

/**
 * How many bytes a base64 slice carries: three per complete 4-char group, minus whatever the ending pad removes.
 * The page cuts slices on 4-char boundaries (see `UPLOAD_CHUNK_CHARS` in `deviceFiles.ts`), so only the final slice
 * can carry padding and this arithmetic never needs to decode anything to count it.
 */
function decodedChunkLength(chunk: string): number {
	const trimmed = chunk.replace(/=+$/, "");
	const groups = Math.floor(trimmed.length / 4);
	const remainder = trimmed.length % 4;
	return groups * 3 + (remainder === 2 ? 1 : remainder === 3 ? 2 : 0);
}

/** Parse the `{dest}` / `{error}` JSON an attachment-stream `begin` answers with, without throwing on a surprise. */
function parseBegin(raw: string): { dest?: string; error?: string } {
	try {
		const parsed = JSON.parse(raw) as { dest?: unknown; error?: unknown };
		return {
			...(typeof parsed.dest === "string" ? { dest: parsed.dest } : {}),
			...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
		};
	} catch {
		return { error: `the upload session answered something unparseable: ${String(raw).slice(0, 120)}` };
	}
}

/** proto3 JSON carries int64 as a string on some encoders; a byte count is read as one or the other. */
function toByteCount(value: string | number | undefined): number {
	const parsed = Number(value ?? 0);
	return Number.isFinite(parsed) ? parsed : 0;
}

/** What a streamed upload cannot proceed without, in one sentence — shared by the two places that can name it. */
function noBulkRouteSentence(totalBytes: number | undefined): string {
	const size = totalBytes === undefined ? "" : ` A ${totalBytes}-byte upload cannot finish here.`;
	return `This workspace has no route that can move a file from the phone's disk, so a streamed upload cannot finish.${size} Attach a smaller file, or switch to a workspace with a bulk route.`;
}

export function registerUploadSessionService(router: RpcRouter, deps: UploadSessionDeps): void {
	const sessions = new Map<string, UploadSession>();

	/**
	 * Every exit that would otherwise leave a session behind drops its temp file: a partial upload squatting on the
	 * phone's disk is a leak nobody notices until storage complains, and the page's own retry would then collide
	 * with it. Aborting an unknown session is fine — the store treats that as a no-op.
	 *
	 * The explicit type annotation is what makes TypeScript treat a `fail(...)` call as an unreachable end point —
	 * without it every guard below reads as "falls through", and each value the guards establish is optional again
	 * on the lines that need it.
	 */
	const fail: (sessionId: string, reason: string) => never = (sessionId, reason) => {
		deps.streams()?.abort(sessionId);
		sessions.delete(sessionId);
		throw new Error(reason);
	};

	router.registerUnary(SERVICE, "beginUpload", async (request) => {
		const payload = (request ?? {}) as {
			name?: string;
			mimeType?: string;
			mime_type?: string;
			totalBytes?: string | number;
			total_bytes?: string | number;
		};
		const streams = deps.streams();
		if (!streams) {
			throw new Error("This app build cannot stream uploads: the attachment store is not attached.");
		}
		// Both checks the move leg will make are made here, before a single slice moves: failing after 100 MB has
		// accumulated on the phone's disk is the expensive way to say what this says now.
		const target = deps.target();
		const root = deps.workspaceRoot?.()?.trim();
		if (!target || !root) {
			throw new Error(
				"Cannot begin the upload: no execution target is attached. Choose a workspace (Termux, a distro, or an SSH host) first.",
			);
		}
		if (!target.bulkWriteFromFile) {
			throw new Error(noBulkRouteSentence(undefined));
		}
		const name = sanitizeUploadName(payload.name);
		const totalBytes = toByteCount(payload.totalBytes ?? payload.total_bytes);
		if (totalBytes <= 0) {
			throw new Error(`Cannot begin an upload for "${name}": it reported no size.`);
		}
		if (totalBytes > MAX_UPLOAD_BYTES) {
			throw new Error(
				`Cannot begin an upload for "${name}": ${Math.ceil(totalBytes / (1024 * 1024))} MB is over the ${Math.ceil(
					MAX_UPLOAD_BYTES / (1024 * 1024),
				)} MB limit.`,
			);
		}
		sessionCounter += 1;
		const sessionId = `ups-${Date.now()}-${sessionCounter}`;
		// The temp carries the session's own name, not the picker's: two uploads of same-named files must not land
		// on one temp, and the workspace name is decided at `endUpload` anyway. The store requires a non-blank
		// mime, and a pick reported without one still has bytes to move.
		const mime = payload.mimeType || payload.mime_type || "application/octet-stream";
		const began = parseBegin(streams.begin(sessionId, `upload-${sessionId}`, mime, totalBytes));
		if (began.error || !began.dest) {
			throw new Error(began.error ?? `the upload session for "${name}" could not open`);
		}
		sessions.set(sessionId, { dest: began.dest, name, totalBytes, receivedBytes: 0 });
		deps.log?.(`uploadSession ${sessionId}: opened for ${name} (${totalBytes} bytes)`);
		return { sessionId };
	});

	router.registerUnary(SERVICE, "pushUploadChunk", async (request) => {
		const payload = (request ?? {}) as {
			sessionId?: string;
			session_id?: string;
			dataBase64?: string;
			data_base64?: string;
		};
		const sessionId = payload.sessionId ?? payload.session_id ?? "";
		const session = sessions.get(sessionId);
		if (!session) {
			throw new Error(`No upload session ${sessionId || "(none)"} is open — it may have ended already.`);
		}
		const chunk = payload.dataBase64 ?? payload.data_base64 ?? "";
		if (!chunk) {
			fail(sessionId, `Upload session ${sessionId} was given an empty chunk.`);
		}
		const streams = deps.streams();
		if (!streams) {
			fail(sessionId, "This app build cannot stream uploads: the attachment store is not attached.");
		}
		const error = streams.push(sessionId, chunk);
		if (error) {
			fail(sessionId, error);
		}
		session.receivedBytes += decodedChunkLength(chunk);
		if (session.totalBytes > 0 && session.receivedBytes > session.totalBytes) {
			fail(
				sessionId,
				`Upload session ${sessionId} received more than the ${session.totalBytes} bytes it announced.`,
			);
		}
		// `Empty` on purpose — the ack is the point (backpressure, and a chunk that failed rejects here rather
		// than surfacing at `endUpload` as a mysterious short file). Progress rides the app's own transfer frames,
		// which the composer matches to this file by the total announced at begin.
		return {};
	});

	router.registerUnary(SERVICE, "endUpload", async (request) => {
		const payload = (request ?? {}) as { sessionId?: string; session_id?: string };
		const sessionId = payload.sessionId ?? payload.session_id ?? "";
		const session = sessions.get(sessionId);
		if (!session) {
			throw new Error(`No upload session ${sessionId || "(none)"} is open.`);
		}
		if (session.totalBytes > 0 && session.receivedBytes !== session.totalBytes) {
			fail(
				sessionId,
				`Upload session ${sessionId} ended after ${session.receivedBytes} of ${session.totalBytes} bytes; nothing was moved.`,
			);
		}
		const target = deps.target();
		const root = deps.workspaceRoot?.()?.trim();
		if (!target || !root) {
			fail(
				sessionId,
				"Cannot save the uploaded file: no execution target is attached. Choose a workspace (Termux, a distro, or an SSH host) first.",
			);
		}
		const moveFromFile = target.bulkWriteFromFile;
		if (!moveFromFile) {
			fail(sessionId, noBulkRouteSentence(session.totalBytes));
		}
		const directory = `${root.replace(/\/+$/, "")}/${UPLOAD_DIRECTORY}`;
		const name = sanitizeUploadName(session.name);
		const relative = await uniqueUploadDestination(target, directory, name)
			.then(async (destination) => {
				await moveFromFile(destination.absolute, session.dest, session.totalBytes);
				return destination.relative;
			})
			.catch((error: unknown): never => {
				fail(
					sessionId,
					`Could not move the uploaded file into the workspace: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
		// The temp has served its purpose: `abort` is the store's delete, and raising the finished progress frame
		// is the composer's rail landing exactly where the file did.
		deps.streams()?.abort(sessionId);
		sessions.delete(sessionId);
		deps.log?.(`uploadSession ${sessionId}: moved ${name} to ${relative}`);
		deps.onWritten?.([relative]);
		return { values1: [], values2: [relative] };
	});
}