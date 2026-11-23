package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the distro screen may ask Docker Hub for, and what it may turn an answer into.
 *
 * Two things are pinned here that a screen cannot show. The first is quoting: the search term comes from a text field and
 * ends up in a shell command, so a term like `a'; reboot; '` must arrive as one quoted argument rather than as three
 * statements. The second is the parser's paranoia — the names it accepts are the strings [DistroInstallModel.commandFor]
 * will later put into an install command, and they come back from a network service this app does not control.
 */
class DistroSearchModelTest {

	@Test
	fun `an empty term asks for a term instead of searching`() {
		assertTrue(DistroSearchModel.problem("").orEmpty().contains("Type what you are after"))
		assertNull(DistroSearchModel.commandFor("   "))
	}

	@Test
	fun `the command reads names only and closes option parsing`() {
		assertEquals(
			"proot-distro search --quiet --limit ${DistroSearchModel.REQUEST_LIMIT} -- 'rust'",
			DistroSearchModel.commandFor("  rust "),
		)
	}

	@Test
	fun `a term starting with a dash is searched for rather than obeyed`() {
		assertNull(DistroSearchModel.problem("-alpine"))
		assertTrue(DistroSearchModel.commandFor("-alpine").orEmpty().endsWith("-- '-alpine'"))
	}

	@Test
	fun `the term always travels quoted`() {
		for (query in listOf("rust", "a'; reboot; '", "\$(whoami)", "--limit 1 x")) {
			assertEquals(
				"proot-distro search --quiet --limit ${DistroSearchModel.REQUEST_LIMIT} -- " +
					TermuxRunCommandClient.shq(query),
				DistroSearchModel.commandFor(query),
			)
		}
	}

	@Test
	fun `a pasted paragraph never reaches a shell`() {
		for (query in listOf("rust\nreboot", "rust\t--force", "rust\u0000")) {
			assertNull("$query must not produce a command", DistroSearchModel.commandFor(query))
		}
	}

	@Test
	fun `an over-long term is refused with the reason`() {
		val long = "a".repeat(DistroSearchModel.MAX_QUERY_LENGTH + 1)
		assertTrue(DistroSearchModel.problem(long).orEmpty().contains("characters"))
	}

	@Test
	fun `a missing proot-distro is named as the problem`() {
		// bash says 127 for a command it cannot find. That is data, so the message can name the fix without matching the
		// tool's wording — which changes between releases, while an exit code does not.
		val outcome = DistroSearchModel.classify("rust", "", "proot-distro: not found", 127, null)
		assertTrue(outcome is DistroSearchOutcome.Failed)
		val message = (outcome as DistroSearchOutcome.Failed).message
		assertTrue(message.contains("proot-distro"))
		assertTrue(message.contains("pkg install -y proot-distro"))
	}

	@Test
	fun `any other failure keeps the tool's own words`() {
		val outcome = DistroSearchModel.classify("rust", "", "could not resolve docker.io", 1, null)
		assertTrue(outcome is DistroSearchOutcome.Failed)
		val message = (outcome as DistroSearchOutcome.Failed).message
		assertTrue(message.contains("could not resolve docker.io"))
		assertTrue(message.contains("network"))
	}

	@Test
	fun `a command that never started says so`() {
		val outcome = DistroSearchModel.classify("rust", "", "", null, "Another command is still running.")
		assertEquals(
			"The search did not start: Another command is still running.",
			(outcome as DistroSearchOutcome.Failed).message,
		)
	}

	@Test
	fun `nothing matching is an answer, not a failure`() {
		val outcome = DistroSearchModel.classify("qzzzz", "", "", 0, null)
		assertEquals(DistroSearchOutcome.NoMatches("qzzzz"), outcome)
	}

	@Test
	fun `names come back in the tool's order`() {
		val outcome = DistroSearchModel.classify("rust", "rust\nrustlang/rust\n", "", 0, null)
		assertEquals(listOf("rust", "rustlang/rust"), (outcome as DistroSearchOutcome.Found).images)
		assertEquals(false, outcome.atLimit)
	}

	@Test
	fun `a full page is flagged so the term can be narrowed`() {
		val stdout = (1..DistroSearchModel.REQUEST_LIMIT).joinToString("\n") { "org/image$it" }
		val outcome = DistroSearchModel.classify("image", stdout, "", 0, null) as DistroSearchOutcome.Found
		assertEquals(DistroSearchModel.REQUEST_LIMIT, outcome.images.size)
		assertTrue(outcome.atLimit)
	}

	@Test
	fun `anything that is not an image reference is dropped`() {
		val stdout = listOf(
			"Showing 3 of 291103 matches. Narrow the query or raise --limit N.",
			"***",
			"\$(rm -rf /)",
			"alpine",
			"ghcr.io/org/image",
			"alpine",
			"",
		).joinToString("\n")
		assertEquals(listOf("alpine", "ghcr.io/org/image"), DistroSearchModel.parse(stdout))
	}

	@Test
	fun `distributions are recognised from the names proot-distro recommends`() {
		for (image in listOf(
			"alpine",
			"debian",
			"ubuntu:24.04",
			"fedora",
			"void",
			"opensuse",
			"opensuse/leap",
			"gentoo/stage3",
			"almalinux/almalinux",
			"ghcr.io/void-linux/void-musl",
			"docker.io/library/debian",
			"Alpine",
			"alpine@sha256:" + "a".repeat(64),
		)) {
			assertTrue("$image should read as a distribution", DistroSearchModel.looksLikeDistribution(image))
		}
	}

	@Test
	fun `an application image is not one, even under a distribution's own namespace`() {
		// Every string here is a real Docker Hub result measured against this app's own search command — the reason matching is
		// exact rather than "anything under opensuse/ or gentoo/". Distros publish their tooling next to their root filesystems,
		// and `alpine/helm` is the case that started it: offered as an operating system, it downloads a Kubernetes package manager.
		for (image in listOf(
			"rust",
			"rustlang/rust",
			"i386/rust",
			"postgres",
			"nginx",
			"debianutils",
			"alpine/helm",
			"alpine/git",
			"ubuntu/nginx",
			"ubuntu/squid",
			"opensuse/portus",
			"opensuse/python",
			"gentoo/portage",
			"rockylinux/rocky-toolbox",
			"centos/postgresql-10-centos7",
			"mstormo/suse",
			"",
		)) {
			assertFalse("$image is not an operating system", DistroSearchModel.looksLikeDistribution(image))
		}
	}

	@Test
	fun `results split into operating systems and the rest, keeping Hub's order`() {
		val split = DistroSearchModel.split(
			listOf("rustlang/rust", "alpine/helm", "alpine", "opensuse/leap", "postgres"),
		)
		assertEquals(listOf("alpine", "opensuse/leap"), split.distributions)
		assertEquals(listOf("rustlang/rust", "alpine/helm", "postgres"), split.others)
		assertEquals(5, split.total)
	}

	@Test
	fun `a term that matches no distribution still reports what came back`() {
		// The screen has to be able to say "none of these are distros" instead of showing twenty tiles and implying they are.
		val split = DistroSearchModel.split(listOf("rust", "rustlang/rust", "docker.io/rust"))
		assertEquals(0, split.distributions.size)
		assertEquals(3, split.total)
	}
}
