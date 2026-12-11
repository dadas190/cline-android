package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Which chips the picker shows for which state — the warning-tier table from `android/README.md`, as an executable.
 *
 * These rules used to live inside `renderRequirements` and could only be checked by booting an emulator into each state,
 * which is exactly how "four copies of the same paragraph above the workspaces" happened. The tiering is what the tests
 * defend: a blocker that goes quiet is worse than a tall card, but a chip for something optional that outranks the one
 * thing that cannot be fixed sends people working on the wrong screen.
 *
 * There are far fewer of them now than there were. Commands needed four gates outside this app and each had its own row;
 * a phone workspace now needs a distro this app installed itself, so the only states worth a chip are "none installed
 * yet" (a notice, with the manager one tap away) and "this device cannot run a distro" (a blocker, with nothing to fix).
 */
class PickerStatusTest {

	@Test
	fun `a fresh install is a notice, not a blocker`() {
		// No distro yet is the normal first state, and the group's own "+ Manage Linux distros" action sits directly
		// under it. Red would bury the SSH rows that work today.
		val issue = PickerStatus.issues(prootSupported = true, distroCount = 0, brokenHosts = emptyList()).single()
		assertEquals("distro:none", issue.id)
		assertEquals(IssueTone.NOTICE, issue.tone)
		assertEquals("No distro installed yet", issue.summary)
		assertEquals(listOf(Fix.OPEN_DISTRO_MANAGER), issue.fixes)
		assertTrue(issue.body.contains("Manage Linux distros"))
	}

	@Test
	fun `an installed distro says nothing`() {
		assertTrue(PickerStatus.issues(prootSupported = true, distroCount = 2, brokenHosts = emptyList()).isEmpty())
	}

	@Test
	fun `a device that cannot run a distro is the one blocker`() {
		// Nothing the user can tap will fix this — the APK carries no proot build for this ABI — so it offers no button
		// rather than a button that cannot help, and says what does still work.
		val issue = PickerStatus.issues(prootSupported = false, distroCount = 0, brokenHosts = emptyList()).single()
		assertEquals("proot:abi", issue.id)
		assertEquals(IssueTone.BLOCKER, issue.tone)
		assertTrue(issue.fixes.isEmpty())
		assertTrue(issue.body.contains("arm64-v8a"))
		assertTrue(issue.body.contains("SSH"))
	}

	@Test
	fun `the blocker outranks everything else`() {
		// A distro could not be installed and a host rejects the key, but neither is actionable on a device that cannot
		// run a distro at all. One chip, pointing at the real ceiling.
		val issues = PickerStatus.issues(prootSupported = false, distroCount = 0, brokenHosts = listOf("build.example:22 dev"))
		assertEquals(listOf("proot:abi"), issues.map { it.id })
	}

	@Test
	fun `every server that said no is one counted chip`() {
		val issues = PickerStatus.issues(
			prootSupported = true,
			distroCount = 1,
			brokenHosts = listOf("build.example:22 dev", "ci.example:2222 dev"),
		)
		assertEquals(1, issues.size)
		val issue = issues.single()
		assertEquals("2 servers reject this phone's key", issue.summary)
		assertEquals(IssueTone.NOTICE, issue.tone)
		assertEquals(listOf(Fix.OPEN_SSH_MANAGER), issue.fixes)
		assertTrue(issue.body.contains("ci.example:2222"))
	}

	@Test
	fun `one broken host is still singular`() {
		val issue = PickerStatus.issues(prootSupported = true, distroCount = 1, brokenHosts = listOf("build.example:22 dev")).single()
		assertEquals("1 server rejects this phone's key", issue.summary)
		assertEquals("One SSH connection cannot be used", issue.title)
	}

	@Test
	fun `a healthy phone says nothing`() {
		assertTrue(PickerStatus.issues(prootSupported = true, distroCount = 1, brokenHosts = emptyList()).isEmpty())
	}

	@Test
	fun `every summary fits a chip`() {
		val states = listOf(
			Triple(true, 0, emptyList()),
			Triple(true, 1, emptyList()),
			Triple(false, 0, emptyList()),
			Triple(true, 0, listOf("build.example:22 dev")),
			Triple(false, 2, listOf("a:22 dev", "b:22 dev", "c:22 dev")),
		)
		for ((supported, count, broken) in states) {
			for (issue in PickerStatus.issues(supported, count, broken)) {
				assertTrue(
					"chip too long to ellipsise cleanly: ${issue.summary}",
					issue.summary.length <= 44,
				)
			}
		}
	}
}