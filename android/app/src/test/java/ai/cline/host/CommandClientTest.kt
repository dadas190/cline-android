package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The script composition [NativeSshCommandClient] does before a command reaches a remote shell.
 *
 * [NativeSshCommandClient.prepare] is the one part of that client that can be verified without an ssh server to talk
 * to, and it is the part with the sharp edges: an unquoted interpolation would run whatever a workspace path or an env
 * value contains, and dropping cwd or env would silently run the command somewhere else. These tests pin the shape of
 * the composed script — quoting, the cwd guard's exit code, the default timeout — for the same reason [TargetCommandsTest]
 * pins the Termux side: the composition is the contract, the server is the unknown.
 */
class CommandClientTest {

	@Test
	fun aBareCommandRunsAsIs() {
		val prepared = NativeSshCommandClient.prepare("""{"command":"ls -la"}""")
		assertNull(prepared.error)
		assertEquals("ls -la", prepared.command)
		assertEquals(DEFAULT_COMMAND_TIMEOUT_MS, prepared.timeoutMs)
	}

	@Test
	fun aMalformedOrEmptyRequestIsAnErrorRatherThanAThrow() {
		val malformed = NativeSshCommandClient.prepare("not json")
		// The exact parse message differs between org.json implementations; the prefix and the refusal are the contract.
		assertEquals("malformed command request: ", malformed.error?.take(27))
		assertEquals("", malformed.command)

		val empty = NativeSshCommandClient.prepare("""{"command":""}""")
		assertEquals("command request had no command", empty.error)
	}

	@Test
	fun aCommandWithNoCommandIsRefused() {
		val prepared = NativeSshCommandClient.prepare("""{"cwd":"/tmp"}""")
		assertEquals("command request had no command", prepared.error)
	}

	@Test
	fun anEnvValueWithASpaceStaysOneArgument() {
		val prepared = NativeSshCommandClient.prepare("""{"command":"echo hi","env":{"PATH":"/usr/bin","NOTE":"a note"}}""")
		assertNull(prepared.error)
		// Both exports are quoted by shq, so the space in the value is data and not a separator.
		assertEquals("export PATH='/usr/bin'; export NOTE='a note'; echo hi", prepared.command)
	}

	@Test
	fun aQuoteInTheValueIsEscapedNotInjected() {
		val prepared = NativeSshCommandClient.prepare("""{"command":"true","env":{"K":"it's"}}""")
		assertNull(prepared.error)
		assertEquals("export K='it'\\''s'; true", prepared.command)
	}

	@Test
	fun theCwdGuardExitsTheTransportCodeWhenTheWorkspaceIsGone() {
		val prepared = NativeSshCommandClient.prepare("""{"command":"ls","cwd":"/data/data/com termux/files/home"}""")
		assertNull(prepared.error)
		// Exit 68 is `CWD_UNREACHABLE_EXIT` on both sides of the bridge: the host's transport reads it as "the workspace
		// path is wrong", and this class must compose the same guard or a remote cwd that vanished would look like a
		// command failure instead.
		assertEquals("cd '/data/data/com termux/files/home' || exit 68; ls", prepared.command)
	}

	@Test
	fun anExplicitTimeoutWins() {
		val prepared = NativeSshCommandClient.prepare("""{"command":"sleep 9","timeoutMs":1500}""")
		assertEquals(1_500L, prepared.timeoutMs)
	}

	@Test
	fun aFireAndForgetRequestIsRecognisedFromItsBackgroundFlag() {
		// The engine routes these around the persistent command channel — whose per-request timeout is a real `timeout`
		// kill and whose one-command-at-a-time contract would stall everything behind it — onto a one-shot task of their
		// own. Everything else must keep running the way it always has.
		assertTrue(isFireAndForgetRequest("""{"command":"exec sleep 600","background":true}"""))
		assertFalse(isFireAndForgetRequest("""{"command":"ls","background":false}"""))
		assertFalse(isFireAndForgetRequest("""{"command":"ls"}"""))
		// A malformed request is not a launch: it fails downstream where the command is actually parsed, with the
		// same message it always had.
		assertFalse(isFireAndForgetRequest("not json"))
	}
}