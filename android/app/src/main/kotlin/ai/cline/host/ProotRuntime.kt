package ai.cline.host

import android.content.Context
import android.os.Build
import android.util.Log
import java.io.File

/**
 * The in-app proot runtime: stages the vendored [proot](https://github.com/proot-me/proot) binary
 * from assets into app-private storage and owns every decision about how it is invoked.
 *
 * The binary is built by `android/tools/proot/build.sh` (NDK, pinned proot tag, pinned libtalloc)
 * and shipped per ABI under `assets/proot/<abi>/proot`. At runtime it is copied next to the other
 * staged executables under `filesDir/bin/`, re-copied whenever the asset's content hash moves, and
 * exec'd **as a separate process** — it is never linked into the app, which is what keeps its
 * GPL-2.0-or-later license a boundary question rather than a linking one.
 *
 * Two Android facts this class exists to encode, both measured on an API 34 x86_64 emulator with
 * the Alpine minirootfs (see `docs/in-app-proot-plan.md`, Phase 0):
 *
 *  - proot writes its own scratch files under `$TMPDIR` and Android has no `/tmp` on the host
 *    side, so every invocation must carry `PROOT_TMP_DIR` pointing into `filesDir`. Without it
 *    proot fails at startup with "can't create temporary file" before the guest ever runs.
 *  - the guest's shell searches `$PATH` for the commands it is handed, and the environment it
 *    inherits is the app's — full of Android paths that do not exist inside the rootfs. A clean
 *    guest [guestEnv] replaces it wholesale instead of augmenting it.
 */
class ProotRuntime(private val context: Context) {

	private val appContext = context.applicationContext

	/**
	 * The staged, executable proot binary for this device, or null when the APK carries no build
	 * for its ABI (32-bit arm and 32-bit x86 are not built — see the plan's ABI note; Javet, not
	 * proot, is what rules them out).
	 *
	 * Cached after the first successful stage: the asset lives inside an immutable APK, so once a
	 * staged copy has matched its digest there is nothing left to re-check, and this is called
	 * once per command.
	 */
	@Volatile
	private var staged: File? = null

	fun binary(): File? = staged?.takeIf { it.isFile } ?: stage()?.also { staged = it }

	/** Where proot puts its own scratch files. App-private, so no extra permission is needed. */
	fun tmpDir(): File = File(appContext.filesDir, "tmp").apply { mkdirs() }

	/**
	 * Copy `assets/proot/<abi>/proot` to `filesDir/bin/proot`, re-copying when the content moved.
	 *
	 * The same re-staging rule [ClineHostEngine] applies to its JS bundles, for the same reason:
	 * length is not identity, and a stale executable would keep running an old proot while the
	 * installed APK demonstrably contains a new one. The sidecar marker holds the asset's digest;
	 * a staged copy that still matches is reused, anything else is replaced. A missing or
	 * unreadable asset degrades to "serve the staged copy if there is one" and drops the marker,
	 * so the next launch compares again instead of trusting a copy of unknown provenance.
	 */
	private fun stage(): File? {
		val abi = deviceAbi()
		if (abi == null) {
			Log.w(TAG, "no vendored proot for ABI ${Build.SUPPORTED_ABIS.joinToString()}; in-app distros need arm64-v8a or x86_64")
			return null
		}
		val assetPath = "$ASSET_ROOT/$abi/proot"
		val target = File(appContext.filesDir, "bin/proot")
		val marker = File(target.parentFile, "proot.sha256")
		target.parentFile?.mkdirs()

		val assetDigest = runCatching { appContext.assets.open(assetPath).use { Digests.of(it) } }.getOrNull()
		if (assetDigest == null) {
			runCatching { marker.delete() }
			return if (target.isFile) markExecutable(target) else null
		}
		if (target.isFile && Digests.ofFile(target) == assetDigest) {
			return markExecutable(target)
		}
		appContext.assets.open(assetPath).use { input ->
			target.outputStream().use { output -> input.copyTo(output) }
		}
		runCatching { marker.writeText(assetDigest) }
		Log.i(TAG, "staged $assetPath -> ${target.absolutePath} (${target.length()} bytes, $abi)")
		return markExecutable(target)
	}

	/** An executable in `filesDir` only runs if the exec bit is actually set; copyTo does not set it. */
	private fun markExecutable(file: File): File {
		if (!file.setExecutable(true, false)) {
			Log.w(TAG, "could not mark ${file.absolutePath} executable")
		}
		return file
	}

	companion object {
		private const val TAG = "ClineProot"

		/** Asset directory root, mirroring `tools/proot/build.sh`'s output layout. */
		const val ASSET_ROOT = "proot"

		/**
		 * The ABIs a build ships for. Everything else — 32-bit arm, 32-bit x86 — is out of scope:
		 * the app itself cannot run there because Javet's Node runtime is 64-bit only, so a
		 * distro on those ABIs could never reach the agent anyway.
		 */
		val SUPPORTED_ABIS = listOf("arm64-v8a", "x86_64")

		/** The first ABI this device can host a distro on, or null. */
		fun deviceAbi(): String? = Build.SUPPORTED_ABIS.firstOrNull { it in SUPPORTED_ABIS }

		/**
		 * The full argv that runs [script] inside [rootfs] — pure, so the composition is unit
		 * testable without a device or a binary.
		 *
		 * `-0` fakes uid 0 inside the guest (distro package managers insist; upstream proot's
		 * `-0`/`-i` extension, not a Termux fork feature), `-r` is the root, and `/dev`, `/proc`
		 * and `/sys` are bound from the host because the guest kernel is the Android one and the
		 * rootfs carries none of them — the same baseline proot-distro assembles. `-w` pins the
		 * starting directory. The command is the guest's own `/bin/sh -c`, never a host shell:
		 * rule 3 of `target-transport.ts` (the far side runs `sh`, explicitly) applies with even
		 * more force one level down.
		 *
		 * Deliberately absent: proot-distro's `--kill-on-exit`, `--sysvipc` and `--change-id`.
		 * Those are Termux-fork extensions that upstream proot (the binary this app ships, see
		 * `tools/proot/build.sh`) does not know — passing one would fail every command at
		 * startup. Job lifetime is this app's own concern instead ([CommandClient]'s process
		 * handles, and the JobRegistry the plan describes).
		 *
		 * Also absent from argv: the scratch directory. proot reads `PROOT_TMP_DIR` from its
		 * environment ([guestEnv] sets it), not from a flag — Android has no `/tmp` for the app,
		 * and without that variable proot refuses to start at all.
		 */
		fun buildArgv(proot: String, rootfs: String, cwd: String?, script: String): List<String> =
			buildList {
				add(proot)
				add("-0")
				add("-r"); add(rootfs)
				add("-b"); add("/dev")
				add("-b"); add("/proc")
				add("-b"); add("/sys")
				add("-w"); add(cwd?.takeIf { it.isNotEmpty() } ?: "/")
				add("/bin/sh")
				add("-c")
				add(script)
			}

		/**
		 * The environment the guest starts with — clean, not inherited.
		 *
		 * A guest shell resolves every command it is handed through `$PATH`, and the app's own
		 * PATH points at Android partitions that do not exist inside the rootfs; measured on
		 * device, an inherited environment makes every external command "not found" while shell
		 * builtins still work, which reads like a broken rootfs rather than a broken env.
		 * `PROOT_TMP_DIR` is the one host-side path in the set: proot reads it before any
		 * translation happens, and the guest never needs it (its own `/tmp` is in the rootfs).
		 */
		fun guestEnv(tmpDir: File): Map<String, String> = mapOf(
			"PATH" to "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			"HOME" to "/root",
			"USER" to "root",
			"LOGNAME" to "root",
			"LANG" to "C.UTF-8",
			"TERM" to "dumb",
			"PROOT_TMP_DIR" to tmpDir.absolutePath,
		)
	}
}

