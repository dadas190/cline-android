package ai.cline.host

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * The confinement rule of [LocalProotCommandClient]: a guest path becomes a file inside this
 * workspace's rootfs, or it becomes nothing.
 *
 * This is the one place the proot client touches the phone's filesystem with a path that came
 * from the other side of the bridge, so the guard — not the happy path — is what the tests pin.
 * [LocalProotCommandClient.resolveInRootfs] is pure and canonicalizes through the real tree, which
 * means a symlink inside the rootfs that points out of it is caught the same way `../` is: the
 * resolved candidate has to still be under the root. Escape attempts here are file reads and
 * writes of *any* app-private file the guest could name, so the null cases are the point.
 */
class LocalProotCommandClientTest {

	@get:Rule
	val folder = TemporaryFolder()

	@Test
	fun `an absolute guest path lands inside the rootfs`() {
		val rootfs = folder.newFolder("rootfs")
		val resolved = LocalProotCommandClient.resolveInRootfs(rootfs, "/root/code/project")
		assertEquals(File(rootfs, "root/code/project"), resolved)
	}

	@Test
	fun `the root itself resolves to the rootfs`() {
		val rootfs = folder.newFolder("rootfs")
		assertEquals(rootfs.canonicalFile, LocalProotCommandClient.resolveInRootfs(rootfs, "/"))
	}

	@Test
	fun `a path that is not absolute is refused`() {
		// Guest paths come from the host's transport and are absolute; a relative one means the
		// caller composed something wrong, and resolving it against the process's working
		// directory would make the answer depend on where the app happened to be started.
		val rootfs = folder.newFolder("rootfs")
		assertNull(LocalProotCommandClient.resolveInRootfs(rootfs, "root/code"))
		assertNull(LocalProotCommandClient.resolveInRootfs(rootfs, ""))
	}

	@Test
	fun `climbing out with dot-dot is refused`() {
		val rootfs = folder.newFolder("rootfs")
		assertNull(LocalProotCommandClient.resolveInRootfs(rootfs, "/root/../../etc"))
		assertNull(LocalProotCommandClient.resolveInRootfs(rootfs, "/../data"))
	}

	@Test
	fun `a symlink that points out of the rootfs is refused`() {
		val rootfs = folder.newFolder("rootfs")
		val outside = folder.newFolder("outside")
		File(outside, "secret").writeText("not for the guest")
		Files.createSymbolicLink(File(rootfs, "escape").toPath(), outside.toPath())

		// The canonical resolution of /escape is the file outside — the candidate is no longer
		// under the rootfs, so the guard refuses it even though the *name* the guest typed looks
		// perfectly local. This is why the check canonicalizes instead of doing string surgery.
		assertNull(LocalProotCommandClient.resolveInRootfs(rootfs, "/escape"))
		assertNull(LocalProotCommandClient.resolveInRootfs(rootfs, "/escape/secret"))
	}

	@Test
	fun `a symlink that stays inside the rootfs is followed`() {
		val rootfs = folder.newFolder("rootfs")
		File(rootfs, "real").mkdirs()
		Files.createSymbolicLink(File(rootfs, "link").toPath(), File(rootfs, "real").toPath())
		val resolved = LocalProotCommandClient.resolveInRootfs(rootfs, "/link/file.txt")
		assertEquals(File(rootfs, "real/file.txt"), resolved)
	}

	@Test
	fun `a missing file still resolves, so the caller can answer not-found`() {
		// Reads of files that do not exist yet (and writes that create them) must reach the File
		// layer to produce their own "no such file" / create semantics; the guard is about *where*,
		// not about *what is there*.
		val rootfs = folder.newFolder("rootfs")
		val resolved = LocalProotCommandClient.resolveInRootfs(rootfs, "/root/new-file.txt")
		assertEquals(File(rootfs, "root/new-file.txt"), resolved)
	}
}
