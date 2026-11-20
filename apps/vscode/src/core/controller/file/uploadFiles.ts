import { StringArrays } from "@shared/proto/cline/common"
import { type UploadFilesRequest } from "@shared/proto/cline/file"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * Places files picked outside the workspace into it.
 *
 * Only a host that cannot reach the workspace's filesystem calls this: the standalone (Android) webview picks a file
 * through the system sheet, which hands back bytes rather than a path, and those bytes have to land in the project
 * before any tool can read them. Here the picker and the project share a disk, so `selectFiles` already returns paths
 * an agent can open. A request reaching this handler means a build is talking to the wrong host — saying so beats
 * writing bytes nobody asked for somewhere nobody will look.
 */
export async function uploadFiles(_controller: Controller, request: UploadFilesRequest): Promise<StringArrays> {
	const offered = request.files?.length ?? 0
	Logger.warn(`uploadFiles called on a host that does not need it (${offered} file(s) offered)`)
	throw new Error("uploadFiles is only available on hosts without filesystem access to the workspace; use selectFiles.")
}
