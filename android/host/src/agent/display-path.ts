/**
 * Paths as the transcript should show them.
 *
 * The model and the execution target speak absolute paths, and on Termux that means something like
 * `/data/data/com.termux/files/home/proj/src/a.ts` — forty-odd characters of prefix before any real name, repeated on
 * every row of a chat built for a six-inch screen. `apps/vscode/src/sdk/message-translator.ts` has the same problem on
 * desktop and solves it by relativizing to the workspace before the row is built; this is that function ported, so the
 * phone shows `src/a.ts`. A path outside the workspace keeps its absolute form: a file that does not belong to the
 * project must not be shown as if it did.
 *
 * Only POSIX matters here — every path arrives off a Termux or SSH target — so the desktop's Windows-drive and
 * desktop-folder special cases have no counterpart and are deliberately left out. Backslashes are still folded, since
 * a model writes them into paths for an SSH target often enough.
 */

/** The apply-patch line prefixes that introduce a path. Mirrors `PATCH_MARKERS` in `@cline/core`. */
const PATCH_PATH_MARKERS = ["*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "] as const;

/**
 * Say-tool payloads whose `path` names a file or directory on the execution target. Copied from the same list in
 * `message-translator.ts`; MCP and command rows are absent because their text is not a path.
 */
export const FILESYSTEM_PATH_TOOLS: ReadonlySet<string> = new Set([
	"readFile",
	"listFilesTopLevel",
	"listFilesRecursive",
	"listCodeDefinitionNames",
	"searchFiles",
	"webFetch",
	"newFileCreated",
	"editedExistingFile",
	"fileDeleted",
]);

/** The part of a say-tool payload this module can rewrite. */
export interface DisplayPathTool {
	tool: string;
	path?: string;
	content?: string;
	diff?: string;
}

function normalizeSlashes(value: string): string {
	return value.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

function basename(path: string): string {
	const parts = path.split("/").filter(Boolean);
	return parts[parts.length - 1] ?? path;
}

/** Collapse `.` and `..` segments. Absolute paths keep their leading slash; relative ones stay relative. */
function normalizePath(value: string): string {
	const absolute = value.startsWith("/");
	const out: string[] = [];
	for (const segment of value.split("/")) {
		if (!segment || segment === ".") {
			continue;
		}
		if (segment === "..") {
			if (out.length > 0 && out[out.length - 1] !== "..") {
				out.pop();
				continue;
			}
			if (absolute) {
				continue;
			}
		}
		out.push(segment);
	}
	const joined = out.join("/");
	return absolute ? `/${joined}` : joined || ".";
}

/** Resolve `path` against `root` when it is relative, so containment can be decided on absolute forms. */
function resolveAgainstRoot(path: string, root: string): string {
	if (path.startsWith("/")) {
		return normalizePath(path);
	}
	return normalizePath(`${root.replace(/\/+$/, "")}/${path}`);
}

function isInsideRoot(absolutePath: string, root: string): boolean {
	const trimmedRoot = root.replace(/\/+$/, "");
	if (absolutePath === trimmedRoot) {
		return true;
	}
	return absolutePath.startsWith(`${trimmedRoot}/`);
}

/**
 * The path a row should display: relative to `cwd` when the file lives in the workspace, otherwise unchanged. Returns
 * the input untouched when either side is missing or meaningless — and the root itself falls back to its basename,
 * which is the only thing about it worth showing.
 */
export function toDisplayPath(rawPath: string | undefined, cwd: string | undefined): string | undefined {
	if (!rawPath) {
		return rawPath;
	}
	const normalized = normalizeSlashes(rawPath.trim());
	if (!normalized || normalized === ".") {
		return rawPath;
	}
	if (!cwd) {
		return normalized;
	}
	const root = normalizeSlashes(cwd).replace(/\/+$/, "") || "/";
	if (root === "/") {
		return normalized.replace(/^\/+/, "") || normalized;
	}
	const absolute = resolveAgainstRoot(normalized, root);
	if (!isInsideRoot(absolute, root)) {
		return normalized;
	}
	const relative = absolute.substring(root.length).replace(/^\/+/, "");
	return relative || basename(absolute);
}

/** Relativize the file paths inside an apply-patch body, leaving every other line byte-for-byte intact. */
export function relativizePatchPaths(patch: string | undefined, cwd: string | undefined): string | undefined {
	if (!patch || !cwd) {
		return patch;
	}
	return patch
		.split("\n")
		.map((line) => {
			const marker = PATCH_PATH_MARKERS.find((m) => line.startsWith(m));
			if (!marker) {
				return line;
			}
			return marker + (toDisplayPath(line.substring(marker.length).trim(), cwd) ?? "");
		})
		.join("\n");
}

/** The absolute form of a path, for an "open this" target handed back to the host. */
export function toOpenTarget(rawPath: string | undefined, cwd: string | undefined): string | undefined {
	if (!rawPath) {
		return rawPath;
	}
	const normalized = normalizeSlashes(rawPath.trim());
	if (!normalized || normalized.startsWith("/") || !cwd) {
		return normalized || rawPath;
	}
	return resolveAgainstRoot(normalized, cwd);
}

/**
 * Apply the display rules to one say-tool payload. Same shape as the desktop's `toDisplaySayTool`: the path becomes
 * workspace-relative and a patch body's file lines follow it, while a read row keeps an absolute `content` for
 * whatever opens the file — the card calls `FileService/openFile` with that field.
 */
export function toDisplaySayTool<T extends DisplayPathTool>(tool: T, cwd?: string): T {
	if (!cwd || !FILESYSTEM_PATH_TOOLS.has(tool.tool)) {
		return tool;
	}
	const displayPath = toDisplayPath(tool.path, cwd);
	switch (tool.tool) {
		case "readFile":
			return Object.assign({}, tool, { path: displayPath, content: toOpenTarget(tool.path, cwd) });
		case "listFilesTopLevel":
		case "listFilesRecursive":
		case "listCodeDefinitionNames":
		case "searchFiles":
		case "webFetch":
			return Object.assign({}, tool, { path: displayPath });
		default:
			return Object.assign({}, tool, {
				content: relativizePatchPaths(tool.content, cwd),
				path: displayPath,
				diff: relativizePatchPaths(tool.diff, cwd),
			});
	}
}

