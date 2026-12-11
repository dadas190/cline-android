package ai.cline.host

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The proot invocation this app composes, pinned exactly.
 *
 * [ProotRuntime.buildArgv] and [ProotRuntime.guestEnv] decide how every guest command runs, and
 * both are pure — which is the whole reason they are functions and not methods on a staged
 * runtime. The argv is the contract with a binary that is built by `tools/proot/build.sh` from
 * upstream proot v5.5.0: flags that only exist in Termux's fork (`--kill-on-exit`, `--sysvipc`,
 * `--change-id`) would fail *every* command at startup, so the exact list is worth more here than
 * a comment can carry. The environment is pinned for the opposite reason: measured on an API 34
 * emulator, an inherited Android `PATH` makes every external command inside the guest "not found"
 * while shell builtins keep working — a silent, confusing failure that a test turns into a loud one.
 */
class ProotRuntimeTest {

	@Test
	fun `the argv is the baseline proot-distro assembles, in upstream flags`() {
		assertEquals(
			listOf(
				"/data/bin/proot",
				"-0",
				"-r", "/data/rootfs",
				"-b", "/dev",
				"-b", "/proc",
				"-b", "/sys",
				"-w", "/",
				"/bin/sh",
				"-c",
				"echo hi",
			),
			ProotRuntime.buildArgv("/data/bin/proot", "/data/rootfs", null, "echo hi"),
		)
	}

	@Test
	fun `a cwd pins the guest starting directory, an absent one does not`() {
		val argv = ProotRuntime.buildArgv("p", "/r", "/root/code", "ls")
		assertEquals("/root/code", argv[argv.indexOf("-w") + 1])

		// `-w ""` would be a directory the guest cannot enter; the fallback is the guest's `/`.
		val empty = ProotRuntime.buildArgv("p", "/r", "", "ls")
		assertEquals("/", empty[empty.indexOf("-w") + 1])
	}

	@Test
	fun `the script travels as one argument to the guest shell`() {
		// Whatever the host's transport folded into the script — exports, the cwd guard, newlines —
		// it is data for `/bin/sh -c`, never argv for proot. A script that leaked into argv would
		// show up as extra operands after `-c` and break every multi-line command.
		val argv = ProotRuntime.buildArgv("p", "/r", null, "export A=1\ncd /x || exit 68\nls")
		assertEquals("ls".let { "export A=1\ncd /x || exit 68\n$it" }, argv.last())
		assertEquals("/bin/sh", argv[argv.size - 3])
		assertEquals("-c", argv[argv.size - 2])
	}

	@Test
	fun `the guest environment is clean and carries the scratch directory`() {
		val env = ProotRuntime.guestEnv(File("/data/tmp"))
		// Exact key set on purpose: anything inherited from the app (a `PATH` pointing at Android
		// partitions, an `LD_LIBRARY_PATH`, a proxy) is a guest-visible surprise, and PROOT_TMP_DIR
		// is the one host-side path proot itself needs before it translates anything.
		assertEquals(
			setOf("PATH", "HOME", "USER", "LOGNAME", "LANG", "TERM", "PROOT_TMP_DIR"),
			env.keys,
		)
		assertEquals("/data/tmp", env["PROOT_TMP_DIR"])
		assertEquals("/root", env["HOME"])
		assertTrue(env["PATH"]!!.contains("/usr/bin"))
	}

	@Test
	fun `the supported ABIs are the two the APK ships`() {
		// Javet's Node runtime rules out 32-bit, so a "supported" ABI the build does not carry
		// would mean a device that looks eligible and then finds no binary to stage.
		assertEquals(listOf("arm64-v8a", "x86_64"), ProotRuntime.SUPPORTED_ABIS)
	}
}
