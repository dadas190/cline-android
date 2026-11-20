/**
 * `apply_patch` against an execution target: copy the file in, patch it here, copy it back.
 *
 * The SDK's patch engine reads and writes through `node:fs/promises`. On a phone that is the wrong filesystem twice
 * over — the workspace lives in Termux's app-private home (another UID) or on a machine reached over SSH — so the tool
 * shipped disabled, which also left GPT/Codex/OpenAI models with no writer at all (`model-tool-routing.ts` disables
 * `editor` for them). The engine exposes `PatchFileSystem`, its only contact with a disk, so this supplies one backed by
 * `ExecutionBackend` and the real parser keeps doing the real work: hunk matching, fuzz, line-ending restoration,
 * multi-file adds/moves/deletes. Reimplementing that here would be a second source of truth about what a patch means.
 *
 * There is no local copy on the phone and no scp involved: `readBytes`/`writeBytes` already move bytes as base64 in
 * chunks sized under `MAX_ARG_STRLEN`, decode into a temp file, and rename over the target — so a write is atomic on the
 * target and never appears half-written. A local scratch file would only add a place for content to leak (this app's own
 * storage is world-readable to a rooted device) without buying anything the transport does not already do.
 *
 * Two properties worth keeping in mind:
 *
 * - **Containment.** `backend.exec()` takes an arbitrary script and checks no paths, so every operation here re-checks
 *   containment under `workspaceRoot` — the same rule `assertPath` applies to the typed methods. A patch naming
 *   `/data/data/com.termux/files/home/.ssh/authorized_keys` is refused before a command is composed.
 * - **Honest failures.** A read that fails for a reason other than "not there" (transport down, permission denied) throws
 *   rather than returning null: the engine treats null as "no such file", and an ADD would then overwrite a file it only
 *   failed to read.
 */

import { isInsidePath, normalizeTargetPath, shq } from "./shell";
import { ExecutionTargetError, type ExecutionBackend, type WriteExpectations } from "./types";

/**
 * Structural mirror of `PatchFileSystem` from `@cline/core`.
 *
 * Declared here rather than imported: `@cline/*` stays external in this bundle so the package builds and tests with no
 * SDK present (`esbuild.mjs`). `core-entry.ts` is where the real type meets this one, and it will stop compiling if the
 * two drift.
 */
export interface TargetPatchFileSystem {
	readFile(path: string): Promise<string | null>;
	mkdirp(path: string): Promise<void>;
	writeFile(path: string, content: string): Promise<void>;
	remove(path: string): Promise<void>;
}

/**
 * The tool context the SDK passes an executor, mirrored structurally because `@cline/*` stays external in this bundle.
 * Only the fields `AgentToolContext` requires are named; the patch engine ignores all of them.
 */
export interface ApplyPatchCallContext {
	agentId: string;
	iteration: number;
	cwd?: string;
	signal?: AbortSignal;
}

/**
 * The core bundle's `createApplyPatchExecutor({ fs })`, curried down to what boot.js can hand across the JSVM seam.
 *
 * The factory has to come from the core bundle because the patch engine lives there; the filesystem it gets back is this
 * module's, built from the live execution backend.
 */
export type ApplyPatchExecutorFactory = (
	fs: TargetPatchFileSystem,
) => (input: { input: string }, cwd: string, context: ApplyPatchCallContext) => Promise<string>;

/** A path that exists in the target but is not a readable file is "not there" as far as a patch is concerned. */
const MISSING_CODES = new Set(["not_found", "is_directory", "not_a_file"]);

export interface TargetPatchFileSystemOptions {
	/** Receives one line per applied change so Logcat shows what a patch did, not just that it returned. */
	log?: (message: string) => void;
}

export function createTargetPatchFileSystem(
	backend: ExecutionBackend,
	options: TargetPatchFileSystemOptions = {},
): TargetPatchFileSystem {
	const workspaceRoot = backend.profile.workspaceRoot;

	/**
	 * What each file looked like when the engine read it, so its write can be checked against that.
	 *
	 * The patch engine reads a file, rewrites it in memory, and writes the whole thing back — and on this host the gap
	 * between those two operations is seconds of round trips rather than a millisecond. Anything that touched the file in
	 * that window (an editor in Termux, a build regenerating it) would otherwise be reverted with no indication. Cleared
	 * per path once its write lands.
	 */
	const readState = new Map<string, WriteExpectations>();

	/** Normalise and contain: nothing here may reach outside the workspace the user picked. */
	function inside(path: string): string {
		const target = normalizeTargetPath(path);
		if (!isInsidePath(workspaceRoot, target)) {
			throw new ExecutionTargetError(
				"outside_workspace",
				`${target} is outside the workspace root ${workspaceRoot}`,
				backend.profile.id,
			);
		}
		return target;
	}

	/** Run a small script and turn a nonzero exit into an error the model can act on. */
	async function runChecked(script: string, description: string): Promise<void> {
		const result = await backend.exec({ command: script });
		if (result.exitCode !== 0) {
			const detail = (result.stderr || "").trim() || `exit ${result.exitCode}`;
			throw new Error(`${description}: ${detail}`);
		}
	}

	return {
		async readFile(path) {
			const target = inside(path);
			try {
				// The state-aware read costs nothing extra — a byte read already stats the file — and it is what lets the
				// matching write refuse to overwrite someone else's change.
				const read = backend.readBytesWithState
					? await backend.readBytesWithState(target)
					: { bytes: await backend.readBytes(target), state: {} };
				readState.set(target, read.state);
				options.log?.(`apply_patch read ${target} (${read.bytes.byteLength} bytes)`);
				// UTF-8, like the Node default. A file in another encoding round-trips lossily here exactly as it would on
				// a desktop; the patch engine never claims binary safety.
				return new TextDecoder().decode(read.bytes);
			} catch (error) {
				if (error instanceof ExecutionTargetError && MISSING_CODES.has(error.code)) {
					return null;
				}
				throw error;
			}
		},

		async mkdirp(path) {
			const dir = inside(path);
			await runChecked(`mkdir -p ${shq(dir)}`, `Could not create ${dir}`);
		},

		async writeFile(path, content) {
			const target = inside(path);
			const bytes = new TextEncoder().encode(content);
			const expectations = readState.get(target);
			const { bytesWritten } = await backend.writeBytes(target, bytes, expectations);
			readState.delete(target);
			options.log?.(`apply_patch wrote ${target} (${bytesWritten} bytes)`);
		},

		async remove(path) {
			const target = inside(path);
			await runChecked(`rm -f -- ${shq(target)}`, `Could not delete ${target}`);
			readState.delete(target);
			options.log?.(`apply_patch deleted ${target}`);
		},
	};
}
