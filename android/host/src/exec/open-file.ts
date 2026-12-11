/**
 * Opening a file for the user.
 *
 * Every path the transcript shows lives on the execution target — inside an in-app distro's rootfs, which is
 * app-private storage, or on another machine altogether — so a tap cannot simply hand a path to Android's viewer.
 * Both cases have an honest answer in this build, and this file gives it instead of a tap that appears to do nothing:
 *
 *  - **An in-app distro's file** does exist on this phone, but under a path no other app (and no Android viewer) can
 *    read. Handing it over means the app opening its own storage through a `content://` Uri — the FileProvider route
 *    the plan schedules; until then the tap says exactly that.
 *  - **A remote file** has no local existence at all, and inventing a path for it would only produce a confusing
 *    "no app can open this" where the truth is "the file is not on this device".
 *
 * The failure is loud by design: `exec` throws when the target refuses the command, and a missing viewer or file comes
 * back as a nonzero exit with the reason. Both reach the page as an error frame instead of silence.
 */

import type { ExecutionBackend, ExecutionTargetProfile } from "./types";

/** A tap should feel instant; a chooser that has not appeared by then is not going to. */
const OPEN_TIMEOUT_MS = 15_000;

export interface FileOpenerDeps {
	/**
	 * The workspace target, for the profile (its kind and distro) — read at call time rather than captured: boot wires
	 * the RPC layer before the execution target exists, and a tap cannot happen until after it does. Undefined means
	 * this build has no shell at all.
	 */
	backend(): ExecutionBackend | undefined;
	log?: (message: string) => void;
}

/**
 * The command that shows this file on the phone, or why it cannot be shown.
 *
 * A proot workspace's paths are guest paths inside app-private storage: real bytes on this phone, but nowhere an
 * Android viewer can read them yet (see the file header). An SSH workspace's file has no local existence at all, and
 * inventing a path for it would only produce a confusing "no app can open this" where the truth is "the file is not on
 * this device".
 */
export function openCommandFor(
	profile: ExecutionTargetProfile,
	absolutePath: string,
): { command: string; shownAs?: string } | { error: string } {
	if (profile.kind === "ssh") {
		const where = profile.ssh?.host ? `on ${profile.ssh.host}` : "on the SSH server";
		return {
			error: `${absolutePath} lives ${where}, not on this phone, so there is nothing for Android to open. Copy it off the server first (for example with scp from your own machine).`,
		};
	}
	return {
		error:
			`${absolutePath} is inside the "${profile.prootDistro ?? "distro"}" workspace, which lives in this app's private storage — ` +
			"no viewer on Android can read it there yet. Opening files from an in-app distro arrives with the built-in file viewer; " +
			"until then, copy the file out of the workspace or work with it in the chat.",
	};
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

		const plan = openCommandFor(backend.profile, absolutePath);
		if ("error" in plan) {
			deps.log?.(`refusing to open ${absolutePath}: ${plan.error}`);
			throw new Error(plan.error);
		}
		// The phone runs it, not the workspace: an open command hands a file to Android, which is the one job the
		// execution target itself cannot do.
		const runner = backend;

		let result;
		try {
			result = await runner.exec({ command: plan.command, timeoutMs: OPEN_TIMEOUT_MS });
		} catch (error) {
			// The target refusing the channel lands here, and its own message is the useful one.
			throw new Error(`Could not open ${absolutePath}: ${messageOf(error)}`);
		}

		if (result.exitCode !== 0) {
			const reason = firstLine(result.stderr) || firstLine(result.stdout) || `exit code ${result.exitCode}`;
			deps.log?.(`open failed for ${absolutePath}: ${reason}`);
			throw new Error(`Could not open ${absolutePath}: ${reason}`);
		}
		deps.log?.(`opened ${plan.shownAs ?? absolutePath}`);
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
