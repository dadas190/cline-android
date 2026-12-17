package ai.cline.host

import android.util.Log
import java.io.IOException
import java.net.Socket
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The loopback socket shell that gives a Termux-backed workspace a live terminal.
 *
 * **Why this exists.** A workspace on Termux or a proot distro gets its commands through `RUN_COMMAND`:
 * one process, captured stdout, gone. There is no tty and no live stdio in that, so nothing a shell
 * remembers between commands — a `cd`, an export, a prompt that stays put — has anywhere to live, and the
 * app cannot fork a process into Termux's sandbox either. So the pipe runs the other way, exactly like
 * [McpPipeServer]: this class binds a socket on `127.0.0.1`, launches a shell through the normal command
 * channel with its stdio attached to a connection *to* us, and the shell stays live for as long as the
 * tab that opened it:
 *
 * ```text
 * exec 3<>/dev/tcp/127.0.0.1/<port>; printf <token> >&3; exec bash -i <&3 >&3 2>&3
 * ```
 *
 * The token gates the connection for the reason [McpPipeServer]'s does: any app on the device can dial
 * another app's loopback port, so the peer must prove a random token as its first line before a single
 * byte of shell is honored. The token travels in the command line, which Termux can see — the same trust
 * boundary a desktop stdio server already lives inside.
 *
 * **What it is not: a pty.** A real tty needs a program on the far side to allocate one — `script`,
 * python, sshd — and none of them is guaranteed installed, so this transport adds no dependencies of its
 * own and carries no pty. What that buys and costs, honestly: a line-based shell (Termux's bash, a
 * distro's default shell) is fully live — prompts, history, `cd`, exports, pipelines — while full-screen
 * programs that need a terminal device (`top`, `vim`, `htop`) do not run here; the SSH page is the one
 * that carries a pty. [TerminalHandle]'s resize probe is a no-op for the same reason: there is no window
 * on the far side to change, the grid resizes locally, and line-based output adapts to it.
 *
 * **Closing the socket is the kill.** EOF is how a stdio shell is normally asked to stop, as [McpPipeServer]
 * documents: [TerminalHandle.disconnect] closes the connection, the far side's shell sees EOF on its
 * stdin and exits, and nothing is orphaned — not even when the app itself dies first.
 */
object SocketShell {

	private const val TAG = "ClineSocketShell"

	/** How long the far side gets to dial in before the shell is declared dead. */
	const val DIAL_TIMEOUT_MS = 20_000L

	/** A connected peer that has not offered the token this fast is not our shell. */
	private const val HANDSHAKE_TIMEOUT_MS = 15_000

	/** The accept wait is sliced this finely so the deadline is owned by the loop, not the platform. */
	private const val ACCEPT_POLL_MS = 1_000L

	private const val TOKEN_BYTES = 16
	private const val HANDSHAKE_MAX_BYTES = 256
	private const val READ_CHUNK_BYTES = 16 * 1024

	/**
	 * Bind a listener, launch the shell that dials it back, and answer with the handle the session drives —
	 * or the reason there is none. The dial-in wait happens on the caller's thread: [TerminalSession] runs
	 * the opener on a worker and shows *connecting* while it blocks, and a tab closed mid-wait abandons the
	 * result the same way it abandons a slow SSH open.
	 *
	 * [launch] is the command channel — it starts the dial-back script and answers only whether Termux
	 * could be asked at all; the shell's own life is the connection, not a result anybody waits for.
	 */
	internal fun openSocketShell(
		target: WorkspaceTarget,
		launch: (String) -> Boolean,
		timeoutMs: Long,
		onOutput: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
	): Pair<TerminalHandle?, String?> {
		val listening = try {
			LoopbackSockets.bind(0, 4)
		} catch (error: IOException) {
			return null to "could not bind a loopback socket for the shell: ${error.message}"
		}
		val token = LoopbackSockets.token(TOKEN_BYTES)
		if (!launch(dialScript(target, listening.localPort, token))) {
			runCatching { listening.close() }
			return null to
				"Termux could not be asked to start the shell — is it installed, is the RUN_COMMAND permission " +
					"granted, and does it allow external apps?"
		}
		Log.i(TAG, "shell listening on 127.0.0.1:${listening.localPort}")
		val connection = try {
			awaitDialIn(listening, timeoutMs)
		} catch (error: IOException) {
			runCatching { listening.close() }
			Log.w(TAG, "the shell never dialled in: ${error.message}")
			return null to
				"the shell never dialled in — Termux may have refused the command (allow-external-apps?), " +
					"or bash's /dev/tcp is unavailable"
		}
		try {
			val peer = connection.inetAddress
			if (!LoopbackSockets.isLoopback(peer)) {
				Log.w(TAG, "refused a dial-in from ${peer?.hostAddress}")
				closeBoth(connection, listening)
				return null to "the shell dial-in came from ${peer?.hostAddress}, which is not loopback"
			}
			// A peer that never proves the token gets nothing back and no more of its time: it is not our shell.
			connection.soTimeout = HANDSHAKE_TIMEOUT_MS
			val offered = connection.getInputStream().readTokenLine()
			if (offered?.trim() != token) {
				Log.w(TAG, "the dial-in did not present the token; closing")
				closeBoth(connection, listening)
				return null to "the dial-in did not present the token; closing"
			}
			connection.soTimeout = 0
		} catch (error: Exception) {
			closeBoth(connection, listening)
			return null to "the shell handshake failed: ${error.message}"
		}
		// One dial-in per shell: the port is spent, and keeping it bound would only invite a second caller.
		runCatching { listening.close() }
		val dead = AtomicBoolean(false)
		val handle = TerminalHandle(
			isClosedProbe = { connection.isClosed || dead.get() },
			// No pty rides this transport, so a window change has nowhere to go: the grid resizes locally and
			// the far side's line-based output adapts to it. The programs that read the window size are the
			// ones that need the pty this transport does not carry.
			resizeProbe = { _, _ -> },
			streamProvider = { connection.getOutputStream() },
			release = {
				dead.set(true)
				runCatching { connection.close() }
			},
		)
		Thread({ readLoop(connection, dead, onOutput) }, "cline-socket-shell").apply {
			isDaemon = true
			start()
		}
		Log.i(TAG, "shell connected (peer port ${connection.port})")
		return handle to null
	}
	/**
	 * The script Termux's command channel runs to dial the listener back: open fd 3 on the loopback
	 * socket, prove the token on it, then exec the workspace's shell with its stdio on that connection.
	 *
	 * A distro's shell is reached by handing the socket over first — `exec 0<&3 1>&3 2>&3` puts the
	 * connection under the shell's standard streams, `3>&-` closes the descriptor behind it, and
	 * `proot-distro login` is exec'd into what is left: the dial happens in Termux's bash (the one whose
	 * `/dev/tcp` the MCP pipe server already proves), and the guest's shell simply inherits the far end.
	 * `TERM` is set for the same reason everywhere: the far side's readline builds its key map from it,
	 * and a background command channel does not promise one.
	 */
	internal fun dialScript(target: WorkspaceTarget, port: Int, token: String): String {
		val connectBack =
			"exec 3<>/dev/tcp/${LoopbackSockets.LOOPBACK}/$port; " +
				"printf '%s\\n' ${TermuxRunCommandClient.shq(token)} >&3; " +
				"export TERM=xterm-256color; "
		return when (target) {
			is WorkspaceTarget.Termux -> connectBack + "exec bash -i <&3 >&3 2>&3 3>&-"
			is WorkspaceTarget.Distro -> {
				// The guest's shell is forced interactive and gets the socket as its stdio: bash brings
				// readline (prompt, echo, history); a distro without bash — alpine's busybox — falls back
				// to its sh, which reads and runs lines but cannot echo them without a terminal device.
				// That is the honest most a pty-less transport can give a guest, and `-- sh -c` is the
				// same invocation shape the one-shot commands already use.
				val guestShell = "exec bash -i 2>/dev/null || exec sh -i"
				connectBack +
					"exec 0<&3 1>&3 2>&3 3>&-; " +
					"exec proot-distro login ${TermuxRunCommandClient.shq(target.name)} -- sh -c ${TermuxRunCommandClient.shq(guestShell)}"
			}
			is WorkspaceTarget.Connection ->
				error("an SSH workspace carries its own pty — it never dials a socket shell")
		}
	}

	/**
	 * The bounded wait for the dial-in. Every attempt carries its own socket timeout so the ceiling is
	 * owned by this loop rather than by whatever a platform's `accept()` does with one — the deadline has
	 * to hold everywhere, and a shell nobody dials for is a shell that failed, not one that hangs.
	 */
	private fun awaitDialIn(listening: java.net.ServerSocket, timeoutMs: Long): Socket {
		val deadline = System.currentTimeMillis() + timeoutMs
		var accepted: Socket? = null
		while (accepted == null && System.currentTimeMillis() < deadline) {
			listening.soTimeout = (deadline - System.currentTimeMillis()).toInt().coerceIn(1, ACCEPT_POLL_MS.toInt())
			accepted = try {
				listening.accept()
			} catch (timeout: java.io.InterruptedIOException) {
				null
			}
		}
		return accepted ?: throw IOException("nobody dialled in within ${timeoutMs}ms")
	}

	/** The far side's output as it lands: pumped to the session's sink until the socket closes or the shell exits. */
	private fun readLoop(connection: Socket, dead: AtomicBoolean, onOutput: (ByteArray, Int, Int) -> Unit) {
		val input = connection.getInputStream()
		val chunk = ByteArray(READ_CHUNK_BYTES)
		while (!connection.isClosed) {
			val read = try {
				input.read(chunk)
			} catch (error: IOException) {
				break // the tab closed the socket, or the far side died mid-read
			}
			if (read < 0) break // EOF: the shell exited, and the session ends on it
			if (read > 0) onOutput(chunk, 0, read)
		}
		dead.set(true)
		runCatching { connection.close() }
	}

	/**
	 * Read the token line without a [java.io.BufferedReader], which would swallow the shell bytes that
	 * follow it into its own buffer and hand the terminal stream to nobody — the same reader
	 * [McpPipeServer] keeps, for the same reason.
	 */
	private fun java.io.InputStream.readTokenLine(): String? {
		val buffer = ByteArray(HANDSHAKE_MAX_BYTES + 1)
		var length = 0
		while (length < HANDSHAKE_MAX_BYTES) {
			val byte = read()
			if (byte == -1) {
				return if (length == 0) null else String(buffer, 0, length, Charsets.UTF_8)
			}
			if (byte == '\n'.code) {
				return String(buffer, 0, length, Charsets.UTF_8)
			}
			buffer[length++] = byte.toByte()
		}
		return String(buffer, 0, length, Charsets.UTF_8)
	}

	private fun closeBoth(connection: Socket, listening: java.net.ServerSocket) {
		runCatching { connection.close() }
		runCatching { listening.close() }
	}
}

/** The production wiring for a Termux-backed workspace: a session whose shell is a process on this phone
 *  dialing a loopback socket back, launched through [WorkspaceCommands.launchOnTermux] — the same command
 *  channel the workspace's one-shot commands ride. */
fun socketShellSessionFor(
	target: WorkspaceTarget,
	launch: (String) -> Boolean,
	onOutput: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
	onState: (TerminalSession.State) -> Unit,
): TerminalSession = TerminalSession(
	destination = TargetCommands.label(target),
	channelOpener = { _, _, sink -> SocketShell.openSocketShell(target, launch, SocketShell.DIAL_TIMEOUT_MS, sink) },
	onOutput = onOutput,
	onState = onState,
)