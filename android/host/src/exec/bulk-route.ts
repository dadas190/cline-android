/**
 * Which bulk route a workspace gets, decided once when its backend is built.
 *
 * Both kinds that exist move bytes through `native.beginSftp` (`sftp.ts`) — the host's transfer layer cannot tell them
 * apart and should not have to. What that call *is* underneath differs, and naming the difference is the point of this
 * file, because it decides what a large file costs:
 *
 *  - **A workspace on another machine** is a real SFTP transfer on the ssh session the app already authenticated.
 *  - **An in-app distro** is direct `java.io.File` IO inside a rootfs this app owns (`LocalProotCommandClient`),
 *    confined by `resolveInRootfs`. No session, no paging, no network: the workspace *is* local storage, so a 20 MB
 *    file is one read syscall rather than ~280 chunked commands.
 *
 * The loopback slot server in `transfer.ts` is a third route and stays unwired. Its fetch script needs a `curl` the
 * guest is not guaranteed to have (Alpine's minirootfs ships none), and a mover that throws on a missing tool is worse
 * than the chunked path that always works. A distro no longer needs it — it can move its own bytes.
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

/**
 * The route this workspace can use, or null when it has none.
 *
 * A distro is listed because it reaches the *same* host-side mover as ssh does: `native.beginSftp` is answered by
 * whichever `CommandClient` is active, and for a distro that client is `LocalProotCommandClient`, which reads and
 * writes a `File` inside the rootfs. So the question this answers is not "is there an sftp server" but "can the app
 * move this workspace's bytes in one operation" — and for both kinds it can.
 */
function bulkRouteFor(profile: ExecutionTargetProfile): "sftp" | "direct-file-io" | null {
	if (profile.kind === "proot") {
		return "direct-file-io";
	}
	if (
		profile.kind === "ssh" &&
		profile.ssh?.delivery === "native" &&
		typeof profile.ssh.connectionId === "string" &&
		profile.ssh.connectionId.length > 0
	) {
		return "sftp";
	}
	return null;
}

/** How a route names itself in a sentence, so no log line has to guess — and "over sftp" is never said of a rootfs. */
function routeLabel(route: "sftp" | "direct-file-io"): string {
	return route === "sftp" ? "sftp over the app's ssh session" : "direct file IO inside the distro";
}

/**
 * The mover for this workspace, or null when it has no bulk route.
 *
 * Kept free of any fallback: each branch either returns a mover that can do the job or explains to the caller — through
 * null — why nothing but the chunked path is available for this target.
 */
export function createBulkMover(deps: BulkRouteDeps): BulkMover | null {
	const route = bulkRouteFor(deps.profile);
	if (!route) {
		return null;
	}
	if (!deps.sftp || !deps.targetExec) {
		deps.log?.(
			`this workspace would use ${routeLabel(route)} for large files, but the app build has no sftp client; large transfers will chunk through commands`,
		);
		return null;
	}
	return createSftpMover({
		sftp: deps.sftp,
		exec: deps.targetExec,
		routeLabel: route === "sftp" ? "sftp" : "direct file IO",
		...(deps.log ? { log: deps.log } : {}),
	});
}

/** What `createBulkMover` picked, for the one line of Logcat that says how this workspace moves files. */
export function describeBulkRoute(profile: ExecutionTargetProfile, mover: BulkMover | null): string {
	if (!mover) {
		return "chunked base64 through commands";
	}
	const route = bulkRouteFor(profile);
	return route ? routeLabel(route) : "chunked base64 through commands";
}
