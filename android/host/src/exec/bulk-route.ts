/**
 * Which bulk route a workspace gets, decided once when its backend is built.
 *
 * Three targets, two routes:
 *
 *  - **Termux and its distros** fetch bytes over loopback from the app's own HTTP slot server (`transfer.ts`): one
 *    command whatever the size, because the target can dial `127.0.0.1`.
 *  - **A workspace on another machine** cannot dial the phone, so its bytes move over SFTP on the ssh session the app
 *    already authenticated (`sftp.ts`).
 *  - **No route at all** — an app build with neither half attached, an SSH workspace whose commands run through Termux's
 *    `ssh` binary rather than this app's client, or a distro workspace whose profile names no usable distro and so has
 *    no container path to fetch into. That answers `null`, which is a routing decision made here and only here: the
 *    backend then keeps paging base64 through the command channel because that is its only path.
 *
 * A mover that *tried* and failed never returns null — it throws. Falling back to chunking after a real failure would
 * turn a one-second error into a two-minute hang with a wrong answer at the end.
 */

import { createSftpMover, type SftpBridge } from "./sftp";
import { bulkDestination, createLoopbackMover, type TransferBridge } from "./transfer";
import type { BulkMover, ExecResult, ExecutionTargetProfile } from "./types";

/** A command runner: `rawExec` is bare Termux (where a distro's container path is a real path), `targetExec` the workspace transport. */
export interface BulkRouteDeps {
	profile: ExecutionTargetProfile;
	/** The app's loopback slot store (`native.stageBytes` and its siblings), when this build carries one. */
	transfer?: TransferBridge;
	/** The app's SFTP client (`native.beginSftp`), when this build carries one. */
	sftp?: SftpBridge;
	rawExec(request: { command: string; timeoutMs?: number }): Promise<ExecResult>;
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
	if (!deps.transfer) {
		return null;
	}
	// A distro workspace whose profile names no usable distro has nowhere to put bytes: `bulkDestination` turns a guest
	// path into the container's own location on the phone, and with no name there is nothing to build one from. This
	// answered null in silence, which made a misconfigured profile indistinguishable from a build carrying no slot
	// server — the same chunked path, and no line of Logcat to say which of the two it was.
	if (deps.profile.kind === "termux-proot" && bulkDestination(deps.profile, "/probe") === undefined) {
		const named = deps.profile.prootDistro ? ` ("${deps.profile.prootDistro}")` : "";
		deps.log?.(
			`large files in this distro workspace will chunk through commands: its profile names no usable distro${named}, so a guest path cannot be resolved to a container on the phone`,
		);
		return null;
	}
	return createLoopbackMover({
		bridge: deps.transfer,
		profile: deps.profile,
		exec: (request) => deps.rawExec(request),
		...(deps.log ? { log: deps.log } : {}),
	});
}

/** What `createBulkMover` picked, for the one line of Logcat that says how this workspace moves files. */
export function describeBulkRoute(profile: ExecutionTargetProfile, mover: BulkMover | null): string {
	if (!mover) {
		return "chunked base64 through commands";
	}
	return nativeSshTarget(profile) ? "sftp over the app's ssh session" : "loopback slots fetched by curl";
}
