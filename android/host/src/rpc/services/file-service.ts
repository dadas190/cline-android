/**
 * FileService: opening the files the transcript talks about.
 *
 * Two doors, mirroring the desktop's two handlers (`apps/vscode/src/core/controller/file/openFile.ts` and
 * `openFileRelativePath.ts`). `openFile` takes the path as given — a read card sends the absolute target it was built
 * from — and `openFileRelativePath` takes a workspace-relative one, which is what a diff header shows now that
 * `agent/display-path.ts` shortens paths for the screen. Both end at the same place: an absolute path on the
 * execution target handed to whatever opens files there.
 *
 * The third door is `openImage`, the desktop's data-URI image reveal
 * (`apps/vscode/src/core/controller/file/openImage.ts`): a thumbnail tap — composer preview, task card, user row,
 * browser-session screenshot, mermaid preview — hands the page's base64 image with no path behind it, so the bytes
 * are staged first. Desktop drops them in `os.tmpdir()` and opens that without consulting the project; so does this
 * host, in Termux's temp directory, through `stageImage` + `openLocalFile` — the bytes came from the phone, so they
 * are staged on the phone, whatever kind of workspace the project is.
 *
 * Why this exists: with the methods unregistered, every tap on a filename rejected with
 * "No handler for FileService/openFileRelativePath" and the page swallowed it, so the affordance looked broken. An
 * error frame that names what is missing (no workspace, no target, no viewer) is the same failure made visible — the
 * treatment `openUrl` and `copyToClipboard` already get in `boot-services.ts`.
 */

import { decodeBase64 } from "../../exec/payload";
import { isInsidePath, posixPath } from "../../exec/shell";
import type { RpcRouter } from "../router";
import { MAX_UPLOAD_BYTES } from "./file-upload";

export interface FileOpenDeps {
	/**
	 * Hand an absolute target-side path to the thing that can display it. Omit it and both RPCs answer with a
	 * sentence instead of opening — see `exec/open-file.ts` for what a real host supplies.
	 */
	openFile?: (absolutePath: string) => void | Promise<void>;
	/**
	 * Put bytes the page handed us — the data-URL image a thumbnail tap carries — somewhere the phone's viewer can
	 * read, and answer with that absolute phone path. The bytes never lived in the workspace (they came from the
	 * phone), so staging consults the workspace root not at all: an SSH workspace has nowhere local to put them, and
	 * a proot guest path means nothing to `termux-open` anyway. Omit it and `openImage` answers that this build
	 * cannot, like every other missing door here.
	 */
	stageImage?: (fileName: string, data: Uint8Array) => Promise<string>;
	/**
	 * Open a phone-local path — what `stageImage` produced — with the device's viewer, with no profile mapping: the
	 * path never passed through the workspace, so there is nothing to map. Omit it and `openImage` answers that this
	 * build cannot open images.
	 */
	openLocalFile?: (absolutePath: string) => void | Promise<void>;
	/**
	 * The workspace relative paths resolve against. This must be the same value the rows were shortened against
	 * (`primaryWorkspaceRoot`), or a tap on `src/a.ts` looks for the file in the wrong place.
	 */
	workspaceRoot(): string;
	log?: (message: string) => void;
}

export function registerFileService(router: RpcRouter, deps: FileOpenDeps): void {
	router.registerUnary("FileService", "openFile", (message: { value?: string }) =>
		openPath(message?.value, { method: "openFile", relativeToRoot: false }, deps),
	);
	router.registerUnary("FileService", "openFileRelativePath", (message: { value?: string }) =>
		openPath(message?.value, { method: "openFileRelativePath", relativeToRoot: true }, deps),
	);
	router.registerUnary("FileService", "openImage", (message: { value?: string }) => openImage(message?.value, deps));
}

/**
 * A tap on an image thumbnail. The page sends a data URL, so there is no file to open yet: decode it, stage it
 * where the opener can resolve it, and go through the same door as a tapped filename — proot mapping and the
 * no-opener refusal included.
 */
export async function openImage(value: string | undefined, deps: FileOpenDeps): Promise<Record<string, never>> {
	const raw = value?.trim();
	if (!raw) {
		throw new Error("openImage was given no image to open");
	}
	const matches = raw.match(/^data:image\/([a-zA-Z]+);base64,(.+)$/);
	if (!matches) {
		// Desktop's refusal word for word (`apps/vscode/src/integrations/misc/open-file.ts`): the page only ever
		// sends image data URLs here, so anything else means the caller lost its payload, not that a second kind of
		// image exists.
		throw new Error("Invalid data URI format");
	}
	// The regex guarantees both groups; the defaults only satisfy the indexed-access type.
	const [, format = "", base64Data = ""] = matches;
	const data = decodeBase64(base64Data);
	if (data.byteLength > MAX_UPLOAD_BYTES) {
		const mib = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
		throw new Error(
			`openImage was given ${mib(data.byteLength)} MiB of image; the ceiling is ${mib(MAX_UPLOAD_BYTES)} MiB.`,
		);
	}
	if (!deps.stageImage) {
		throw new Error("This build cannot open images: no way to stage a data-URL image where a viewer can read it.");
	}
	if (!deps.openLocalFile) {
		throw new Error("This build cannot open images: no phone channel to hand a staged path to.");
	}
	// Staged files accumulate under Termux's temp directory the way desktop's accumulate in its tmpdir: a viewer
	// opens them asynchronously, so nothing here may delete one early.
	const staged = await deps.stageImage(`temp_image_${Date.now()}.${format}`, data);
	await deps.openLocalFile(staged);
	return {};
}

/** Resolve the request to an absolute target path and open it. Exported for tests of the resolution rules. */
export async function openPath(
	value: string | undefined,
	{ method, relativeToRoot }: { method: string; relativeToRoot: boolean },
	deps: FileOpenDeps,
): Promise<Record<string, never>> {
	const raw = value?.trim();
	if (!raw) {
		throw new Error(`${method} was given no path to open`);
	}

	const root = deps.workspaceRoot()?.trim() ?? "";
	const absolute = resolveOpenTarget(raw, root, relativeToRoot, method);

	if (!deps.openFile) {
		throw new Error(
			`This build cannot open files: no file opener is attached. The path would be ${absolute}.`,
		);
	}
	deps.log?.(`${method}: ${absolute}`);
	await deps.openFile(absolute);
	return {};
}

/**
 * Turn a request path into an absolute one on the target.
 *
 * Relative input resolves against the workspace, and a relative path that walks out of it (`../../etc/passwd`) is
 * refused: the row that displayed it claimed it belonged to the project, and on this host the opener runs with the
 * app's own rights on the device, so "the transcript asked for it" is not a permission. An absolute path is taken at
 * face value — the read card legitimately points at files outside the workspace (a home-directory `AGENTS.md`), and
 * the desktop opens those too.
 */
export function resolveOpenTarget(
	raw: string,
	root: string,
	relativeToRoot: boolean,
	method = "openFile",
): string {
	if (!raw.startsWith("/")) {
		if (!root) {
			throw new Error(`${method} was given "${raw}" and there is no workspace to resolve it against`);
		}
		const joined = posixPath.normalize(posixPath.join(root, raw));
		if (!isInsidePath(root, joined)) {
			throw new Error(`"${raw}" resolves outside the workspace (${joined}); refusing to open it`);
		}
		return joined;
	}
	const normalized = posixPath.normalize(raw);
	if (relativeToRoot && root && !isInsidePath(root, normalized)) {
		throw new Error(`"${raw}" is outside the workspace (${normalized}); refusing to open it`);
	}
	return normalized;
}
