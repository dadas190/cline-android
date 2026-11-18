package ai.cline.host

import android.graphics.Color
import android.os.Bundle
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import java.util.UUID

/**
 * Save, test and forget the SSH connections offered in [WorkspaceSelectorActivity].
 *
 * **The password is spent, not stored.** A password kept in this app would sit in its private storage and be handed to a
 * shell on every single command. Instead, saving a connection does what a person would do once by hand: generate a key
 * pair on the phone (`ssh-keygen` inside Termux), use the password one time to append the public half to the server's
 * `~/.ssh/authorized_keys`, and delete the temporary askpass helper. From then on the connection authenticates with that
 * key, so nothing secret remains in this app and "Remove" leaves no credential behind.
 *
 * The one-time exposure worth knowing about: the password travels inside the command string handed to Termux's
 * `RUN_COMMAND` service, where Termux's own process (same UID as the shell that consumes it) can see it. It is never
 * written to this app's storage, never logged, and the file holding it for `SSH_ASKPASS` is mode 600 and deleted by the
 * same script — including when the ssh step fails.
 *
 * Host keys are trusted on first use (`StrictHostKeyChecking=accept-new`) rather than prompting, because there is no
 * terminal here to prompt in. A later key change then fails closed: ssh refuses the connection and this screen shows its
 * complaint instead of silently continuing.
 */
class SshConnectionsActivity : AppCompatActivity() {

	private val store by lazy { SshConnectionStore(this) }

	/** Assigned in `onCreate`: an Activity's base context does not exist until Android attaches it, so building the
	 * runner (which reads `applicationContext`) as a property initializer crashes before the first frame. */
	private lateinit var runner: TermuxUiRunner

	private var working = false

	private lateinit var statusView: TextView
	private lateinit var savedList: LinearLayout
	private lateinit var nameInput: EditText
	private lateinit var hostInput: EditText
	private lateinit var portInput: EditText
	private lateinit var userInput: EditText
	private lateinit var passwordInput: EditText
	private val actionViews = mutableListOf<View>()

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		runner = TermuxUiRunner(this)
		setContentView(buildView())
		TermuxUiRunner.ensurePermission(this)
	}

	override fun onResume() {
		super.onResume()
		renderSaved()
	}

	override fun onDestroy() {
		if (::runner.isInitialized) {
			runner.dispose()
		}
		super.onDestroy()
	}

	private fun buildView(): View {
		val context = this
		val column = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }

		column.addView(ScreenUi.backButton(context) { finish() })
		column.addView(ScreenUi.heading(context, "SSH connections"))
		column.addView(
			ScreenUi.lede(
				context,
				"Cline runs commands on another machine through Termux's ssh client. Connections you save here appear " +
					"in the workspace list.",
			),
		)

		column.addView(ScreenUi.sectionLabel(context, "Saved"))
		savedList = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(savedList)

		column.addView(ScreenUi.sectionLabel(context, "Add a connection"))
		column.addView(
			ScreenUi.body(
				context,
				"Cline makes a signing key on this phone. If the server does not accept it yet, enter its password " +
					"once and Cline will authorize the key there — the password is not stored anywhere.",
			).apply { setPadding(0, 0, 0, ScreenUi.dp(context, 10)) },
		)

		nameInput = ScreenUi.field(context, "Name, e.g. home server")
		hostInput = ScreenUi.field(context, "Host: 192.168.1.20, example.com, or a name from Termux's ~/.ssh/config")
		portInput = ScreenUi.field(
			context,
			"Port (blank means 22)",
			InputType.TYPE_CLASS_NUMBER,
		)
		userInput = ScreenUi.field(context, "SSH user")
		passwordInput = ScreenUi.field(
			context,
			"Password — only if the key is not authorized yet",
			InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD,
		)
		listOf(nameInput, hostInput, portInput, userInput, passwordInput).forEach { column.addView(it) }

		val saveButton = Button(context).apply {
			text = "Save connection"
			setOnClickListener { save() }
		}
		actionViews.add(saveButton)
		column.addView(saveButton)

		statusView = ScreenUi.body(context, "").apply { setPadding(0, ScreenUi.dp(context, 16), 0, 0) }
		column.addView(statusView)

		return ScrollView(context).apply {
			addView(column)
			setBackgroundColor(ScreenUi.SURFACE)
			setPadding(ScreenUi.dp(context, 24), ScreenUi.dp(context, 24), ScreenUi.dp(context, 24), ScreenUi.dp(context, 32))
		}
	}

	private fun renderSaved() {
		val context = this
		savedList.removeAllViews()
		val connections = store.all()
		if (connections.isEmpty()) {
			savedList.addView(ScreenUi.body(context, "No saved connections yet."))
			return
		}
		for (connection in connections) {
			val row = LinearLayout(context).apply {
				orientation = LinearLayout.HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
			}
			row.addView(
				LinearLayout(context).apply {
					orientation = LinearLayout.VERTICAL
					addView(
						ScreenUi.body(context, connection.name).apply {
							setTextColor(Color.WHITE)
							setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
						},
					)
					addView(ScreenUi.body(context, connection.destination()))
				},
				LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
			)
			row.addView(
				ScreenUi.linkButton(context, "Test") { test(connection) }.also { it.setTextColor(ScreenUi.MUTED) },
			)
			row.addView(ScreenUi.linkButton(context, "Remove") { confirmRemove(connection) }.also {
				it.setTextColor(ScreenUi.ERROR)
			})
			savedList.addView(row)
		}
	}

	private fun test(connection: SshConnection) {
		if (refuseWhileBusy() || refuseWithoutTermux()) {
			return
		}
		beginWork("Signing in to ${connection.destination()} with this phone's key…")
		probe(connection) { output ->
			endWork()
			if (output.stdout.contains(KEY_ACCEPTED)) {
				setStatus("${connection.destination()} accepted the key.", ScreenUi.OK)
			} else {
				setStatus(
					"${connection.destination()} did not accept this phone's key. " +
						"Enter its password once to authorize the key, or add it yourself from Termux: " +
						keyHint(connection),
					ScreenUi.ERROR,
				)
			}
		}
	}

	private fun save() {
		if (refuseWhileBusy() || refuseWithoutTermux()) {
			return
		}
		val connection = SshConnection(
			id = UUID.randomUUID().toString().replace("-", "").take(12),
			name = nameInput.text.toString().trim(),
			host = hostInput.text.toString().trim(),
			port = portInput.text.toString().trim().toIntOrNull() ?: SshConnection.DEFAULT_SSH_PORT,
			user = userInput.text.toString().trim(),
		)
		connection.problem()?.let { problem ->
			setStatus(problem, ScreenUi.ERROR)
			return
		}
		beginWork("Checking whether this phone's key already works on ${connection.destination()}…")
		probe(connection) { output ->
			endWork()
			val password = passwordInput.text.toString()
			when {
				output.stdout.contains(KEY_ACCEPTED) ->
					finish(connection, "Saved — ${connection.destination()} already accepts this phone's key.")
				password.isEmpty() ->
					setStatus(
						"${connection.destination()} did not accept this phone's key and no password was entered. " +
							"Enter the password once so Cline can authorize the key, or add it yourself from Termux: " +
							keyHint(connection),
						ScreenUi.ERROR,
					)
				else -> authorize(connection, password)
			}
		}
	}

	/** One ssh round trip: does the server take this phone's key? Generates the key on first use. */
	private fun probe(connection: SshConnection, onAnswer: (TermuxUiRunner.Output) -> Unit) {
		runner.run(probeScript(connection), PROBE_TIMEOUT_MS) { output -> onAnswer(output) }
	}

	private fun authorize(connection: SshConnection, password: String) {
		beginWork("Authorizing this phone's key on ${connection.destination()}…")
		runner.run(authorizeScript(connection, password), AUTHORIZE_TIMEOUT_MS) { output ->
			endWork()
			if (!output.ok) {
				setStatus(
					"Could not authorize the key on ${connection.destination()}: " +
						"${output.detail().ifBlank { "the ssh command exited with ${output.exitCode}" }}",
					ScreenUi.ERROR,
				)
				return@run
			}
			beginWork("Signing in to ${connection.destination()} with the new key…")
			probe(connection) { check ->
				endWork()
				if (check.stdout.contains(KEY_ACCEPTED)) {
					finish(connection, "Saved — Cline can reach ${connection.destination()} with its own key.")
				} else {
					setStatus(
						"The key was installed but signing in still fails: " + check.detail(),
						ScreenUi.ERROR,
					)
				}
			}
		}
	}

	private fun confirmRemove(connection: SshConnection) {
		AlertDialog.Builder(this)
			.setTitle("Forget ${connection.name}?")
			.setMessage(
				"This removes it from the workspace list. The key on this phone (~/.ssh/${connection.keyFileName}) is " +
					"left alone, and so is the entry in the server's authorized_keys — delete those from Termux or on the " +
					"server if you want the access itself revoked.",
			)
			.setPositiveButton("Forget") { _, _ ->
				store.remove(connection.id)
				renderSaved()
				setStatus("Forgot ${connection.name}.", ScreenUi.MUTED)
			}
			.setNegativeButton("Keep it", null)
			.show()
	}

	private fun finish(connection: SshConnection, message: String) {
		store.save(connection)
		renderSaved()
		passwordInput.setText("")
		nameInput.setText("")
		hostInput.setText("")
		portInput.setText("")
		userInput.setText("")
		setStatus(message, ScreenUi.OK)
	}


	/**
	 * Generate the device key if it does not exist, then ask the server to authenticate with it.
	 *
	 * `BatchMode=yes` is what makes this a question rather than a prompt: with it, ssh fails immediately instead of
	 * waiting for a password on a terminal that nobody is looking at. The exit status is deliberately discarded — the
	 * marker in stdout is the answer, and a rejected key is an expected branch here, not an error to report.
	 */
	private fun probeScript(connection: SshConnection): String {
		val key = SshTarget.keyPath(connection)
		val sshDir = "${SshTarget.TERMUX_HOME}/.ssh"
		return buildString {
			append("mkdir -p ").append(shq(sshDir)).append(" && chmod 700 ").append(shq(sshDir)).append(" || exit 1\n")
			append("if [ ! -f ").append(shq(key)).append(" ]; then ssh-keygen -t ed25519 -f ").append(shq(key))
				.append(" -N '' -C 'cline-android' >/dev/null || exit 1; fi\n")
			append("if ").append(SshTarget.command(connection))
				.append(shq(SshTarget.target(connection))).append(" 'echo ").append(KEY_ACCEPTED)
				.append("' 2>/dev/null | grep -q ").append(KEY_ACCEPTED).append("; then echo ").append(KEY_ACCEPTED)
				.append("; else echo ").append(KEY_REJECTED).append("; fi\n")
		}
	}

	/**
	 * Append this phone's public key to the server's `authorized_keys`, authenticating with the password through
	 * `SSH_ASKPASS` because there is no terminal here for ssh to ask in.
	 *
	 * `SSH_ASKPASS_REQUIRE=force` is what makes OpenSSH (8.4+) use the helper even with no tty attached. The password
	 * lives in a 0600 file next to a two-line script that prints it, both named per connection, and both are removed on
	 * every path out — the `rm` runs before this script exits whatever ssh did, and `status` is preserved so the caller
	 * still learns whether the authorization worked.
	 */
	private fun authorizeScript(connection: SshConnection, password: String): String {
		val key = SshTarget.keyPath(connection)
		val passFile = "${SshTarget.TERMUX_HOME}/.cline-pass-${connection.id}"
		val askPass = "${SshTarget.TERMUX_HOME}/.cline-askpass-${connection.id}.sh"
		return buildString {
			append("umask 077\n")
			append("printf '%s' ").append(shq(password)).append(" > ").append(shq(passFile)).append(" || exit 1\n")
			append("printf '%s' ").append(shq("#!/bin/sh\ncat " + shq(passFile) + "\n")).append(" > ")
				.append(shq(askPass)).append(" || { rm -f ").append(shq(passFile)).append("; exit 1; }\n")
			append("chmod 700 ").append(shq(askPass)).append('\n')
			append("SSH_ASKPASS=").append(shq(askPass)).append(" SSH_ASKPASS_REQUIRE=force ")
				.append(SshTarget.command(connection, allowPasswordPrompts = true))
				.append(shq(SshTarget.target(connection)))
				.append(" 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys' < ")
				.append(shq("$key.pub")).append('\n')
			append("status=\$?\n")
			append("rm -f ").append(shq(passFile)).append(' ').append(shq(askPass)).append('\n')
			append("exit \$status\n")
		}
	}

	private fun keyHint(connection: SshConnection): String =
		"append the contents of ~/.ssh/${connection.keyFileName}.pub to ~/.ssh/authorized_keys on the server."

	private fun shq(value: String): String = TermuxRunCommandClient.shq(value)

	private fun refuseWhileBusy(): Boolean {
		if (!working) {
			return false
		}
		setStatus("Still working on the previous command — wait for it to finish before starting another.", ScreenUi.MUTED)
		return true
	}

	private fun refuseWithoutTermux(): Boolean {
		if (runner.ready()) {
			return false
		}
		setStatus(TERMUX_MISSING, ScreenUi.ERROR)
		return true
	}

	private fun beginWork(message: String) {
		working = true
		actionViews.forEach { it.isEnabled = false }
		setStatus(message, ScreenUi.MUTED)
	}

	private fun endWork() {
		working = false
		actionViews.forEach { it.isEnabled = true }
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
	}

	companion object {
		/** Echoed by the remote shell when authentication worked; `grep` on it means a rejected key is a normal answer. */
		private const val KEY_ACCEPTED = "CLINE_KEY_OK"
		private const val KEY_REJECTED = "CLINE_KEY_NO"

		/** A host that is not there fails at ConnectTimeout=15; this only has to outlast that plus Termux's own overhead. */
		private const val PROBE_TIMEOUT_MS = 45_000L

		/** Authorizing runs a full password authentication and a remote append. */
		private const val AUTHORIZE_TIMEOUT_MS = 90_000L

		private const val TERMUX_MISSING =
			"Termux cannot run commands right now, so a connection cannot be checked or authorized. Install Termux and " +
				"open it once, grant Cline its RUN_COMMAND permission, and set allow-external-apps=true in " +
				"~/.termux/termux.properties."
	}
}

