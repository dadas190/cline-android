package ai.cline.host

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The read policy [WorkspaceStore] and [SshConnectionStore] share, pinned without a Context.
 *
 * Both stores answer "what is in these prefs" on the main thread of a screen that is already up, and both have to
 * survive a value they did not write: a hand-edit, a half-written file, a build that meant something else by the same
 * key. The contract under test is what happens then — an empty list or a null, never a crash and never a silently
 * wrong entry — because that is the difference between a picker that shows the default form and one that takes the
 * app down on launch.
 */
class JsonRecordsTest {

	/** The simplest record shape the policy can be exercised with: a `tag` field, present and non-empty or not a record. */
	private fun parseTag(json: JSONObject?): String? = json?.optString("tag")?.takeIf { it.isNotEmpty() }

	@Test
	fun blankAndMissingReadAsNothing() {
		assertEquals(emptyList<String>(), JsonRecords.list<String>(null, "T", "things", ::parseTag))
		assertEquals(emptyList<String>(), JsonRecords.list<String>("", "T", "things", ::parseTag))
		assertEquals(emptyList<String>(), JsonRecords.list<String>("   ", "T", "things", ::parseTag))
		assertNull(JsonRecords.single<String>(null, "T", "thing", ::parseTag))
		assertNull(JsonRecords.single<String>("", "T", "thing", ::parseTag))
	}

	@Test
	fun aListThatWillNotParseReadsAsEmpty() {
		// Not an array at all, and an array cut in half: both are what a kill mid-write or a stray edit leaves behind.
		assertEquals(emptyList<String>(), JsonRecords.list("""{"tag":"one"}""", "T", "things", ::parseTag))
		assertEquals(emptyList<String>(), JsonRecords.list("""[{"tag":"one"},{"tag":""""", "T", "things", ::parseTag))
		assertEquals(emptyList<String>(), JsonRecords.list("not json at all", "T", "things", ::parseTag))
	}

	@Test
	fun aRecordThatWillNotParseIsDroppedAndTheRestSurviveInOrder() {
		val json = """[{"tag":"one"},42,{"tag":""},{"tag":"three"},null]"""
		assertEquals(listOf("one", "three"), JsonRecords.list<String>(json, "T", "things", ::parseTag))
	}

	@Test
	fun aSingleThatIsTheWrongShapeIsNullRatherThanAThrow() {
		assertEquals("one", JsonRecords.single<String>("""{"tag":"one"}""", "T", "thing", ::parseTag))
		// An array where a record belongs is a parse error inside `single`, which the policy turns into null.
		assertNull(JsonRecords.single<String>("""[{"tag":"one"}]""", "T", "thing", ::parseTag))
		assertNull(JsonRecords.single<String>("garbage", "T", "thing", ::parseTag))
	}
}