/**
 * Opening a file for the user.
 *
 * Every path the transcript shows lives on the execution target — under Termux's private storage — so the app cannot
 * build an Android `content://` Uri for it: that would mean reading bytes it has no right to. `termux-open` is the
 * sanctioned door. It ships with Termux, resolves the path where the file actually is, and asks Android for the
 * registered viewer or editor, which is exactly what tapping a filename should do.
 *
 * That route inherits every gate the shell has — the RUN_COMMAND permission, Termux's `allow-external-apps` setting,
 * and Termux having been opened at least once (see README, "Termux setup"). All of them fail loudly rather than
 * quietly: `exec` throws when Termux refuses the command, and a missing viewer or file comes back as a nonzero exit
 * with the reason on stderr. Both reach the page as an error frame instead of a tap that appears to do nothing.
 */

import { shq } from "./shell";
import type { ExecutionBackend } from "./types";

/** A tap should feel instant; a chooser that has not appeared by then is not going to. */
const OPEN_TIMEOUT_MS = 15_000;

export interface FileOpenerDeps {
	/**
	 * The target to run on, read at call time rather than captured: boot wires the RPC layer before the execution
	 * target exists, and a tap cannot happen until after it does. Undefined means this build has no shell at all.
	 */
	backend(): ExecutionBackend | undefined;
	log?: (message: string) => void;
}

/** Hand a path to the device's registered viewer/editor. Throws with what went wrong when it cannot. */
export function createFileOpener(deps: FileOpenerDeps): (absolutePath: string) => Promise<void> {
	return async (absolutePath: string): Promise<void> => {
		const backend = deps.backend();
		if (!backend) {
			throw new Error(
				`Cannot open ${absolutePath}: this host has no execution target, and files live on the target rather than in the app.`,
			);
		}

		let result;
		try {
			result = await backend.exec({ command: `termux-open ${shq(absolutePath)}`, timeoutMs: OPEN_TIMEOUT_MS });
		} catch (error) {
			// Termux refusing the channel (its setup gates) lands here, and its own message is the useful one.
			throw new Error(`Could not open ${absolutePath}: ${messageOf(error)}`);
		}

		if (result.exitCode !== 0) {
			const reason = firstLine(result.stderr) || firstLine(result.stdout) || `exit code ${result.exitCode}`;
			deps.log?.(`termux-open failed for ${absolutePath}: ${reason}`);
			throw new Error(`Could not open ${absolutePath}: ${reason}`);
		}
		deps.log?.(`opened ${absolutePath}`);
	};
}

function messageOf(error: unknown): string {
	if (error instanceof Error && error.message) {
		return error.message;
	}
	return String(error);
}

function firstLine(text: string | undefined): string {
	return (text ?? "").trim().split("\n")[0]?.trim() ?? "";
}
