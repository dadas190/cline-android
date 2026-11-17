/**
 * FileService: opening the files the transcript talks about.
 *
 * Two doors, mirroring the desktop's two handlers (`apps/vscode/src/core/controller/file/openFile.ts` and
 * `openFileRelativePath.ts`). `openFile` takes the path as given — a read card sends the absolute target it was built
 * from — and `openFileRelativePath` takes a workspace-relative one, which is what a diff header shows now that
 * `agent/display-path.ts` shortens paths for the screen. Both end at the same place: an absolute path on the
 * execution target handed to whatever opens files there.
 *
 * Why this exists: with the methods unregistered, every tap on a filename rejected with
 * "No handler for FileService/openFileRelativePath" and the page swallowed it, so the affordance looked broken. An
 * error frame that names what is missing (no workspace, no target, no viewer) is the same failure made visible — the
 * treatment `openUrl` and `copyToClipboard` already get in `boot-services.ts`.
 */

import { isInsidePath, posixPath } from "../../exec/shell";
import type { RpcRouter } from "../router";

export interface FileOpenDeps {
	/**
	 * Hand an absolute target-side path to the thing that can display it. Omit it and both RPCs answer with a
	 * sentence instead of opening — see `exec/open-file.ts` for what a real host supplies.
	 */
	openFile?: (absolutePath: string) => void | Promise<void>;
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
