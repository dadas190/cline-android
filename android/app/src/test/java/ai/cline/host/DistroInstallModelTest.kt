package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the distro screen may hand to Termux, and what it must refuse to hand over.
 *
 * The rule that started this: the old screen prefilled `ubuntu:24.04` with a copy button underneath, so one tap on entry
 * copied the largest download on the list without anyone choosing it. [DistroInstallModel.commandFor] makes that state
 * unrepresentable — null until something is chosen and valid — and this is the gate that keeps it that way. Quoting lives
 * here too, because a container name goes into a shell and unit tests are cheaper than an emulator.
 */
class DistroInstallModelTest {

	@Test
	fun `nothing is offered before a distro is chosen`() {
		assertNull(DistroInstallModel.commandFor("", ""))
		assertNull(DistroInstallModel.commandFor("   ", ""))
	}

	@Test
	fun `the reason nothing can be copied names the missing choice`() {
		val problem = DistroInstallModel.problem("", "")
		assertTrue(problem.orEmpty().contains("Choose a distro"))
	}

	@Test
	fun `a chosen image becomes exactly the line proot-distro wants`() {
		assertEquals("proot-distro install 'alpine:latest'", DistroInstallModel.commandFor("alpine:latest", ""))
	}

	@Test
	fun `a container name rides in front of the image`() {
		assertEquals(
			"proot-distro install -n 'work-box' 'debian:stable'",
			DistroInstallModel.commandFor("debian:stable", "work-box"),
		)
	}

	@Test
	fun `a quote in a name is refused before quoting could matter`() {
		// Neither field can carry a shell metacharacter, so `shq` never sees one from this form — but the values are quoted
		// anyway, because validation is the part that changes over time and quoting is the layer that should not have to be
		// right for a wrong value to stay harmless. Both halves are pinned here.
		assertTrue(DistroInstallModel.problem("alpine:latest", "david's-box") != null)
		assertEquals("'it'\\''s'", TermuxRunCommandClient.shq("it's"))
	}

	@Test
	fun `a bad image reference is refused before anything is copied`() {
		for (image in listOf("ubuntu 24.04", "\$(reboot)", "--force alpine", "; rm -rf /")) {
			assertNull("$image must not produce a command", DistroInstallModel.commandFor(image, ""))
		}
	}

	@Test
	fun `a registry reference and a rootfs url are both installable`() {
		assertNull(DistroInstallModel.problem("ghcr.io/org/image:tag", ""))
		assertNull(DistroInstallModel.problem("https://example.com/rootfs.tar.xz", ""))
	}

	@Test
	fun `a container name proot-distro would reject is caught here`() {
		for (name in listOf("-n", "has space", "../etc", "_lead")) {
			assertTrue("$name should be refused", DistroInstallModel.problem("alpine:latest", name) != null)
		}
		assertNull(DistroInstallModel.problem("alpine:latest", "box_1.local-a"))
	}

	@Test
	fun `the suggestions are offered smallest first and each says why`() {
		assertEquals(
			listOf("alpine:latest", "debian:stable", "ubuntu:24.04", "opensuse/leap:15.6"),
			DistroInstallModel.SUGGESTIONS.map { it.image },
		)
		// Alpine leads because on a phone it is the only one that installs over a metered connection without thought.
		assertTrue(DistroInstallModel.SUGGESTIONS.all { it.tag.isNotBlank() })
	}

	@Test
	fun `only an offered image counts as a suggestion`() {
		assertTrue(DistroInstallModel.isSuggested(" debian:stable "))
		assertFalse(DistroInstallModel.isSuggested("ghcr.io/org/image:tag"))
	}
}
