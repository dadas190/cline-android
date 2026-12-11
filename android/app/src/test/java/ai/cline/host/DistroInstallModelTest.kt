package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The catalog the distro manager installs from.
 *
 * These tests are mostly about the two properties that make an install safe rather than merely successful: an offer exists
 * only for an architecture this phone can run, and every archive it points at carries the digest it must arrive as. A URL
 * without a checksum installs whatever answered; a checksum without a URL is a number nobody can check.
 */
class DistroInstallModelTest {

	@Test
	fun `every offer serves exactly the abis the runtime is built for`() {
		for (offer in DistroInstallModel.OFFERS) {
			assertEquals(
				"${offer.name} must serve both supported ABIs",
				DistroInstallModel.SUPPORTED_ABIS.toSet(),
				offer.artifacts.keys,
			)
		}
	}

	@Test
	fun `an unsupported or unknown abi is offered nothing`() {
		assertTrue(DistroInstallModel.offersFor("arm64-v8a").isNotEmpty())
		assertTrue(DistroInstallModel.offersFor("x86_64").isNotEmpty())
		assertTrue("armeabi-v7a has no proot build in the APK", DistroInstallModel.offersFor("armeabi-v7a").isEmpty())
		assertTrue(DistroInstallModel.offersFor(null).isEmpty())
		val alpine = DistroInstallModel.OFFERS.first { it.name == "alpine" }
		assertNull(DistroInstallModel.artifactFor(alpine, "armeabi-v7a"))
		assertNull(DistroInstallModel.artifactFor(alpine, null))
	}

	@Test
	fun `every artifact is a pinned https url with a real digest`() {
		val digest = Regex("^[0-9a-f]{64}$")
		for (offer in DistroInstallModel.OFFERS) {
			for ((abi, artifact) in offer.artifacts) {
				assertTrue("${offer.name}/$abi must come over tls: ${artifact.url}", artifact.url.startsWith("https://"))
				assertTrue("${offer.name}/$abi must end in a tarball: ${artifact.url}", artifact.url.endsWith(".tar.gz"))
				assertTrue(
					"${offer.name}/$abi needs the publisher's own digest, not a placeholder: ${artifact.sha256}",
					digest.matches(artifact.sha256),
				)
			}
		}
	}

	@Test
	fun `the two abis of one distro are not the same file`() {
		// A template that filled in the wrong architecture would still produce a plausible URL. These differ, so a
		// substitution bug cannot pass by accident.
		for (offer in DistroInstallModel.OFFERS) {
			val arm = offer.artifacts.getValue("arm64-v8a")
			val intel = offer.artifacts.getValue("x86_64")
			assertFalse("${offer.name} must not serve one file to both ABIs", arm.url == intel.url)
			assertFalse("${offer.name} must not share a digest across ABIs", arm.sha256 == intel.sha256)
		}
	}

	@Test
	fun `the name rule is the one DistroStore enforces`() {
		for (name in listOf("alpine", "ubuntu", "ubuntu-24.04", "debian_12", "a")) {
			assertTrue("$name should be installable", DistroStore.isValidName(name))
			assertNull(DistroInstallModel.problem(name))
		}
		for (name in listOf("", "  ", "-dash", ".dot", "has space", "../escape", "a/b")) {
			assertFalse("$name should be refused", DistroStore.isValidName(name))
			assertNotNull("$name needs a message the screen can show", DistroInstallModel.problem(name))
		}
	}

	@Test
	fun `offered names are recognised so a row can be told from a leftover`() {
		for (offer in DistroInstallModel.OFFERS) {
			assertTrue(DistroInstallModel.isOffered(offer.name))
			assertTrue("surrounding whitespace is not a different name", DistroInstallModel.isOffered(" ${offer.name} "))
		}
		assertFalse(DistroInstallModel.isOffered("arch"))
	}

	@Test
	fun `the catalog is the small one, cheapest first`() {
		// Alpine before Ubuntu: the smallest download is the one under the thumb, and a catalog that grows needs this
		// order re-argued rather than quietly reordered.
		assertEquals(listOf("alpine", "ubuntu"), DistroInstallModel.OFFERS.map { it.name })
	}
}
