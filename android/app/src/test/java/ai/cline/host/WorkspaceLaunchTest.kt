package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The launch gate: who is shown the workspace picker, and which stored workspaces are refused before a host is built.
 *
 * These are plain JVM tests over two pure functions, and that is the point — the decision that used to live inside
 * `MainActivity.onCreate` could only be exercised on a device, which is how "delete a distro and the app still opens into
 * a workspace whose every command fails" survived: nothing but an emulator could say whether a stored profile was
 * considered usable. The Android edge ([WorkspaceReadiness.problemFor]) stays thin and untested here on purpose; what
 * matters is the rule it feeds in.
 *
 * There are exactly two kinds now — a distro on this phone and a machine over SSH — and the tests below cover one of each,
 * because the two fail differently: one loses its files, the other loses its credentials.
 */
class WorkspaceLaunchTest {

	private val distro = WorkspaceProfile(
		id = "workspace-proot-alpine",
		name = "alpine",
		kind = WorkspaceKind.PROOT,
		workspaceRoot = "/root/code",
		prootDistro = "alpine",
	)

	private fun ssh(connectionId: String?) = WorkspaceProfile(
		id = "workspace-ssh-$connectionId",
		name = "build box",
		kind = WorkspaceKind.SSH,
		workspaceRoot = "/home/dev/code",
		sshHost = "build.example",
		sshConnectionId = connectionId,
	)

	private fun assertBoots(gate: LaunchGate, expected: WorkspaceProfile) {
		assertTrue("expected a direct boot, got $gate", gate is LaunchGate.BootWorkspace)
		assertEquals(expected, (gate as LaunchGate.BootWorkspace).profile)
	}

	private fun assertAsks(gate: LaunchGate): String? {
		assertTrue("expected the picker, got $gate", gate is LaunchGate.AskWorkspace)
		return (gate as LaunchGate.AskWorkspace).reason
	}

	@Test
	fun `a distro profile whose distro was removed is not usable`() {
		// The profile keeps the name and the path, so it looks valid and boots into a chat where every command fails.
		// Naming the missing distro is what turns that into something the user can act on.
		val problem = WorkspaceReadiness.problem(
			distro,
			WorkspaceReadiness.Facts(distroInstalled = false, sshConnectionSaved = true),
		)
		assertNotNull("a distro that is gone cannot host a workspace", problem)
		assertTrue("the message must name the distro: $problem", problem!!.contains("alpine"))
	}

	@Test
	fun `a distro profile that names no distro is not usable`() {
		val problem = WorkspaceReadiness.problem(
			distro.copy(prootDistro = null),
			WorkspaceReadiness.Facts(distroInstalled = true),
		)
		assertNotNull(problem)
		assertTrue(problem!!.contains("names no distro"))
	}

	@Test
	fun `a distro that is installed says nothing about an SSH workspace`() {
		// The two facts are independent, and a gate that let one block the other would refuse working workspaces.
		assertNull(
			WorkspaceReadiness.problem(
				ssh("box-1"),
				WorkspaceReadiness.Facts(distroInstalled = false, sshConnectionSaved = true),
			),
		)
		assertNull(
			WorkspaceReadiness.problem(
				distro,
				WorkspaceReadiness.Facts(distroInstalled = true, sshConnectionSaved = false),
			),
		)
	}

	@Test
	fun `an ssh workspace whose connection was forgotten is not usable`() {
		val gone = WorkspaceReadiness.problem(
			ssh("box-1"),
			WorkspaceReadiness.Facts(distroInstalled = true, sshConnectionSaved = false),
		)
		assertNotNull("the profile keeps host and port but not the key, so every command would fail", gone)
		assertTrue(gone!!.contains("forgotten"))

		val kept = WorkspaceReadiness.problem(
			ssh("box-1"),
			WorkspaceReadiness.Facts(distroInstalled = true, sshConnectionSaved = true),
		)
		assertNull(kept)
	}

	@Test
	fun `an ssh workspace with no connection id is left alone`() {
		// Written before connection ids existed (or by hand): it carries no id to lose, so refusing it would lock out a
		// workspace that still works.
		assertNull(
			WorkspaceReadiness.problem(
				ssh(null),
				WorkspaceReadiness.Facts(distroInstalled = true, sshConnectionSaved = false),
			),
		)
	}

	@Test
	fun `no stored workspace is always a reason to ask`() {
		val problem = WorkspaceReadiness.problem(null, WorkspaceReadiness.Facts())
		assertNotNull(problem)
		assertTrue(problem!!.contains("No workspace"))
	}

	@Test
	fun `a launch asks where to work even when a usable workspace is stored`() {
		// The whole point of the gate: a stored workspace is not a reason to skip the screen that shows it.
		val gate = WorkspaceLaunch.decide(
			distro, null, restored = false, answeredByPicker = false, sessionBootedHere = false,
		)
		assertNull(assertAsks(gate))
	}

	@Test
	fun `a launch whose workspace is broken says why`() {
		val reason = "The distro \"alpine\" is not installed on this phone any more."
		val gate = WorkspaceLaunch.decide(
			distro, reason, restored = false, answeredByPicker = false, sessionBootedHere = false,
		)
		assertEquals(reason, assertAsks(gate))
	}

	@Test
	fun `a broken workspace is refused even while a session is being restored`() {
		// Readiness outranks every shortcut: the report this gate exists for is an app that opened straight into a
		// workspace whose distro had been deleted.
		val reason = "The distro \"alpine\" is not installed on this phone any more."
		val gate = WorkspaceLaunch.decide(
			distro, reason, restored = true, answeredByPicker = true, sessionBootedHere = true,
		)
		assertEquals(reason, assertAsks(gate))
	}

	@Test
	fun `the answer that came back from the picker boots instead of asking again`() {
		val gate = WorkspaceLaunch.decide(
			distro, null, restored = true, answeredByPicker = true, sessionBootedHere = false,
		)
		assertBoots(gate, distro)
	}

	@Test
	fun `a configuration change keeps running the workspace it interrupted`() {
		val gate = WorkspaceLaunch.decide(
			distro, null, restored = true, answeredByPicker = false, sessionBootedHere = true,
		)
		assertBoots(gate, distro)
	}

	@Test
	fun `an app restored after its process died asks again`() {
		// Nothing is running any more, so this is a fresh launch — and the workspace may have gone away while the app was
		// out of memory. `sessionBootedHere` is process-scoped precisely so it cannot claim otherwise.
		val gate = WorkspaceLaunch.decide(
			distro, null, restored = true, answeredByPicker = false, sessionBootedHere = false,
		)
		assertNull(assertAsks(gate))
	}

	@Test
	fun `nothing can boot a workspace that is not there`() {
		val gate = WorkspaceLaunch.decide(
			null, "No workspace has been chosen yet.", restored = true, answeredByPicker = true, sessionBootedHere = true,
		)
		assertNotNull(assertAsks(gate))
	}
}
