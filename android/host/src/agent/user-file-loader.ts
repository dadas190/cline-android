/**
 * How a user-attached file becomes the text the model reads.
 *
 * The SDK's default loader (`loadUserFileContent` in `runtime/host/local/user-files.ts`) resolves the
 * composer's upload paths — workspace-relative, e.g. `.cline/uploads/notes.md` — against the **process** cwd
 * and reads with the host's own `fs`. On Android neither half holds: the Javet process's cwd is `/`, and the
 * bytes live on the execution target, reachable only through the transports every tool call uses. The result
 * was that every attachment reached the model as an error row instead of its content.
 *
 * This loader is that host's answer, injected through `ClineCoreOptions.userFileContentLoader`: resolve
 * against the workspace root the tools themselves resolve against, then read through the active target —
 * byte-exact, whatever transport it is (Termux, proot distro, SSH).
 */
import type { ExecutionBackend } from "../exec/types";

/**
 * The same ceiling as the SDK's local loader: past it a file is never read into context, and the model gets
 * a clear error instead of a prompt that would not fit. Read one byte past the ceiling so a truncating
 * transport is detected rather than silently accepted.
 */
export const MAX_USER_FILE_BYTES = 20 * 1_000 * 1_024;

export interface UserFileLoaderDeps {
	/** The active target. Read per call: workspaces attach, detach, and switch while the host lives. */
	target: () => ExecutionBackend | null;
	/** The root relative attachment paths resolve against. Empty until a workspace attaches. */
	workspaceRoot: () => string;
}

export function createUserFileLoader(deps: UserFileLoaderDeps): (path: string) => Promise<string> {
	return async (path: string): Promise<string> => {
		const target = deps.target();
		if (!target) {
			throw new Error("Cannot read the attached file: no execution target is attached.");
		}
		// The composer attaches workspace-relative paths; the SDK default resolved them against the process
		// cwd. Resolve them the way every tool call resolves them instead. Absolute paths pass through.
		const root = deps.workspaceRoot().replace(/\/+$/, "");
		const absolute = path.startsWith("/") ? path : root ? `${root}/${path}` : path;
		const bytes = await target.readBytes(absolute, MAX_USER_FILE_BYTES + 1);
		if (bytes.byteLength > MAX_USER_FILE_BYTES) {
			throw new Error("File is too large to read into context.");
		}
		// `Buffer` rather than `TextDecoder`: the host bundle runs under Javet's node environment, where
		// Buffer is guaranteed (the shims use it) and TextDecoder is not.
		const content = Buffer.from(bytes).toString("utf8");
		// The same binary guard as the SDK's loader: a NUL in the decoded text means this is not text, and a
		// transcript full of replacement characters helps nobody.
		if (content.includes("\u0000")) {
			throw new Error("Cannot read binary file into context.");
		}
		return content;
	};
}