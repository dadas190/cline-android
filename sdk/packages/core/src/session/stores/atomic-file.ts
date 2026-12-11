import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * The slice of `FileHandle` an atomic write needs.
 *
 * Named separately because not every host's `node:fs/promises` returns a complete one: Javet's
 * `open()` succeeds and hands back a handle with no `writeFile`, which made every write through
 * here fail with `handle.writeFile is not a function` — on Android that was the compaction
 * sidecar, logged as an error after every successful compaction.
 */
type WritableFileHandle = {
	writeFile(data: string, options: { encoding: string }): Promise<void>;
	sync(): Promise<void>;
	close(): Promise<void>;
};

/** The handle is present but partial: a distinct marker so real failures stay distinguishable. */
const INCOMPLETE_FILE_HANDLE = Symbol("incomplete FileHandle API");

function asCompleteHandle(handle: unknown): WritableFileHandle | undefined {
	const candidate = handle as Partial<WritableFileHandle> | undefined;
	if (
		candidate !== undefined &&
		typeof candidate.writeFile === "function" &&
		typeof candidate.sync === "function" &&
		typeof candidate.close === "function"
	) {
		return candidate as WritableFileHandle;
	}
	return undefined;
}

async function fsyncBestEffort(path: string): Promise<void> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(path, "r");
		await handle.sync();
	} catch {
		// Directory fsync is not available on all platforms/filesystems.
	} finally {
		if (handle !== undefined) {
			try {
				await handle.close();
			} catch {
				// Best-effort durability only.
			}
		}
	}
}

export async function writeFileAtomic(
	path: string,
	contents: string,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(tempPath, "wx");
		const complete = asCompleteHandle(handle);
		if (!complete) {
			throw INCOMPLETE_FILE_HANDLE;
		}
		await complete.writeFile(contents, { encoding: "utf8" });
		await complete.sync();
		await complete.close();
		handle = undefined;
		await rename(tempPath, path);
		await fsyncBestEffort(dirname(path));
	} catch (error) {
		if (handle !== undefined) {
			try {
				await handle.close();
			} catch {
				// Preserve the original write error.
			}
		}
		try {
			await rm(tempPath, { force: true });
		} catch {
			// Preserve the original write error.
		}
		if (error === INCOMPLETE_FILE_HANDLE) {
			// A host whose FileHandle is partial still gets the file written, just not atomically:
			// the temp file is removed synchronously (the async `rm` above may be the very API this
			// host lacks) and the contents go straight to the target with sync `fs`, the spelling
			// every proven-working write on those hosts already uses. Callers of this function treat
			// a torn file as absent-and-rebuildable (the compaction sidecar deletes an unparseable
			// one and re-compacts), so losing the atomicity guarantee here degrades durability, not
			// correctness.
			try {
				unlinkSync(tempPath);
			} catch {
				// Best effort: the temp file may never have been created.
			}
			writeFileSync(path, contents, "utf8");
			return;
		}
		throw error;
	}
}
