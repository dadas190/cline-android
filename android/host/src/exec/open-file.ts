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

import { prootRootfsPath } from "./target-transport";
import { shq } from "./shell";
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
	/**
	 * Termux itself, where `termux-open` must run. Omit it and the workspace backend is used, which is correct exactly
	 * when the workspace *is* Termux — for a distro or a remote host, running the open command through the transport
	 * would ask the guest (or someone else's server) to raise an Android viewer.
	 */
	device?(): ExecutionBackend | undefined;
	log?: (message: string) => void;
}

/**
 * The command that shows this file on the phone, or why it cannot be shown.
 *
 * A proot workspace's paths are guest paths, and a guest path means nothing to an Android viewer — but the same bytes
 * do exist under Termux's home, at the rootfs location, so the open command names that instead. An SSH workspace's
 * file has no local existence at all, and inventing a path for it would only produce a confusing "no app can open
 * this" where the truth is "the file is not on this device".
 */
export function openCommandFor(
	profile: ExecutionTargetProfile,
	absolutePath: string,
): { command: string; shownAs?: string } | { error: string } {
	if (profile.kind === "ssh") {
		const where = profile.ssh?.host ? `on ${profile.ssh.host}` : "on the SSH server";
		return {
			error: `${absolutePath} lives ${where}, not on this phone, so there is nothing for Android to open. Fetch it off the server first, e.g. with scp.`,
		};
	}
	if (profile.kind === "termux-proot") {
		const hostPath = prootRootfsPath(profile.prootDistro, absolutePath);
		if (!hostPath) {
			return {
				error: `Cannot open ${absolutePath}: this workspace's distro is not configured, so its guest path cannot be mapped to a file Termux can read.`,
			};
		}
		return { command: `termux-open ${shq(hostPath)}`, shownAs: hostPath };
	}
	return { command: `termux-open ${shq(absolutePath)}` };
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
		await execOpen(deps.device?.() ?? backend, plan.command, absolutePath, deps.log);
		deps.log?.(`opened ${plan.shownAs ?? absolutePath}`);
	};
}

/**
 * Open a path that already lives on the phone - a staged image tap - with the device's viewer. No profile mapping:
 * `termux-open` is handed exactly what it is given, which is what a path the workspace knows nothing about needs.
 * Desktop's counterpart stages image bytes to its own tmpdir and opens that without consulting the project, and an
 * SSH workspace has nowhere local to put them anyway, so image taps skip the mapping entirely.
 */
export function createRawOpener(deps: FileOpenerDeps): (absolutePath: string) => Promise<void> {
	return async (absolutePath: string): Promise<void> => {
		const runner = deps.device?.() ?? deps.backend();
		if (!runner) {
			throw new Error(
				`Cannot open ${absolutePath}: this host has no execution target, and there is no phone channel to open with.`,
			);
		}
		await execOpen(runner, `termux-open ${shq(absolutePath)}`, absolutePath, deps.log);
	};
}

/** The one command every opener ends at, with the refusals it must turn into sentences. */
async function execOpen(
	runner: ExecutionBackend,
	command: string,
	absolutePath: string,
	log?: FileOpenerDeps["log"],
): Promise<void> {
	let result;
	try {
		result = await runner.exec({ command, timeoutMs: OPEN_TIMEOUT_MS });
	} catch (error) {
		// Termux refusing the channel (its setup gates) lands here, and its own message is the useful one.
		throw new Error(`Could not open ${absolutePath}: ${messageOf(error)}`);
	}

	if (result.exitCode !== 0) {
		const reason = firstLine(result.stderr) || firstLine(result.stdout) || `exit code ${result.exitCode}`;
		log?.(`termux-open failed for ${absolutePath}: ${reason}`);
		throw new Error(`Could not open ${absolutePath}: ${reason}`);
	}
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
