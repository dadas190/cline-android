package ai.cline.host

import android.content.Context
import android.util.Log
import com.jcraft.jsch.ChannelExec
import com.jcraft.jsch.ChannelShell
import com.jcraft.jsch.ChannelSftp
import com.jcraft.jsch.JSch
import com.jcraft.jsch.KeyPair
import com.jcraft.jsch.Session
import com.jcraft.jsch.SftpException
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.security.Security
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.json.JSONObject

/**
 * The answer from one command that ran on a remote machine.
 *
 * Shaped like what Termux hands back — stdout, stderr, an exit code, and whether output was cut — because the host
 * parses a single `ShellChannelResponse` no matter where the command went (`android/host/src/exec/channel.ts`). Keeping
 * the shape identical is what lets a remote workspace reuse every tool above the transport unchanged.
 */
data class SshCommandResult(
	val stdout: String,
	val stderr: String,
	val exitCode: Int,
	val truncated: Boolean = false,
) {
	val ok: Boolean get() = exitCode == 0

	/** The most useful thing to show a human about a failed command. */
	fun detail(): String =
		listOf(stderr, stdout).firstOrNull { it.isNotBlank() }
			?.lines()
			?.filter { it.isNotBlank() }
			?.takeLast(MAX_DETAIL_LINES)
			?.joinToString("\n")
			.orEmpty()

	/** The frame the host expects on `__clineSettleCommand`. */
	fun toJson(): String =
		JSONObject().apply {
			put("stdout", stdout)
			put("stderr", stderr)
			put("exitCode", exitCode)
			if (truncated) put("truncated", true)
		}.toString()

	private companion object {
		private const val MAX_DETAIL_LINES = 12
	}
}

/**
 * Cline's own SSH client: what makes a remote workspace need nothing installed on this phone.
 *
 * **Why it exists.** Every SSH command used to be the `ssh` binary running *inside Termux*, so the one use case that is
 * purely remote still demanded a terminal emulator, its `RUN_COMMAND` permission, and its `allow-external-apps` policy —
 * three gates that have nothing to do with reaching a machine over the network. This object speaks SSH directly (JSch,
 * the maintained fork), so an SSH workspace boots on a phone with no Termux installed at all.
 *
 * **What it owns.** Keys and host keys live here, in this app's private storage under `filesDir/ssh`, rather than in
 * Termux's `~/.ssh`. The credential belongs to whichever program connects, and an app cannot read another app's home
 * directory anyway. The consequence — surfaced in [SshConnectionsActivity] — is that a connection saved by an older
 * build authorizes this device's new key once before it works again.
 *
 * **Host keys are trusted on first use, then pinned.** OpenSSH's `accept-new` is exactly that posture and JSch does not
 * implement it, so [newSession] gets the effect from our own `known_hosts`: a host not in the file connects with
 * checking off (which records it), and every later connection verifies and fails closed if the key changed. Prompting is
 * not an option — there is no terminal here to prompt in, and a question nobody can answer hangs until the watchdog.
 *
 * **Failures keep ssh's vocabulary on purpose.** The host decides whether a dropped connection may be re-sent by looking
 * for exit 255 plus a connection-shaped message (`isTransientSshFailure` in `exec/target-transport.ts`) and only retries
 * when the far side provably never ran the command. So [failure] answers 255 with JSch's own words for "could not
 * connect" and a definitive `Permission denied` line for an authentication refusal, while giving up on a command that
 * was already running gets its own code ([TIMEOUT_EXIT]), which nothing replays.
 */
object NativeSsh {

	private const val TAG = "ClineNativeSsh"

	/** ssh's own code for "the client failed before the command ran"; the host's retry rule keys off it. */
	const val UNREACHABLE_EXIT = 255

	/**
	 * This side gave up on a running command and closed its channel.
	 *
	 * Deliberately not [UNREACHABLE_EXIT]: exit 255 with "timed out" in the text sits on the host's list of failures
	 * that are safe to re-send, and a command cut after two minutes may have written half its work. 124 is the
	 * conventional shell timeout code and nothing retries it.
	 */
	const val TIMEOUT_EXIT = 124

	/**
	 * The budget for a session real work will run on: TCP handshake plus key exchange with a host that is alive but far
	 * away — cellular, or behind a busy jump box. A host that is *down* is not what this waits out; [HEALTH_CONNECT_TIMEOUT_MS]
	 * covers that, and the picker shows its verdict before any turn opens a session.
	 */
	const val CONNECT_TIMEOUT_MS = 6_000

	/**
	 * Health checks walk every saved connection in turn, and "test connection" blocks a finger, so an unreachable box gets
	 * three seconds: enough for a handshake on any live network, short enough that a switched-off server reads as switched
	 * off while the user is still looking at the screen.
	 */
	const val HEALTH_CONNECT_TIMEOUT_MS = 3_000

	/** Keepalive on a session held open between tool calls; a phone's NAT drops idle connections fast. */
	private const val KEEPALIVE_MS = 15_000

	/**
	 * How far past the caller's budget to wait before cutting the channel. The backend wraps its own scripts in
	 * `timeout`, so this is a backstop — and it must sit above the caller's number, or this side gives up on a command
	 * that was about to answer.
	 */
	private const val SLACK_MS = 5_000L

	/** Per-stream ceiling: a `cat` of a big file must not exhaust the heap the way it would through Termux's Binder. */
	private const val MAX_OUTPUT_CHARS = 1_000_000

	/** RSA fallback for a device that cannot produce an ed25519 key. */
	private const val RSA_BITS = 3072

	/** One cached session per connection, each with its own lock so two screens cannot open the same box twice. */
	private class Slot {
		val lock = Any()
		var session: Session? = null
	}

	private val slots = ConcurrentHashMap<String, Slot>()

	/**
	 * Standalone terminal sessions per connection — the shell page's, off the cache above. [close] hangs them
	 * up with the connection they belong to: a forgotten or edited connection is the one outside reason to end
	 * a terminal that belongs to it.
	 */
	private val standaloneTerminals = ConcurrentHashMap<String, MutableSet<Session>>()

	@Volatile
	private var providerInstalled = false

	/* ------------------------------------------------------------------- keys */

	/** Where this app keeps its SSH material: private storage, so never readable by another app. */
	fun keyDirectory(context: Context): File = File(context.filesDir, "ssh").apply { if (!exists()) mkdirs() }

	fun knownHostsFile(context: Context): File = File(keyDirectory(context), "known_hosts")

	fun privateKeyFile(context: Context, connection: SshConnection): File =
		File(keyDirectory(context), connection.keyFileName)

	fun publicKeyFile(context: Context, connection: SshConnection): File =
		File(keyDirectory(context), "${connection.keyFileName}.pub")

	fun hasKey(context: Context, connection: SshConnection): Boolean = privateKeyFile(context, connection).isFile

	/** The public half as one `authorized_keys` line, or null when this device has no key for it yet. */
	fun publicKey(context: Context, connection: SshConnection): String? =
		publicKeyFile(context, connection).takeIf { it.isFile }?.readText()?.trim()?.ifBlank { null }

	/**
	 * Create this device's key pair for [connection] unless it already has one. See [generate] for the algorithm
	 * choice and the on-disk format.
	 *
	 * @return the private key file, or null when generation failed — callers say so on screen; nothing throws into a UI.
	 */
	fun ensureKey(context: Context, connection: SshConnection): File? {
		val privateFile = privateKeyFile(context, connection)
		if (privateFile.isFile) {
			// Re-apply the mode on every path: a key written by an older build can carry whatever permissions its
			// writer happened to leave, and JSch reads this file as itself—0200 made every connect fail with EACCES.
			restrict(privateFile)
			return privateFile
		}
		installProvider()
		return try {
			val pair = generate(context, privateFile) ?: return null
			publicKeyFile(context, connection).outputStream().use {
				pair.writePublicKey(it, "cline-android:${connection.id}")
			}
			restrict(privateFile)
			Log.i(TAG, "generated a device key for ${describe(connection)}")
			privateFile
		} catch (error: Exception) {
			Log.e(TAG, "could not generate a key for ${describe(connection)}", error)
			privateFile.delete()
			null
		}
	}

	/**
	 * Make a key file owner-read-and-write only (0600), the way ssh refuses to use anything looser.
	 *
	 * Both bits have to be set explicitly: `setReadable(false)` followed by only `setWritable(true)` leaves 0200, and
	 * JSch then fails to open its own key with `EACCES` (found on device — the connection died in `addIdentity`).
	 * The app's storage is already private; this is belt and braces for a credential, never a reason to lock the app
	 * out of it.
	 */
	private fun restrict(file: File) {
		try {
			file.setReadable(false, false)
			file.setWritable(false, false)
			file.setReadable(true, false)
			file.setWritable(true, false)
		} catch (ignored: Exception) {
		}
	}

	/**
	 * Make a key pair and put its private half at [privateFile]: ed25519 first, because every current sshd prefers it
	 * and BouncyCastle makes it available on a Java 8 runtime; RSA 3072 behind it, so a device that cannot produce one
	 * still gets a working connection instead of an error at setup. The algorithm only decides what sits in this app's
	 * storage, never whether the server can be reached.
	 *
	 * The writer is `writeOpenSSHv1PrivateKey`, not `writePrivateKey`: JSch serialises an EdDSA key only in the OpenSSH
	 * v1 format, and `writePrivateKey` goes through `KeyPairEdDSA.getPrivateKey()`, which throws
	 * `UnsupportedOperationException` — found on device, where it made every save fail with "could not make a key".
	 * sshd reads the OpenSSH format natively, and JSch reads the file back from it. A failed attempt deletes its output
	 * rather than leaving a truncated key that every later run would fail to parse.
	 */
	private fun generate(context: Context, privateFile: File): KeyPair? {
		val jsch = JSch()
		for (type in intArrayOf(KeyPair.ED25519, KeyPair.RSA)) {
			val label = if (type == KeyPair.RSA) "RSA $RSA_BITS" else "ed25519"
			try {
				val pair =
					if (type == KeyPair.RSA) KeyPair.genKeyPair(jsch, type, RSA_BITS) else KeyPair.genKeyPair(jsch, type)
				privateFile.delete()
				pair.writeOpenSSHv1PrivateKey(privateFile.absolutePath, null, "cline-android")
				Log.i(TAG, "created a $label key")
				return pair
			} catch (error: Exception) {
				Log.i(TAG, "no $label key (${error.message})")
				privateFile.delete()
			}
		}
		return null
	}

	/** Delete this device's key when its connection is forgotten. The server's `authorized_keys` line is left alone. */
	fun forgetKey(context: Context, connection: SshConnection) {
		close(connection.id)
		privateKeyFile(context, connection).delete()
		publicKeyFile(context, connection).delete()
	}

	/* --------------------------------------------------------------- sessions */

	/** Drop a cached session — after the connection is edited or forgotten, or when the engine shuts down.
	 *  The standalone terminals of that connection go with it: they belong to it. */
	fun close(connectionId: String) {
		slots.remove(connectionId)?.let { slot -> synchronized(slot.lock) { slot.session?.disconnect() } }
		standaloneTerminals.remove(connectionId)?.forEach { session -> runCatching { session.disconnect() } }
		// A folder that existed on one session may not exist on the next (a container restarted, a mount gone), so the
		// directory cache dies with the socket it described.
		knownDirs.remove(connectionId)
	}

	fun closeAll() = (slots.keys + standaloneTerminals.keys).toList().forEach { close(it) }

	/** `user@host:port`, for status lines and Logcat. */
	fun describe(connection: SshConnection): String = "${connection.user}@${connection.host}:${connection.port}"

	private fun installProvider() {
		if (providerInstalled) {
			return
		}
		synchronized(this) {
			if (!providerInstalled) {
				if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) {
					Security.addProvider(BouncyCastleProvider())
				}
				providerInstalled = true
			}
		}
	}

	/** Whether this host already has a pinned key, which decides between verifying it and recording it. */
	private fun hostIsKnown(context: Context, connection: SshConnection): Boolean {
		val file = knownHostsFile(context)
		if (!file.isFile) {
			return false
		}
		val needle = patternFor(connection)
		return try {
			file.readLines().any { line ->
				val entry = line.trimStart()
				entry.startsWith("$needle ") || entry.startsWith("[$needle]") || entry.startsWith("$needle,")
			}
		} catch (error: Exception) {
			Log.w(TAG, "known_hosts could not be read: ${error.message}")
			false
		}
	}

	/** The token a known_hosts line starts with for this connection — `[host]:port` when it is not port 22. */
	private fun patternFor(connection: SshConnection): String =
		if (connection.port == SshConnection.DEFAULT_SSH_PORT) {
			connection.host
		} else {
			"[${connection.host}]:${connection.port}"
		}

	/**
	 * Open a session and authenticate.
	 *
	 * [password] is for [authorizeKey] alone; every other path uses the device key, so no password is ever kept and the
	 * standing `PreferredAuthentications` is `publickey` by itself.
	 *
	 * The host-key posture is read from our own file rather than asked of a person: not known yet means checking is off
	 * for this one connection so JSch records the key, and known means strict — a changed key fails here instead of
	 * silently continuing onto a machine that is no longer the one that was approved.
	 */
	private fun newSession(context: Context, connection: SshConnection, password: String?, connectTimeoutMs: Int): Session {
		installProvider()
		val jsch = JSch()
		val knownHosts = knownHostsFile(context)
		if (knownHosts.isFile) {
			jsch.setKnownHosts(knownHosts.absolutePath)
		}
		val session = jsch.getSession(connection.user, connection.host, connection.port)
		session.setConfig("StrictHostKeyChecking", if (hostIsKnown(context, connection)) "yes" else "no")
		session.setConfig(
			"PreferredAuthentications",
			if (password != null) "password,keyboard-interactive" else "publickey",
		)
		session.setConfig("ConnectTimeout", connectTimeoutMs.toString())
		// Nothing may stop and wait for a human: without this JSch blocks on a UserInfo that does not exist.
		session.setConfig("NumberOfPasswordPrompts", "1")
		if (password != null) {
			session.setPassword(password)
		} else {
			val key = privateKeyFile(context, connection)
			if (!key.isFile) {
				throw IllegalStateException("this device has no key for ${describe(connection)} yet")
			}
			jsch.addIdentity(key.absolutePath)
		}
		session.connect(connectTimeoutMs)
		session.setServerAliveInterval(KEEPALIVE_MS)
		return session
	}

	/* -------------------------------------------------------------- execution */

	/**
	 * Run one already-composed shell command line on the far side and wait for it.
	 *
	 * Blocking, and correct from any worker thread: screens call it off the UI thread (see [WorkspaceCommands]) and the
	 * engine calls it from its own pool. The cached session is reused; a session that turns out to be dead is reopened
	 * once, because a phone that slept past a keepalive interval always looks like that on the first command after.
	 *
	 * @param commandLine what to exec verbatim. For a workspace this is `sh -c '<script>'` as composed by
	 *   `nativeSshTransport` in `android/host/src/exec/target-transport.ts`, which already folded the workspace path and
	 *   environment into the script. There is no cwd argument here on purpose: the far side's login shell would otherwise
	 *   start somewhere the backend never asked for.
	 */
	fun run(context: Context, connection: SshConnection, commandLine: String, timeoutMs: Long): SshCommandResult {
		if (!hasKey(context, connection) && ensureKey(context, connection) == null) {
			return failure("this device could not create a key for ${describe(connection)}")
		}
		val slot = slots.getOrPut(connection.id) { Slot() }
		synchronized(slot.lock) {
			var attempt = 0
			while (true) {
				attempt++
				if (slot.session?.isConnected != true) {
					val (opened, reason) = openOrReason(context, connection, slot, quick = false)
					if (opened == null) {
						return failure(reason ?: "could not reach ${describe(connection)}")
					}
				}
				val session = slot.session ?: return failure("could not reach ${describe(connection)}")
				val outcome = exec(session, commandLine, timeoutMs)
				if (outcome.reopenable && attempt == 1) {
					Log.w(TAG, "session to ${describe(connection)} died mid-command; reconnecting once")
					session.disconnect()
					slot.session = null
					continue
				}
				return outcome.response
			}
		}
	}

	/**
	 * Connect with a password and put this device's public key in the server's `authorized_keys`.
	 *
	 * The password is spent inside this call: it goes to JSch's own authentication and nowhere else — not into a shell
	 * command line, not into a file, not into a log. That is strictly better than what it replaces, which wrote it to a
	 * file in Termux's home and pointed `SSH_ASKPASS` at it, leaving another process able to read both the password and
	 * the command that consumed it.
	 *
	 * The key travels over the already-authenticated channel as the stdin of a four-line POSIX script, so nothing has to
	 * exist on the far side but a shell. Re-running is safe: an existing line is left alone rather than duplicated.
	 */
	fun authorizeKey(
		context: Context,
		connection: SshConnection,
		password: String,
		timeoutMs: Long = 60_000L,
	): SshCommandResult {
		val publicKeyText = publicKey(context, connection)
			?: return failure("this device has no key for ${describe(connection)} yet")
		if (password.isBlank()) {
			return failure("a password is needed once, to authorize this device's key on the server")
		}
		var session: Session? = null
		return try {
			session = newSession(context, connection, password, CONNECT_TIMEOUT_MS)
			val script =
				"mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && " +
					"chmod 600 ~/.ssh/authorized_keys && key=" + shellQuote(publicKeyText) + " && " +
					"grep -qxF \"\$key\" ~/.ssh/authorized_keys || printf '%s\\n' \"\$key\" >> ~/.ssh/authorized_keys"
			exec(session, "sh -c " + shellQuote(script), timeoutMs).response
		} catch (error: Exception) {
			failure("authorizing the key failed: ${messageOf(error)}")
		} finally {
			// Whatever happened, a session authenticated by password must not stay in the pool.
			close(connection.id)
			session?.disconnect()
		}
	}

	/**
	 * Whether this saved connection works as it stands: reachable, and holding this app's key.
	 *
	 * Runs `pwd` rather than a bespoke ping so the answer covers what an agent actually needs — authentication worked
	 * *and* a shell started. [quick] shortens the connect timeout, because the picker checks every saved connection in
	 * turn and one box that is switched off must not hold up the list.
	 */
	fun probe(context: Context, connection: SshConnection, quick: Boolean = true): SshCommandResult {
		// Make the key before asking whether it works: a device that has never connected still has to show its public
		// half so it can be authorized, and "no key yet" must reach the caller as the same answer the server gives —
		// `Permission denied (publickey)` — rather than as a special case only this screen understands.
		if (!hasKey(context, connection) && ensureKey(context, connection) == null) {
			return failure("this device could not create a key for ${describe(connection)}")
		}
		val slot = slots.getOrPut(connection.id) { Slot() }
		synchronized(slot.lock) {
			if (slot.session?.isConnected != true) {
				val (opened, reason) = openOrReason(context, connection, slot, quick)
				if (opened == null) {
					return failure(reason ?: "could not reach ${describe(connection)}")
				}
			}
			val session = slot.session ?: return failure("could not reach ${describe(connection)}")
			return exec(session, "pwd", if (quick) HEALTH_CONNECT_TIMEOUT_MS.toLong() else 60_000L).response
		}
	}

	/**
	 * Open a session and cache it, or hand back the reason it could not be opened.
	 *
	 * The reason matters because "connection refused", "Permission denied (publickey)" and "unknown host" have three
	 * different fixes, and a caller that only learns "no session" cannot pick between them.
	 */
	private fun openOrReason(context: Context, connection: SshConnection, slot: Slot, quick: Boolean): Pair<Session?, String?> =
		try {
			newSession(context, connection, null, if (quick) HEALTH_CONNECT_TIMEOUT_MS else CONNECT_TIMEOUT_MS)
				.also { slot.session = it } to null
		} catch (error: Exception) {
			Log.w(TAG, "ssh to ${describe(connection)} failed: ${messageOf(error)}")
			null to messageOf(error)
		}

	/** What one exec attempt produced, plus whether the session behind it is now worthless. */
	private class ExecOutcome(val response: SshCommandResult, val reopenable: Boolean)

	/**
	 * Open an exec channel, send [commandLine], and gather both streams until the far side closes them or the budget
	 * runs out.
	 *
	 * Output arrives by push, not by pull: JSch writes it into [BoundedSink]s on its own thread the moment packets
	 * land, so a command that finishes in the time it takes to open the channel is still reported whole.
	 */
	private fun exec(session: Session, commandLine: String, timeoutMs: Long): ExecOutcome {
		var channel: ChannelExec? = null
		return try {
			channel = session.openChannel("exec") as ChannelExec
			channel.setCommand(commandLine)
			// JSch pushes both streams into these sinks on its own thread as data arrives, so nothing can slip through
			// the gap between the command finishing and this side getting around to read. Reading the channel's
			// InputStreams instead loses every buffered byte if the command is short — `pwd`, `test -d …` finish and close
			// the channel inside connect(), and a closed JSch channel hands back nothing on read. That looked exactly like
			// a server that ran the command and printed nothing, and it hit the folder suggestion while browsing (bigger,
			// slower output) kept winning the race.
			val stdout = BoundedSink()
			val stderr = BoundedSink()
			channel.setOutputStream(stdout)
			channel.setErrStream(stderr)
			// Opening the channel gets the shortened budget a quick probe was given for the socket, or a dead host would
			// still hold a health check open for the full session timeout after `connect` had already decided it was dead.
			channel.connect(minOf(CONNECT_TIMEOUT_MS.toLong(), timeoutMs.coerceAtLeast(1_000L)).toInt())
			val deadline = System.currentTimeMillis() + timeoutMs.coerceAtLeast(1_000L) + SLACK_MS
			while (!channel.isClosed && System.currentTimeMillis() < deadline) {
				try {
					Thread.sleep(25)
				} catch (error: InterruptedException) {
					Thread.currentThread().interrupt()
					break
				}
			}
			val timedOut = !channel.isClosed
			if (timedOut) {
				channel.disconnect()
			}
			when {
				timedOut ->
					ExecOutcome(
						SshCommandResult(
							stdout = stdout.text(),
							stderr = stderr.text() +
								"\ncline: the command exceeded its ${timeoutMs}ms budget and Cline closed its channel. " +
								"Part of it may have run.",
							exitCode = TIMEOUT_EXIT,
							truncated = stdout.truncated || stderr.truncated,
						),
						reopenable = false,
					)
				else ->
					ExecOutcome(
						SshCommandResult(
							stdout = stdout.text(),
							stderr = stderr.text(),
							// A server that closes a channel without sending exit-status says nothing; 0 is the only
							// honest reading of "it ran and did not complain".
							exitCode = channel.exitStatus.takeIf { it != -1 } ?: 0,
							truncated = stdout.truncated || stderr.truncated,
						),
						reopenable = false,
					)
			}
		} catch (error: Exception) {
			val text = messageOf(error)
			// A channel that cannot be opened means the session is gone or the server refused it: the cached session must
			// not be reused, and connection-shaped wording keeps the host's re-send rule working.
			ExecOutcome(failure(text), reopenable = error is java.io.IOException || text.contains("connection", true))
		} finally {
			try {
				channel?.disconnect()
			} catch (error: Exception) {
				Log.d(TAG, "channel cleanup: ${error.message}")
			}
		}
	}

	/* --------------------------------------------------------------- channels */

	/**
	 * Open a long-lived exec channel on the cached session for [connection], with everything the far side sends pushed
	 * into [onStdout] and [onStderr] as JSch's own reader thread receives it.
	 *
	 * [run] is the wrong shape for a process that outlives a command: it waits for an exit status, which a stdio MCP
	 * server never sends. So the channel is handed back the moment it is open and lives until either side closes it —
	 * and, unlike [run], **the session lock is not held across that life**. A command is finished when it returns; an
	 * MCP bridge is not, and holding the lock for as long as the server runs would block every other command on the
	 * workspace for the whole session.
	 *
	 * Pushed rather than pulled, for the reason [exec] documents: a server that answers in the time it takes to open
	 * the channel would otherwise have its first bytes discarded by a channel that is already closed.
	 *
	 * @return the connected channel, or the reason one could not be opened. The caller owns it from here — writing
	 *   goes through [ChannelExec.getOutputStream], which builds a new stream on every call and must be fetched once
	 *   and held.
	 */
	fun openStdioChannel(
		context: Context,
		connection: SshConnection,
		commandLine: String,
		onStdout: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
		onStderr: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
		timeoutMs: Long = CONNECT_TIMEOUT_MS.toLong(),
	): Pair<ChannelExec?, String?> {
		if (!hasKey(context, connection) && ensureKey(context, connection) == null) {
			return null to "this device could not create a key for ${describe(connection)}"
		}
		val slot = slots.getOrPut(connection.id) { Slot() }
		synchronized(slot.lock) {
			if (slot.session?.isConnected != true) {
				val (opened, reason) = openOrReason(context, connection, slot, quick = false)
				if (opened == null) {
					return null to (reason ?: "could not reach ${describe(connection)}")
				}
			}
			val session = slot.session ?: return null to "could not reach ${describe(connection)}"
			return try {
				val channel = session.openChannel("exec") as ChannelExec
				channel.setCommand(commandLine)
				channel.setOutputStream(pushSink(onStdout))
				channel.setErrStream(pushSink(onStderr))
				channel.connect(minOf(CONNECT_TIMEOUT_MS.toLong(), timeoutMs.coerceAtLeast(1_000L)).toInt())
				channel to null
			} catch (error: Exception) {
				Log.w(TAG, "an exec channel to ${describe(connection)} failed: ${messageOf(error)}")
				null to messageOf(error)
			}
		}
	}

	/**
	 * Open an interactive terminal with a real pty on a session of its own — the transport the shell page's
	 * terminal mode runs on, and deliberately *not* on the cached session [run] shares with the agent.
	 *
	 * The cache is the agent's to churn: [run] replaces a session when a command finds it dead, engine teardown
	 * closes it, re-authorizing a key closes it — and a terminal riding the cache died with every one of those
	 * moves, which read from the far side of the screen as the shell fighting the agent. A session of its own
	 * is the terminal's to keep: only its own hangup ends it. The price is one more TCP connection and key
	 * exchange, which a shell that outlives commands is glad to pay.
	 *
	 * The channel is handed back the moment it is open and lives until either side closes it; the session lock
	 * is not held across that life, for the reason [openStdioChannel] documents. [cols] and [rows] are the
	 * starting window size — grow or shrink it later with `ChannelShell.setPtySize`, which sends the
	 * window-change request the far side's SIGWINCH handlers (`top`, `vim`, bash's own redraw) are waiting for.
	 *
	 * @return the connected terminal — its [TerminalHandle.disconnect] hangs the channel *and* the session up
	 *   together — or the reason one could not be opened.
	 */
	fun openStandaloneTerminal(
		context: Context,
		connection: SshConnection,
		cols: Int,
		rows: Int,
		onStdout: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
		timeoutMs: Long = CONNECT_TIMEOUT_MS.toLong(),
	): Pair<TerminalHandle?, String?> {
		if (!hasKey(context, connection) && ensureKey(context, connection) == null) {
			return null to "this device could not create a key for ${describe(connection)}"
		}
		return try {
			val session = newSession(context, connection, null, CONNECT_TIMEOUT_MS)
			standaloneTerminals.getOrPut(connection.id) { mutableSetOf() }.add(session)
			val channel = try {
				val shell = session.openChannel("shell") as ChannelShell
				shell.setPty(true)
				// TERM is what makes the far side's ncurses believe it is talking to something it knows: xterm with
				// the 256-colour palette is the dialect every modern program degrades from.
				shell.setPtyType("xterm-256color", cols.coerceIn(2, 500), rows.coerceIn(2, 500), 0, 0)
				shell.setOutputStream(pushSink(onStdout))
				shell.connect(minOf(CONNECT_TIMEOUT_MS.toLong(), timeoutMs.coerceAtLeast(1_000L)).toInt())
				shell
			} catch (error: Exception) {
				// A session with no channel on it is a leak with a socket in it: hang up the registration and
				// the session, then let the caller's catch turn the failure into a reason.
				standaloneTerminals[connection.id]?.remove(session)
				runCatching { session.disconnect() }
				throw error
			}
			// The channel's own closed flag flips only on a proper close exchange, which a transport that dies
			// mid-path never sends; the session's flag flips when JSch's read loop notices the socket is gone.
			// Either one ending the terminal is enough — and a death neither of them sees is caught by the
			// failed write (TerminalSession.write), which ends the session and reconnects the shell.
			TerminalHandle(
				isClosedProbe = { channel.isClosed || !session.isConnected },
				resizeProbe = { cols, rows -> channel.setPtySize(cols, rows, 0, 0) },
				streamProvider = { channel.outputStream },
				release = {
					standaloneTerminals[connection.id]?.remove(session)
					runCatching { channel.disconnect() }
					runCatching { session.disconnect() }
				},
			) to null
		} catch (error: Exception) {
			Log.w(TAG, "a standalone terminal to ${describe(connection)} failed: ${messageOf(error)}")
			null to messageOf(error)
		}
	}

	/**
	 * Adapt a push callback to the [java.io.OutputStream] JSch writes into from its reader thread.
	 *
	 * The slice is handed over as it arrives rather than copied: the callback consumes it synchronously inside this
	 * call, so a buffer JSch reuses afterwards cannot matter.
	 */
	private fun pushSink(onBytes: (bytes: ByteArray, offset: Int, length: Int) -> Unit): java.io.OutputStream =
		object : java.io.OutputStream() {
			override fun write(value: Int) = onBytes(byteArrayOf(value.toByte()), 0, 1)

			override fun write(buffer: ByteArray, offset: Int, length: Int) {
				if (length > 0) {
					onBytes(buffer, offset, length)
				}
			}
		}

	/* ---------------------------------------------------------------------- sftp */

	/**
	 * One whole file pulled back from a remote workspace. [dataBase64] crosses the Javet bridge as text — the same shape
	 * the loopback transfer server uses, because that boundary marshals primitives and nothing else.
	 */
	data class SftpRead(val sizeBytes: Long, val dataBase64: String)

	/** Why an sftp operation stopped, in the codes `exec/sftp.ts` turns into a sentence the user can act on. */
	class SftpFailure(val code: String, val message: String)

	/** Thrown inside [withSftp]'s action to stop with one of those codes instead of an exception class JS cannot read. */
	private class TransferAbort(val failure: SftpFailure) : Exception(failure.message)

	/**
	 * The budget for one transfer.
	 *
	 * Two minutes covers a megabyte over a phone's own connection with room to spare; what it cannot do is wait out a host
	 * that has gone to sleep, which is what the caller's own timeout is for. It matches `SFTP_MAX_TIME_MS` on the JS side.
	 */
	const val SFTP_TIMEOUT_MS = 120_000L

	/** Refuses to pull more than this regardless of what was asked for: the bytes land in memory, and so does their base64. */
	const val MAX_SFTP_TRANSFER_BYTES = 32L * 1024 * 1024

	/**
	 * `SSH_FX_FILE_ALREADY_EXISTS` (draft-ietf-secsh-filexfer-02, code 11).
	 *
	 * JSch publishes the status codes only as far as `OP_UNSUPPORTED`, so this one — the answer to a `mkdir` that raced
	 * another creator — has no constant to name it. Which matters because that race is success, not a failure worth
	 * telling the user about.
	 */
	private const val SFTP_FILE_ALREADY_EXISTS = 11

	/**
	 * Read one remote file whole.
	 *
	 * The size is checked on the server before anything is downloaded, because the caller's limit exists to protect its
	 * own heap and a 2 GB log would otherwise arrive before anyone could object.
	 */
	fun sftpRead(
		context: Context,
		connection: SshConnection,
		path: String,
		maxBytes: Long,
		timeoutMs: Long = SFTP_TIMEOUT_MS,
	): Pair<SftpRead?, SftpFailure?> =
		withSftp(context, connection, timeoutMs) { channel ->
			val attrs = channel.stat(path)
			if (attrs.isDir) {
				throw TransferAbort(SftpFailure("not_a_file", "$path is a directory"))
			}
			val limit = minOf(maxBytes.coerceAtLeast(1L), MAX_SFTP_TRANSFER_BYTES)
			if (attrs.size > limit) {
				throw TransferAbort(SftpFailure("too_large", "$path is ${attrs.size} bytes, over the $limit byte limit"))
			}
			val sink = ByteArrayOutputStream(attrs.size.toInt().coerceAtLeast(8192))
			channel.get(path, sink)
			SftpRead(sizeBytes = sink.size().toLong(), dataBase64 = Base64.getEncoder().encodeToString(sink.toByteArray()))
		}

	/**
	 * Stream one remote file straight into a file on the phone.
	 *
	 * This is the unlimited direction. [sftpRead] checks the size against a ceiling because the bytes and their
	 * base64 both land in memory; here JSch writes the sftp channel into [destFile] as it arrives, so the only
	 * ceilings left are the disk and the connection's patience.
	 */
	fun sftpFetchToFile(
		context: Context,
		connection: SshConnection,
		path: String,
		destFile: File,
		timeoutMs: Long = SFTP_TIMEOUT_MS,
		onProgress: ((sent: Long, total: Long) -> Unit)? = null,
	): Pair<Long?, SftpFailure?> =
		withSftp(context, connection, timeoutMs) { channel ->
			val attrs = channel.stat(path)
			if (attrs.isDir) {
				throw TransferAbort(SftpFailure("not_a_file", "$path is a directory"))
			}
			// JSch's get writes into whatever sink it is handed and reports nothing of its own, so the count is
			// taken on the way out; the caller throttles whatever rate this produces.
			val sink = countingSink(FileOutputStream(destFile), attrs.size, onProgress)
			try {
				channel.get(path, sink)
			} finally {
				sink.close()
			}
			destFile.length()
		}

	/** A sink that reports `(bytes so far, total)` after every block JSch hands it; plain when [onProgress] is null. */
	private fun countingSink(
		sink: FileOutputStream,
		total: Long,
		onProgress: ((sent: Long, total: Long) -> Unit)?,
	): java.io.OutputStream {
		if (onProgress == null) {
			return sink
		}
		return object : java.io.FilterOutputStream(sink) {
			private var sent = 0L
			override fun write(b: ByteArray, off: Int, len: Int) {
				out.write(b, off, len)
				sent += len
				onProgress(sent, total)
			}
			override fun write(b: Int) {
				out.write(b)
				sent += 1
				onProgress(sent, total)
			}
		}
	}

	/**
	 * Write bytes to a staging path on the remote workspace and report how many landed.
	 *
	 * Deliberately not the destination: the caller finishes the job with one command there that re-checks the file it read
	 * under, restores its mode and renames this into place (`sftpPromoteScript` in `exec/sftp.ts`). That is what makes a
	 * transfer cut by a dropped connection leave a temp nobody reads instead of half a file somebody does.
	 *
	 * [onProgress], when given, is called with `(bytes pushed to the wire, total)` as JSch pulls the payload — the
	 * connection's own read side, so what it counts is what actually left, not what the caller handed over.
	 */
	fun sftpWriteTemp(
		context: Context,
		connection: SshConnection,
		path: String,
		dataBase64: String,
		timeoutMs: Long = SFTP_TIMEOUT_MS,
		onProgress: ((sent: Long, total: Long) -> Unit)? = null,
	): Pair<Long?, SftpFailure?> =
		withSftp(context, connection, timeoutMs) { channel ->
			val bytes = try {
				Base64.getDecoder().decode(dataBase64)
			} catch (error: IllegalArgumentException) {
				throw TransferAbort(SftpFailure("failed", "the staged payload was not valid base64"))
			}
			ensureParentDirs(channel, connection.id, path)
			try {
				putStaged(channel, bytes, path, onProgress)
			} catch (error: Exception) {
				// A folder this session confirmed can stop existing underneath it — a container restarted, a cleanup job ran.
				// OpenSSH answers that with NO_SUCH_FILE and others with a bare FAILURE; either way the cache is now known to
				// be wrong, so drop it and stage again. Unlike a command that may have half-run, putting the same bytes at the
				// same staging path is idempotent — which is what makes retrying here safe rather than merely tempting.
				if (!folderVanished(error)) {
					throw error
				}
				// Worth a line: without it a folder that vanished mid-session looks like a write that randomly worked on
				// the second try, and this is the only place that knows which of the two happened.
				Log.w(TAG, "${describe(connection)} lost ${path.substringBeforeLast('/', "")} mid-write; re-creating and staging again")
				forgetKnownDir(connection.id, path)
				ensureParentDirs(channel, connection.id, path)
				putStaged(channel, bytes, path, onProgress)
			}
			bytes.size.toLong()
		}

	/**
	 * Run [action] on an sftp channel over the cached session for this connection.
	 *
	 * Same session and same lock as [run]: a phone that slept through a keepalive looks dead on the first call afterwards,
	 * so a connection-shaped failure reopens once before giving up — but only a connection-shaped one, because an action
	 * that already reached the server may have written something and must not be repeated.
	 */
	private fun <T> withSftp(
		context: Context,
		connection: SshConnection,
		timeoutMs: Long,
		action: (ChannelSftp) -> T,
	): Pair<T?, SftpFailure?> {
		if (!hasKey(context, connection) && ensureKey(context, connection) == null) {
			return null to SftpFailure("failed", "this device could not create a key for ${describe(connection)}")
		}
		val slot = slots.getOrPut(connection.id) { Slot() }
		synchronized(slot.lock) {
			var attempt = 0
			while (true) {
				attempt++
				if (slot.session?.isConnected != true) {
					val (opened, reason) = openOrReason(context, connection, slot, quick = false)
					if (opened == null) {
						return null to SftpFailure("channel_unavailable", reason ?: "could not reach ${describe(connection)}")
					}
				}
				val session = slot.session ?: return null to SftpFailure("channel_unavailable", "could not reach ${describe(connection)}")
				var channel: ChannelSftp? = null
				try {
					// A bounded socket read, so a host that stops mid-transfer fails with a timeout instead of holding the
					// session lock — and therefore every command queued behind it — forever.
					session.setTimeout(timeoutMs.coerceAtLeast(1_000L).toInt())
					channel = session.openChannel("sftp") as ChannelSftp
					channel.connect(minOf(CONNECT_TIMEOUT_MS.toLong(), timeoutMs.coerceAtLeast(1_000L)).toInt())
					return action(channel) to null
				} catch (error: TransferAbort) {
					return null to error.failure
				} catch (error: Exception) {
					val text = messageOf(error)
					val reopenable = error is java.io.IOException || text.contains("connection", true)
					if (reopenable && attempt == 1) {
						Log.w(TAG, "sftp session to ${describe(connection)} died mid-transfer; reconnecting once")
						session.disconnect()
						slot.session = null
						continue
					}
					return null to SftpFailure(codeForSftpError(error, text), text)
				} finally {
					try {
						session.setTimeout(0)
					} catch (error: Exception) {
						Log.d(TAG, "session timeout reset: ${error.message}")
					}
					try {
						channel?.disconnect()
					} catch (error: Exception) {
						Log.d(TAG, "sftp channel cleanup: ${error.message}")
					}
				}
			}
		}
	}

	/**
	 * The server's reason, in the vocabulary `exec/sftp.ts` knows.
	 *
	 * "subsystem request failed" is the one worth naming: it means sshd has no sftp subsystem configured, which is a fix in
	 * `sshd_config` — not a key to re-authorize, and not something to retry.
	 */
	private fun codeForSftpError(error: Exception, text: String): String =
		when {
			error is SftpException && error.id == ChannelSftp.SSH_FX_NO_SUCH_FILE -> "not_found"
			error is SftpException && error.id == ChannelSftp.SSH_FX_PERMISSION_DENIED -> "permission_denied"
			text.contains("subsystem", ignoreCase = true) -> "channel_unavailable"
			error is java.net.SocketTimeoutException || text.contains("timeout", ignoreCase = true) -> "timeout"
			error is java.io.IOException -> "channel_unavailable"
			else -> "failed"
		}

	/** Directories this session has already confirmed, so a second write into the same folder does not stat it again. */
	private val knownDirs = ConcurrentHashMap<String, MutableSet<String>>()

	/**
	 * Make the directory a staged upload belongs in, because SFTP has no `mkdir -p`.
	 *
	 * The workspace root itself is assumed to exist — a session whose root does not is reported by the picker long before a
	 * write gets here — but a subfolder of it (`.cline/uploads`, a new source directory) legitimately does not, and a
	 * `put` into one fails with a bare `SSH_FX_FAILURE` that tells nobody anything.
	 */
	private fun ensureParentDirs(channel: ChannelSftp, connectionId: String, path: String) {
		val parent = path.substringBeforeLast('/', "")
		if (parent.isEmpty() || knownDirs[connectionId]?.contains(parent) == true) {
			return
		}
		val segments = parent.split('/').filter { it.isNotEmpty() }
		var current = if (path.startsWith("/")) "" else "."
		for (segment in segments) {
			current = if (current.isEmpty()) "/$segment" else "$current/$segment"
			try {
				channel.stat(current)
			} catch (error: SftpException) {
				if (error.id != ChannelSftp.SSH_FX_NO_SUCH_FILE) {
					throw error
				}
				try {
					channel.mkdir(current)
				} catch (exists: SftpException) {
					// Somebody created it between the stat and the mkdir; that is success, not a failure.
					if (exists.id != SFTP_FILE_ALREADY_EXISTS) {
						throw exists
					}
				}
			}
		}
		knownDirs.getOrPut(connectionId) { ConcurrentHashMap.newKeySet() }.add(parent)
	}

	/**
	 * Un-confirm a directory for this connection, because the server just refused to write into it.
	 *
	 * The cache only exists to skip a `stat` per segment on the second upload into the same folder; being wrong about a
	 * folder is survivable exactly as long as nothing keeps trusting it. [ensureParentDirs] re-creates what is missing on
	 * the next write once this has run.
	 */
	private fun forgetKnownDir(connectionId: String, filePath: String) {
		knownDirs[connectionId]?.remove(filePath.substringBeforeLast('/', ""))
	}

	/**
	 * Stage bytes at [path], never leaving a partial temp behind.
	 *
	 * A cut transfer is fine — nothing renames half a file — but the temp itself has to go, because the sweep that clears
	 * stale ones is a shell command on the target and this is the only side that knows the write was interrupted.
	 *
	 * [onProgress] rides the stream JSch pulls from (see [CountingSource]): what it counts is the payload as the
	 * connection took it, chunk by chunk, while [channel.put] is still running.
	 */
	private fun putStaged(
		channel: ChannelSftp,
		bytes: ByteArray,
		path: String,
		onProgress: ((sent: Long, total: Long) -> Unit)? = null,
	) {
		val source: java.io.InputStream =
			if (onProgress == null) {
				ByteArrayInputStream(bytes)
			} else {
				CountingSource(ByteArrayInputStream(bytes), bytes.size.toLong(), onProgress)
			}
		try {
			channel.put(source, path, ChannelSftp.OVERWRITE)
		} catch (error: Exception) {
			runCatching { channel.rm(path) }
			throw error
		}
	}

	/**
	 * Stream a file that already sits on the phone into a staging path on the remote workspace.
	 *
	 * The move leg of a chunked upload on an SSH target: the page's slices accumulated on the phone's disk through the
	 * attachment-stream store, and this carries that file out to the remote without ever expanding it into memory — JSch
	 * pumps a [FileInputStream] through its own buffered reads. Same two-step contract as [sftpWriteTemp]: a staging
	 * path here, then one command on the target (`sftpPromoteScript`) that re-checks what the caller saw and renames.
	 *
	 * [onProgress], when given, is called with `(bytes pushed to the wire, total)` as JSch pulls the file — the same
	 * accounting [sftpWriteTemp] does for a base64 payload, so the composer's rail reads alike either way.
	 */
	fun sftpPutFromFile(
		context: Context,
		connection: SshConnection,
		localPath: String,
		path: String,
		timeoutMs: Long = SFTP_TIMEOUT_MS,
		onProgress: ((sent: Long, total: Long) -> Unit)? = null,
	): Pair<Long?, SftpFailure?> =
		withSftp(context, connection, timeoutMs) { channel ->
			val file = File(localPath)
			if (!file.isFile) {
				throw TransferAbort(SftpFailure("not_found", "$localPath is not a readable file on this device"))
			}
			ensureParentDirs(channel, connection.id, path)
			try {
				putLocalStaged(channel, file, path, onProgress)
			} catch (error: Exception) {
				// The same reasoning as [sftpWriteTemp]: a folder that vanished under the session is a cache that is now
				// known to be wrong, and re-staging the same file at the same path is idempotent, so retrying here is
				// safe rather than merely tempting.
				if (!folderVanished(error)) {
					throw error
				}
				Log.w(TAG, "${describe(connection)} lost ${path.substringBeforeLast('/', "")} mid-write; re-creating and staging again")
				forgetKnownDir(connection.id, path)
				ensureParentDirs(channel, connection.id, path)
				putLocalStaged(channel, file, path, onProgress)
			}
			file.length()
		}

	/** One `put` straight from a phone-side file, with the same remove-the-stage-on-failure as [putStaged]. */
	private fun putLocalStaged(
		channel: ChannelSftp,
		file: File,
		path: String,
		onProgress: ((sent: Long, total: Long) -> Unit)?,
	) {
		val source: java.io.InputStream =
			if (onProgress == null) {
				java.io.FileInputStream(file)
			} else {
				CountingSource(java.io.FileInputStream(file), file.length(), onProgress)
			}
		try {
			channel.put(source, path, ChannelSftp.OVERWRITE)
		} catch (error: Exception) {
			runCatching { channel.rm(path) }
			throw error
		}
	}

	/**
	 * A byte source that reports every read as `(bytes pulled so far, total)`.
	 *
	 * JSch pumps the payload out of whatever [java.io.InputStream] `put` is given, from its own reader thread — so
	 * the reads this counts are the ones the wire actually consumed, mid-transfer, without the SFTP layer having to
	 * know anything about progress. [total] is declared by the caller because the delegate may be a stream that cannot
	 * answer one: a decoded base64 payload knows its size, and a [java.io.FileInputStream] is measured before the put.
	 */
	private class CountingSource(
		private val delegate: java.io.InputStream,
		private val total: Long,
		private val onProgress: (Long, Long) -> Unit,
	) : java.io.InputStream() {
		private var sent = 0L

		override fun read(): Int {
			val value = delegate.read()
			if (value >= 0) {
				sent++
				onProgress(sent, total)
			}
			return value
		}

		override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
			val count = delegate.read(buffer, offset, length)
			if (count > 0) {
				sent += count
				onProgress(sent, total)
			}
			return count
		}

		override fun available(): Int = delegate.available()

		override fun close() = delegate.close()
	}

	/**
	 * Did the server refuse the write because a folder this session vouched for is gone?
	 *
	 * OpenSSH answers a missing parent with `SSH_FX_NO_SUCH_FILE`; other servers answer the bare `SSH_FX_FAILURE` that says
	 * nothing, so both are treated as "re-check the folder" rather than leaving the cache wrong until the socket drops.
	 */
	private fun folderVanished(error: Exception): Boolean =
		error is SftpException &&
			(error.id == ChannelSftp.SSH_FX_NO_SUCH_FILE || error.id == ChannelSftp.SSH_FX_FAILURE)

	/** A command that never reached the far side, in ssh's vocabulary so the host can classify it. */
	private fun failure(message: String): SshCommandResult =
		SshCommandResult(stdout = "", stderr = message.ifBlank { "unknown ssh error" }, exitCode = UNREACHABLE_EXIT)

	/**
	 * JSch's exception text, with two deliberate rewrites.
	 *
	 * "Auth fail" is JSch's wording for a refused key; OpenSSH's `Permission denied (publickey)` is both what a user
	 * recognises and what the host's definitive-failure list looks for, so an un-authorized key never gets retried as if
	 * it were a network problem. An empty message degrades to the exception's class name rather than to nothing.
	 */
	private fun messageOf(error: Throwable): String {
		val text = error.message?.trim().orEmpty()
		return when {
			text.isBlank() -> error.javaClass.simpleName
			text.contains("Auth fail", ignoreCase = true) -> "Permission denied (publickey): $text"
			else -> text
		}
	}

	private fun shellQuote(value: String): String = "'" + value.replace("'", "'\\''") + "'"

	/**
	 * Where JSch puts a channel's output while the command runs: memory, capped at [MAX_OUTPUT_CHARS], with anything past
	 * the cap counted rather than silently dropped so the caller can say the output was cut instead of hand over half a
	 * listing as the truth.
	 *
	 * It is an [java.io.OutputStream] because JSch writes into it from its own reader thread. That push is the point: a
	 * command that prints and closes its channel in the same breath has nothing left to pull from afterwards, which is
	 * how `pwd` came back empty (see [exec]).
	 */
	private class BoundedSink : java.io.OutputStream() {
		private val bytes = ByteArrayOutputStream()

		@Volatile
		var truncated: Boolean = false
			private set

		override fun write(value: Int) {
			synchronized(bytes) {
				if (bytes.size() < MAX_OUTPUT_CHARS) bytes.write(value) else truncated = true
			}
		}

		override fun write(buffer: ByteArray, offset: Int, length: Int) {
			if (length <= 0) {
				return
			}
			synchronized(bytes) {
				val room = MAX_OUTPUT_CHARS - bytes.size()
				when {
					room <= 0 -> truncated = true
					length > room -> {
						bytes.write(buffer, offset, room)
						truncated = true
					}
					else -> bytes.write(buffer, offset, length)
				}
			}
		}

		fun text(): String = synchronized(bytes) { String(bytes.toByteArray(), Charsets.UTF_8) }
	}

	/**
	 * Why a connection failed before the far side ever looked at the key, or null when it got that far.
	 *
	 * "The server did not accept your key" and "the server dropped the connection during key exchange" need opposite
	 * fixes — authorize this device's key versus find out what is limiting new connections — so a screen must not report
	 * the second as the first. The markers mirror `TRANSIENT_SSH_FAILURES` in
	 * `android/host/src/exec/target-transport.ts`, which retries the same class of failure for tool calls.
	 */
	fun unreachableReason(output: String): String? =
		output.lines().firstOrNull { candidate ->
			CONNECTION_FAILURES.any { marker -> candidate.contains(marker, ignoreCase = true) }
		}?.trim()?.ifBlank { null }

	private val CONNECTION_FAILURES = listOf(
		"kex_exchange_identification",
		"error reading ssh protocol banner",
		"connection reset by peer",
		"connection closed by remote host",
		"connection refused",
		"connection timed out",
		"operation timed out",
		"is not responding",
		"no route to host",
		"network is unreachable",
		"could not resolve hostname",
		"name or service not known",
		"unknownhostexception",
		"socket is not connected",
		// JSch's own words for a TCP connect that never completed: "timeout: socket is not established". Without this,
		// a machine that was merely slow to wake (WSL cold start, Wi-Fi asleep) got reported as a bad key, which sends
		// the user off to fix the one thing that was not wrong.
		"socket is not established",
		"connect timed out",
		"connectexception",
		"connection is closed",
	)




}
