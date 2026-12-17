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
 * **A pty when the far side has the tool for one.** What the raw transport cannot give — a prompt, an
 * echo of typed characters, `top`, `vim` — a terminal device gives for free, and the distros mostly
 * ship one allocator: util-linux's `script`. So the dial-back script probes for it — a throwaway
 * `script -qfc true` that exits 0 only when the flags and the stdio handling are real, because
 * busybox's copy on alpine speaks a different option language — and, when the far side has one,
 * execs the shell inside `script -qfc`. On a pty the kernel's line discipline echoes, readline gets
 * a terminal to build its key map from, and the prompt — which bash writes to *stderr*, the POSIX
 * habit that is invisible where both streams meet a tty — comes back through the pty like everything
 * else. Where there is no `script` (Termux's base install, or an image whose copy is busybox's),
 * the raw line-based shell follows in the same script — preceded by a one-line tip naming the
 * install command, because the failed probe is the only place that knows the tip is owed: prompts,
 * history, `cd`, exports, pipelines all live, and the ONLCR the missing tty would have provided is
 * restored locally on the read path, so a bare `\n` still lands at column zero instead of
 * staircasing every line that follows it. Full-screen programs remain the SSH page's on a far side
 * without `script`. [TerminalHandle]'s resize probe stays a no-op: in pty mode
 * the far side keeps the size baked at launch — no channel carries a later window change, and the
 * keyboard's height changes do not touch the width output wraps on — and in raw mode there is no
 * window to change at all.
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
	 * The one-line tip the raw fallback prints before it starts when the pty probe failed: the probe
	 * is the only place that knows `script` is missing, and the tip is the only way the user hears
	 * about it. Naming the install command is the whole job — the probe re-runs on every open, so
	 * the far side upgrades itself to a real pty the next time the tab is opened.
	 */
	private const val TERMUX_NO_SCRIPT_TIP =
		"[cline] no \"script\" on the phone - this shell is line-only (no top/vim). " +
			"Install util-linux (pkg install util-linux) and reopen this tab."
	private const val DISTRO_NO_SCRIPT_TIP =
		"[cline] no usable \"script\" in this image - this shell is line-only (no top/vim). " +
			"Install util-linux (alpine: apk add util-linux) and reopen this tab."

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
		cols: Int,
		rows: Int,
		timeoutMs: Long,
		onOutput: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
	): Pair<TerminalHandle?, String?> {
		val listening = try {
			LoopbackSockets.bind(0, 4)
		} catch (error: IOException) {
			return null to "could not bind a loopback socket for the shell: ${error.message}"
		}
		val token = LoopbackSockets.token(TOKEN_BYTES)
		if (!launch(dialScript(target, listening.localPort, token, cols, rows))) {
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
			// The far side's window size, if it upgraded to a pty, is the one baked at launch: no
			// channel carries a later change, and in the raw mode there is no window to change. The
			// grid still resizes locally, and line-based output adapts to it.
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
	 * socket, prove the token on it, then exec the workspace's shell with its stdio on that connection
	 * — upgraded to a real pty when the far side has the tool for one ([ptyUpgrade]).
	 *
	 * A distro's shell is reached by handing the socket over first — `exec 0<&3 1>&3 2>&3` puts the
	 * connection under the shell's standard streams, `3>&-` closes the descriptor behind it, and
	 * `proot-distro login` is exec'd into what is left: the dial happens in Termux's bash (the one whose
	 * `/dev/tcp` the MCP pipe server already proves), and the guest's shell simply inherits the far end.
	 * `TERM` is set for the same reason everywhere: the far side's readline builds its key map from it,
	 * and a background command channel does not promise one.
	 *
	 * The raw shell's stderr is deliberately *not* redirected anywhere: bash writes its prompt — and,
	 * without a tty, readline's echo of typed characters — to stderr, the POSIX habit that is invisible
	 * on a real terminal where both streams meet. Suppressing it there hides exactly the feedback a
	 * line-based shell lives on.
	 *
	 * A far side that fails the probe also prints one line before the raw shell starts: the tip
	 * naming the package that carries `script` and its install command. That failure is the only
	 * place that knows the tip is owed, and the probe re-runs on every open — the install is the
	 * user's only step.
	 */
	internal fun dialScript(target: WorkspaceTarget, port: Int, token: String, cols: Int, rows: Int): String {
		val connectBack =
			"exec 3<>/dev/tcp/${LoopbackSockets.LOOPBACK}/$port; " +
				"printf '%s\\n' ${TermuxRunCommandClient.shq(token)} >&3; " +
				"export TERM=xterm-256color; "
		val width = cols.coerceIn(2, 500)
		val height = rows.coerceIn(2, 500)
		return when (target) {
			is WorkspaceTarget.Termux ->
				// The command channel's own stdio is not the connection, so the redirections ride the
				// exec'd script — the upgrade and the raw shell alike. The tip rides fd 3 like the
				// token does: the connection is open, and fd 3 has not been handed over yet.
				connectBack +
					ptyUpgrade("exec bash -i", width, height, " <&3 >&3 2>&3 3>&-") +
					"printf '%s\\n' ${TermuxRunCommandClient.shq(TERMUX_NO_SCRIPT_TIP)} >&3; " +
					"exec bash -i <&3 >&3 2>&3 3>&-"
			is WorkspaceTarget.Distro -> {
				// The guest's shell is forced interactive and falls back to the image's sh when it has
				// no bash; `;` rather than `||` because a successful exec is already gone and a failed
				// one leaves this shell here to try the next. `-- sh -c` is the same invocation shape
				// the one-shot commands already use. Inside the guest the socket is already under
				// stdout, so the tip prints plainly — there is no fd 3 to ride.
				val guestShell = "exec bash -i; exec sh -i"
				val tip = "printf '%s\\n' ${TermuxRunCommandClient.shq(DISTRO_NO_SCRIPT_TIP)}; "
				connectBack +
					"exec 0<&3 1>&3 2>&3 3>&-; " +
					"exec proot-distro login ${TermuxRunCommandClient.shq(target.name)} -- sh -c " +
					TermuxRunCommandClient.shq(ptyUpgrade(guestShell, width, height, "") + tip + guestShell)
			}
			is WorkspaceTarget.Connection ->
				error("an SSH workspace carries its own pty — it never dials a socket shell")
		}
	}

	/**
	 * The far side's upgrade to a real pty, and the reason it is a probe rather than a promise: `script`
	 * ships with util-linux on the distros and with busybox on some images, but busybox's copy speaks a
	 * different option language and Termux's base install has none — so the guest asks its own system
	 * first, with a throwaway `script -qfc true` that exits 0 only when the flags and the stdio handling
	 * are real. The upgrade then execs the shell inside `script -qfc`:
	 *
	 * - `stty rows/cols` sizes the new pty from the grid that is open. The far side never learns a later
	 *   window change — there is no channel to carry one — so this is the size the session keeps.
	 * - The shell then runs on a real terminal device: the kernel's line discipline echoes, the prompt
	 *   comes back through the pty whatever stream bash writes it to, readline gets a terminal, and the
	 *   programs that read the window size run.
	 * - A failing probe costs nothing: the raw line-based shell follows in the same script.
	 */
	private fun ptyUpgrade(shellCommand: String, cols: Int, rows: Int, stdio: String): String {
		val ptyCommand = "stty rows $rows cols $cols 2>/dev/null; $shellCommand"
		return "if command -v script >/dev/null 2>&1 && script -qfc true /dev/null >/dev/null 2>&1; " +
			"then exec script -qfc ${TermuxRunCommandClient.shq(ptyCommand)} /dev/null$stdio; fi; "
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
		// A chunk of lone newlines doubles at worst — one inserted return per byte read.
		val expanded = ByteArray(READ_CHUNK_BYTES * 2 + 1)
		var lastWasCr = false
		while (!connection.isClosed) {
			val read = try {
				input.read(chunk)
			} catch (error: IOException) {
				break // the tab closed the socket, or the far side died mid-read
			}
			if (read < 0) break // EOF: the shell exited, and the session ends on it
			if (read == 0) continue
			val (written, cr) = restoreOnlc(chunk, read, expanded, lastWasCr)
			lastWasCr = cr
			if (written > 0) onOutput(expanded, 0, written)
		}
		dead.set(true)
		runCatching { connection.close() }
	}

	/**
	 * The line discipline the missing pty would have provided, restored locally. A tty's output side
	 * turns every `\n` into `\r\n` (ONLCR) so the cursor returns to column zero; a raw socket carries
	 * the bare `\n`, which a terminal emulator reads as "down one row, column unchanged" — every line
	 * that follows staircases across the screen. A far side that upgraded to a pty already sends
	 * `\r\n` (its pty converts on the way out), so the pass is idempotent: a `\n` preceded by a `\r`
	 * rides unchanged, and a lone one gains the return. The `\r` that ends a chunk carries its state
	 * into the next, because a `\r\n` pair may straddle two reads.
	 *
	 * Returns the number of bytes written to [out] and whether the chunk ended on a `\r`.
	 */
	internal fun restoreOnlc(chunk: ByteArray, length: Int, out: ByteArray, lastWasCr: Boolean): Pair<Int, Boolean> {
		var written = 0
		var cr = lastWasCr
		for (index in 0 until length) {
			val byte = chunk[index]
			if (byte == '\n'.code.toByte() && !cr) {
				out[written++] = '\r'.code.toByte()
			}
			out[written++] = byte
			cr = byte == '\r'.code.toByte()
		}
		return written to cr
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
	channelOpener = { cols, rows, sink ->
		SocketShell.openSocketShell(target, launch, cols, rows, SocketShell.DIAL_TIMEOUT_MS, sink)
	},
	onOutput = onOutput,
	onState = onState,
)