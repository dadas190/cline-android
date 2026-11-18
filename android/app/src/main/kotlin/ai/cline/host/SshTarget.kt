package ai.cline.host

/**
 * How every screen in this app opens an ssh connection to a saved [SshConnection].
 *
 * One place on purpose. The workspace picker probes the remote home directory and creates the project folder, the
 * connections screen probes for an authorized key and installs one — all through the same transport the host later uses.
 * When each screen built its own option string, the picker's left out `-i <device key>` and every SSH workspace looked
 * broken ("Permission denied (publickey,password,keyboard-interactive)") while the screen that *had* the flag connected
 * fine minutes earlier.
 *
 * The posture matches `sshTransport` in `android/host/src/exec/target-transport.ts`: never prompt, fail fast. A password
 * or host-key question inside Termux's `RUN_COMMAND` has no terminal to be answered on, so it would hang until the
 * watchdog killed it.
 */
object SshTarget {
	/** Termux's home, where its ssh keeps keys and known_hosts. Same prefix as [ClineHostEngine.DEFAULT_WORKSPACE_ROOT]. */
	const val TERMUX_HOME = "/data/data/com.termux/files/home"

	/** The device key for this connection, inside Termux — not in this app (see [SshConnection]). */
	fun keyPath(connection: SshConnection): String = "$TERMUX_HOME/.ssh/${connection.keyFileName}"

	fun target(connection: SshConnection): String = "${connection.user}@${connection.host}"

	/**
	 * The ssh command prefix, ending in a space so the caller appends `'user@host' 'remote command'`.
	 *
	 * [allowPasswordPrompts] is only for authorizing a new key: `BatchMode=yes` refuses password authentication outright,
	 * and that is what we want everywhere else. When a password is used it goes through `SSH_ASKPASS`, never a tty.
	 *
	 * [connectTimeoutSeconds] is shortened by the picker's health check: that one runs against every saved connection in
	 * turn, and a box that is switched off must not hold the list at its door for a quarter of a minute.
	 */
	fun command(
		connection: SshConnection,
		allowPasswordPrompts: Boolean = false,
		connectTimeoutSeconds: Int = CONNECT_TIMEOUT_SECONDS,
	): String {
		val auth =
			if (allowPasswordPrompts) {
				// Skip the key we know the server rejects and go straight to what the caller supplied.
				"-o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive "
			} else {
				"-o BatchMode=yes -i " + TermuxRunCommandClient.shq(keyPath(connection)) + " "
			}
		return "ssh $auth" +
			"-o StrictHostKeyChecking=accept-new -o ConnectTimeout=$connectTimeoutSeconds -p ${connection.port} "
	}

	/**
	 * Generate the device key if it does not exist, then ask the server to authenticate with it.
	 *
	 * `BatchMode=yes` is what makes this a question rather than a prompt: with it, ssh fails immediately instead of
	 * waiting for a password on a terminal nobody is looking at. The exit status is deliberately discarded — the marker in
	 * stdout is the answer, and a rejected key is an expected branch here, not an error to report.
	 *
	 * What ssh said goes to stderr on the failure branch. Swallowing it (`2>/dev/null`) made every no look like the same
	 * no: a server that reset the connection mid-handshake, a host name that does not resolve, and a server that really
	 * refused the key all answered "key not accepted", and only one of those three is fixed by authorizing a key. The
	 * marker stays on stdout so callers keep grepping for it.
	 *
	 * It lives here rather than in [SshConnectionsActivity] because two screens need the same question: the manager asks it
	 * when saving or testing, and the workspace picker asks it of every saved connection to decide whether a row can be
	 * selected at all. Duplicating it meant the picker's copy lacked `-i <device key>` and greyed out working connections.
	 */
	fun probeScript(connection: SshConnection, connectTimeoutSeconds: Int = CONNECT_TIMEOUT_SECONDS): String {
		val key = keyPath(connection)
		val sshDir = "$TERMUX_HOME/.ssh"
		return buildString {
			append("mkdir -p ").append(shq(sshDir)).append(" && chmod 700 ").append(shq(sshDir)).append(" || exit 1\n")
			append("if [ ! -f ").append(shq(key)).append(" ]; then ssh-keygen -t ed25519 -f ").append(shq(key))
				.append(" -N '' -C 'cline-android' >/dev/null || exit 1; fi\n")
			// `2>&1` into a variable rather than into the void: the answer is the marker, the reason is for the user.
			append("answer=$(").append(command(connection, connectTimeoutSeconds = connectTimeoutSeconds))
				.append(shq(target(connection))).append(" 'echo ").append(KEY_ACCEPTED).append("' 2>&1)\n")
			append("case \"\$answer\" in\n")
			append("  *").append(KEY_ACCEPTED).append("*) echo ").append(KEY_ACCEPTED).append(" ;;\n")
			append("  *) echo ").append(KEY_REJECTED)
				.append("; printf '%s\\n' \"\$answer\" | head -5 >&2 ;;\n")
			append("esac\n")
		}
	}

	/**
	 * Why a probe failed before the server ever looked at the key, or null when it got that far.
	 *
	 * "The server did not accept your key" and "the server dropped the connection during key exchange" need opposite
	 * fixes — authorize a key versus find out what is limiting new connections — so a screen must not report the second as
	 * the first. The markers mirror `TRANSIENT_SSH_FAILURES` in `android/host/src/exec/target-transport.ts`, which retries
	 * the same class of failure for tool calls.
	 */
	fun unreachableReason(output: String): String? {
		val line =
			output.lines().firstOrNull { candidate ->
				CONNECTION_FAILURES.any { marker -> candidate.contains(marker, ignoreCase = true) }
			}
		return line?.trim()?.ifBlank { null }
	}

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
	)

	/** Echoed by the remote shell when authentication worked; grepping on it makes a rejected key a normal answer. */
	const val KEY_ACCEPTED = "CLINE_KEY_OK"

	/** The other branch of [probeScript]'s output — kept as a constant so a caller cannot mistake silence for success. */
	const val KEY_REJECTED = "CLINE_KEY_NO"

	/** Long enough for a slow but living host, short enough that nobody watches a spinner on a dead one. */
	const val CONNECT_TIMEOUT_SECONDS = 15

	/** Health checks run against every saved connection in turn, so they fail fast instead of queuing behind each other. */
	const val HEALTH_CONNECT_TIMEOUT_SECONDS = 8

	private fun shq(value: String): String = TermuxRunCommandClient.shq(value)
}
