package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Per-workspace folder memory, pinned without a Context.
 *
 * The picker opens on the folder of the workspace in use, and — since every save remembers its profile under a
 * deterministic id — a previously used workspace reopens on the folder it last used instead of dropping back to a
 * generic `<home>/cline-workspace` suggestion every time someone switches away and back. The two halves that decide
 * that are pure list logic over saved profiles, so they live in [WorkspaceStore]'s companion and are pinned here:
 * which entry wins when several carry the same id, what counts as a root at all, and that the ids the rows save
 * under are the ids the lookup asks by.
 */
class WorkspaceStoreTest {

	private fun profile(id: String, root: String) = WorkspaceProfile(
		id = id,
		name = id,
		kind = WorkspaceKind.TERMUX,
		workspaceRoot = root,
	)

	@Test
	fun aWorkspaceChosenBeforeReopensOnTheFolderItLastUsed() {
		// The switch-away-and-back case: the recents hold both workspaces, newest first, and the older entry keeps
		// its own root — the memory that used to be overwritten by a fresh suggestion.
		val saved = listOf(
			profile("workspace-termux", "/data/data/com.termux/files/home/cline-workspace"),
			profile("workspace-proot-alpine", "/root/projects"),
			profile("workspace-ssh-dev-box", "/home/dev/code"),
		)
		assertEquals("/root/projects", WorkspaceStore.rememberedRoot(saved, "workspace-proot-alpine"))
		assertEquals("/home/dev/code", WorkspaceStore.rememberedRoot(saved, "workspace-ssh-dev-box"))
	}

	@Test
	fun theWorkspaceInUseWinsWhenTheSavedCopiesDisagree() {
		// `lastRootFor` puts the active profile ahead of the recents: when a hand-edited or stale list disagrees with
		// the profile the app is actually running, the running one is the truth.
		val active = profile("workspace-proot-alpine", "/root/active")
		val recents = listOf(profile("workspace-proot-alpine", "/root/stale"))
		assertEquals("/root/active", WorkspaceStore.rememberedRoot(listOf(active) + recents, "workspace-proot-alpine"))
	}

	@Test
	fun aRootThatIsNotAbsoluteIsRefused() {
		// The same rule the profile's own problem() applies: without a leading slash the path is not somewhere the
		// target can start in, so it is not a remembered root — better nothing than a wrong folder prefilled.
		assertNull(WorkspaceStore.rememberedRoot(listOf(profile("workspace-termux", "projects")), "workspace-termux"))
		assertNull(WorkspaceStore.rememberedRoot(listOf(profile("workspace-termux", "")), "workspace-termux"))
	}

	@Test
	fun aWorkspaceNeverChosenHasNothingToRemember() {
		assertNull(WorkspaceStore.rememberedRoot(emptyList(), "workspace-proot-alpine"))
		assertNull(
			WorkspaceStore.rememberedRoot(
				listOf(profile("workspace-termux", "/data/data/com.termux/files/home")),
				"workspace-proot-alpine",
			),
		)
	}

	@Test
	fun everyRowKindHasItsOwnId() {
		// The three ids the recents key by — the same ones the picker's profileFor saves under, which is what makes
		// "the same row" the same workspace across switches.
		assertEquals("workspace-termux", WorkspaceStore.profileIdFor(WorkspaceTarget.Termux))
		assertEquals("workspace-proot-alpine", WorkspaceStore.profileIdFor(WorkspaceTarget.Distro("alpine")))
		assertEquals(
			"workspace-ssh-dev-box",
			WorkspaceStore.profileIdFor(
				WorkspaceTarget.Connection(SshConnection(id = "dev-box", name = "Dev", host = "10.0.0.2", user = "dev")),
			),
		)
	}

	@Test
	fun theRememberedRootSurvivesTheJsonRoundTrip() {
		// What the picker reads back is what the save wrote: both the id and the root live in the stored profile, and
		// the row's derived id finds it after a toJson/fromJson pass.
		val saved = profile("workspace-proot-ubuntu", "/root/code")
		val parsed = WorkspaceProfile.fromJson(saved.toJson())
		assertEquals(
			"/root/code",
			WorkspaceStore.rememberedRoot(
				listOfNotNull(parsed),
				WorkspaceStore.profileIdFor(WorkspaceTarget.Distro("ubuntu")),
			),
		)
	}
}