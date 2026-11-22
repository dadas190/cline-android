package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Which chips the picker shows for which state — the warning-tier table from `android/README.md`, as an executable.
 *
 * These rules used to live inside `renderRequirements` and could only be checked by booting an emulator into each state,
 * which is exactly how "four copies of the same paragraph above the workspaces" happened. The tiering is what the tests
 * defend: a blocker that goes quiet is worse than a tall card, but a chip for something optional that outranks a broken
 * Termux sends people fixing the wrong thing.
 */
class PickerStatusTest {

	private val complete = Requirements.Environment(prootDistro = true, distros = listOf("alpine"))
	private val noProot = Requirements.Environment(prootDistro = false, distros = emptyList())

	@Test
	fun `nothing is claimed while the probe is still running`() {
		assertTrue(
			PickerStatus.issues(
				blocker = TermuxBlocker.NONE,
				checking = true,
				environment = noProot,
				brokenHosts = listOf("build.example:22 dev"),
			).isEmpty(),
		)
	}

	@Test
	fun `a Termux that is absent gets no chip`() {
		// The fresh-device screen. Its whole message is the picker's one-line tip; a card here buries the SSH rows that
		// work without Termux, which is the tiering the README records.
		assertTrue(
			PickerStatus.issues(TermuxBlocker.NOT_INSTALLED, false, noProot, emptyList()).isEmpty(),
		)
	}

	@Test
	fun `an installed Termux that will not run commands gets one blocker with its buttons`() {
		val issues = PickerStatus.issues(TermuxBlocker.PERMISSION_UNAVAILABLE, false, noProot, emptyList())
		assertEquals(1, issues.size)
		val issue = issues.single()
		assertEquals(IssueTone.BLOCKER, issue.tone)
		assertEquals("This Termux is too old for Cline", issue.title)
		// The two steps in order: uninstall first, because a current APK cannot be installed over a different key.
		assertEquals(listOf(Fix.UNINSTALL_TERMUX, Fix.INSTALL_TERMUX_APK), issue.fixes)
		assertTrue(issue.body.contains("arm64-v8a"))
	}

	@Test
	fun `the evidence gathered for the wrong-build verdict reaches its sheet`() {
		val issues = PickerStatus.issues(
			TermuxBlocker.PERMISSION_UNAVAILABLE,
			false,
			noProot,
			emptyList(),
			detail = "On this phone: 0.65-play, updated 19 Nov, 15:41",
		)
		assertTrue(issues.single().body.contains("0.65-play"))
	}

	@Test
	fun `a permission that was refused keeps both routes out`() {
		val issue = PickerStatus.issues(TermuxBlocker.PERMISSION, false, noProot, emptyList()).single()
		// The dialog *and* the Settings page: once Android remembers "Don't allow", the button alone looks broken.
		assertEquals(listOf(Fix.GRANT_PERMISSION, Fix.OPEN_PERMISSION_SETTINGS, Fix.OPEN_TERMUX), issue.fixes)
		assertNull(issue.command)
	}

	@Test
	fun `the one blocker fixed by pasting a command shows it`() {
		val issue = PickerStatus.issues(TermuxBlocker.EXTERNAL_APPS, false, noProot, emptyList()).single()
		assertEquals(Requirements.EXTERNAL_APPS_COMMAND, issue.command)
	}

	@Test
	fun `an optional package is a notice carrying its own install line`() {
		val issues = PickerStatus.issues(TermuxBlocker.NONE, false, noProot, emptyList())
		assertEquals(1, issues.size)
		val issue = issues.single()
		assertEquals(IssueTone.NOTICE, issue.tone)
		assertEquals("proot-distro is not installed", issue.summary)
		assertEquals("pkg install -y proot-distro", issue.command)
		assertEquals(listOf(Fix.COPY_COMMAND), issue.fixes)
	}

	@Test
	fun `every server that said no is one counted chip`() {
		val issues = PickerStatus.issues(
			TermuxBlocker.NONE,
			false,
			complete,
			listOf("build.example:22 dev", "ci.example:2222 dev"),
		)
		assertEquals(1, issues.size)
		assertEquals("2 servers reject this phone's key", issues.single().summary)
		assertTrue(issues.single().body.contains("ci.example:2222"))
	}

	@Test
	fun `one required issue at a time`() {
		// proot-distro cannot be answered while Termux itself is broken, and a chip for it would point at an install
		// command that cannot work until the first thing is fixed.
		val issues = PickerStatus.issues(TermuxBlocker.NEVER_OPENED, false, noProot, listOf("build.example:22 dev"))
		assertEquals(listOf("termux:NEVER_OPENED"), issues.map { it.id })
	}

	@Test
	fun `a healthy phone says nothing`() {
		assertTrue(PickerStatus.issues(TermuxBlocker.NONE, false, complete, emptyList()).isEmpty())
	}

	@Test
	fun `every summary fits a chip`() {
		val states = TermuxBlocker.entries + listOf(TermuxBlocker.NONE)
		for (blocker in states.distinct()) {
			for (issue in PickerStatus.issues(blocker, false, noProot, listOf("build.example:22 dev"))) {
				assertTrue(
					"chip too long to ellipsise cleanly: ${issue.summary}",
					issue.summary.length <= 44,
				)
			}
		}
	}
}
