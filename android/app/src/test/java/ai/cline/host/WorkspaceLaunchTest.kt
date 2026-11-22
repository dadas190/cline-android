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
 * `MainActivity.onCreate` could only be exercised on a device, which is how "uninstall Termux and the app still opens
 * into the Termux workspace" survived: nothing but an emulator could say whether a stored profile was considered usable.
 * The Android edge ([WorkspaceReadiness.problemFor]) stays thin and untested here on purpose; what matters is the rule it
 * feeds in.
 */
class WorkspaceLaunchTest {

	private val termux = WorkspaceProfile(
		id = "workspace-termux",
		name = "Termux on this phone",
		kind = WorkspaceKind.TERMUX,
		workspaceRoot = "/data/data/com.termux/files/home/code",
	)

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
	fun `a termux workspace with no termux installed is not usable`() {
		val problem = WorkspaceReadiness.problem(termux, WorkspaceReadiness.Facts(termuxInstalled = false))
		assertNotNull("uninstalling Termux must invalidate the workspace that runs in it", problem)
		assertTrue(problem!!, problem.contains("Termux is not installed"))
		assertNull(WorkspaceReadiness.problem(termux, WorkspaceReadiness.Facts(termuxInstalled = true)))
	}

	@Test
	fun `a distro workspace names both the package and the distro when Termux is gone`() {
		val problem = WorkspaceReadiness.problem(distro, WorkspaceReadiness.Facts(termuxInstalled = false))
		assertNotNull("a distro runs inside Termux, so its workspace dies with it", problem)
		assertTrue(problem!!, problem.contains("Termux is not installed"))
		assertTrue("the sentence should name the workspace: $problem", problem.contains("alpine"))
	}

	@Test
	fun `an installed Termux says nothing about a distro that may be missing`() {
		// Which distros exist is only knowable by asking Termux, and the host reports that at boot. A launch decision must
		// not claim a distro is fine — but it also must not stall on a command to find out.
		assertNull(WorkspaceReadiness.problem(distro, WorkspaceReadiness.Facts(termuxInstalled = true)))
	}
	@Test
	fun `an ssh workspace whose connection was forgotten is not usable`() {
		val gone = WorkspaceReadiness.problem(
			ssh("box-1"),
			WorkspaceReadiness.Facts(termuxInstalled = true, sshConnectionSaved = false),
		)
		assertNotNull("the profile keeps host and port but not the key, so every command would fail", gone)
		assertTrue(gone!!.contains("forgotten"))

		val kept = WorkspaceReadiness.problem(
			ssh("box-1"),
			WorkspaceReadiness.Facts(termuxInstalled = true, sshConnectionSaved = true),
		)
		assertNull(kept)
	}

	@Test
	fun `an ssh workspace with no connection id is left alone`() {
		// Written before connection ids existed (or by hand): its credentials are Termux's own ~/.ssh, which this app can
		// neither read nor invalidate. Refusing it would lock out a workspace that works.
		assertNull(
			WorkspaceReadiness.problem(
				ssh(null),
				WorkspaceReadiness.Facts(termuxInstalled = false, sshConnectionSaved = false),
			),
		)
	}

	@Test
	fun `no stored workspace is always a reason to ask`() {
		val problem = WorkspaceReadiness.problem(null, WorkspaceReadiness.Facts(termuxInstalled = true))
		assertNotNull(problem)
		assertTrue(problem!!.contains("No workspace"))
	}

	@Test
	fun `a launch asks where to work even when a usable workspace is stored`() {
		// The whole point of the gate: a stored workspace is not a reason to skip the screen that shows it.
		val gate = WorkspaceLaunch.decide(
			termux, null, restored = false, answeredByPicker = false, sessionBootedHere = false,
		)
		assertNull(assertAsks(gate))
	}

	@Test
	fun `a launch whose workspace is broken says why`() {
		val reason = "Termux is not installed, and this workspace runs its commands through it."
		val gate = WorkspaceLaunch.decide(
			termux, reason, restored = false, answeredByPicker = false, sessionBootedHere = false,
		)
		assertEquals(reason, assertAsks(gate))
	}

	@Test
	fun `a broken workspace is refused even while a session is being restored`() {
		// Readiness outranks every shortcut: the report this gate exists for is an app that opened straight into a
		// workspace whose Termux had been uninstalled.
		val reason = "Termux is not installed."
		val gate = WorkspaceLaunch.decide(
			termux, reason, restored = true, answeredByPicker = true, sessionBootedHere = true,
		)
		assertEquals(reason, assertAsks(gate))
	}

	@Test
	fun `the answer that came back from the picker boots instead of asking again`() {
		val gate = WorkspaceLaunch.decide(
			termux, null, restored = true, answeredByPicker = true, sessionBootedHere = false,
		)
		assertBoots(gate, termux)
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
			termux, null, restored = true, answeredByPicker = false, sessionBootedHere = false,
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

