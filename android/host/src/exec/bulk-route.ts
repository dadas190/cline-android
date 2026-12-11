/**
 * Which bulk route a workspace gets, decided once when its backend is built.
 *
 *  - **A workspace on another machine** moves bytes over SFTP on the ssh session the app
 *    already authenticated (`sftp.ts`) — one operation whatever the size.
 *  - **An in-app distro** has no bulk route in this build: the loopback slot server exists (`transfer.ts`), but the
 *    fetch script needs a `curl` the guest is not guaranteed to have (Alpine's minirootfs ships none), and a mover
 *    that throws on a missing tool is worse than the chunked path that always works. Large files there page base64
 *    through the command channel until the guest-side fetch lands (plan Phase 5).
 *
 * A mover that *tried* and failed never returns null — it throws. Falling back to chunking after a real failure would
 * turn a one-second error into a two-minute hang with a wrong answer at the end.
 */

import { createSftpMover, type SftpBridge } from "./sftp";
import type { BulkMover, ExecResult, ExecutionTargetProfile } from "./types";

/** A command runner: `targetExec` runs where the workspace lives. */
export interface BulkRouteDeps {
	profile: ExecutionTargetProfile;
	/** The app's SFTP client (`native.beginSftp`), when this build carries one. */
	sftp?: SftpBridge;
	targetExec?(request: { command: string; timeoutMs?: number }): Promise<ExecResult>;
	log?: (message: string) => void;
}

/** Whether this workspace runs on a connection the app authenticates itself — the only case SFTP can serve. */
function nativeSshTarget(profile: ExecutionTargetProfile): boolean {
	return (
		profile.kind === "ssh" &&
		profile.ssh?.delivery === "native" &&
		typeof profile.ssh.connectionId === "string" &&
		profile.ssh.connectionId.length > 0
	);
}

/**
 * The mover for this workspace, or null when it has no bulk route.
 *
 * Kept free of any fallback: each branch either returns a mover that can do the job or explains to the caller — through
 * null — why nothing but the chunked path is available for this target.
 */
export function createBulkMover(deps: BulkRouteDeps): BulkMover | null {
	if (nativeSshTarget(deps.profile)) {
		if (!deps.sftp || !deps.targetExec) {
			deps.log?.(
				"this workspace would use sftp for large files, but the app build has no sftp client; large transfers will chunk through commands",
			);
			return null;
		}
		return createSftpMover({ sftp: deps.sftp, exec: deps.targetExec, ...(deps.log ? { log: deps.log } : {}) });
	}
	return null;
}

/** What `createBulkMover` picked, for the one line of Logcat that says how this workspace moves files. */
export function describeBulkRoute(profile: ExecutionTargetProfile, mover: BulkMover | null): string {
	if (!mover) {
		return "chunked base64 through commands";
	}
	return nativeSshTarget(profile) ? "sftp over the app's ssh session" : "loopback slots fetched by curl";
}
