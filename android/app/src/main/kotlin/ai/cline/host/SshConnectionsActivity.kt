package ai.cline.host

import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
 * **The password is spent, not stored.** A saved password would be replayed forever and would have to survive backups.
 * Saving a connection instead does what a person would do once by hand: make a key pair on this phone
 * ([NativeSsh.ensureKey], in this app's private storage), spend the password one time to append the public half to the
 * server's `~/.ssh/authorized_keys`, and hold onto nothing. From then on the connection authenticates with that key, so
 * "Remove" leaves no credential behind beyond the line on the server.
 *
 * **None of this needs Termux.** [NativeSsh] speaks SSH from inside this process, which also means the password never
 * leaves it: it goes to JSch's own authentication instead of into a file an `SSH_ASKPASS` helper had to read (a helper in
 * Termux's home, readable by anything running as that UID). A phone that has never installed Termux can save, test and
 * work from a remote project.
 *
 * Host keys are trusted on first use and pinned afterwards in this app's `known_hosts`, because there is no terminal here
 * to prompt in. A later key change then fails closed — the connection is refused and this screen shows why, rather than
 * quietly continuing onto whatever machine answers.
 */
class SshConnectionsActivity : AppCompatActivity() {

	private val store by lazy { SshConnectionStore(this) }
	private val mainHandler = Handler(Looper.getMainLooper())

	private var working = false

	/**
	 * The id this screen's connection-in-progress is being set up under, or null while the form is fresh.
	 *
	 * Minted on the first save attempt and reused until one succeeds, because a key belongs to an id: a second "Save"
	 * that minted a new id would make a new key, so the `authorized_keys` line the first attempt told the user to paste
	 * would belong to a key nothing ever presents — the manual route would be impossible to complete. A stable id makes
	 * "paste this line, then press Save again" mean what it says.
	 */
	private var pendingId: String? = null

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
		setContentView(buildView())
		attachAmbientGlitter()
	}

	override fun onResume() {
		super.onResume()
		renderSaved()
	}

	private fun buildView(): View {
		val context = this
		val column = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }

		column.addView(ScreenUi.backButton(context) { finish() })
		column.addView(ScreenUi.heading(context, "SSH connections"))
		column.addView(
			ScreenUi.lede(
				context,
				"Cline connects to another machine directly — nothing to install on this phone. Connections you save " +
					"here appear in the workspace list.",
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
		hostInput = ScreenUi.field(context, "Host: 192.168.1.20 or example.com")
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
		if (refuseWhileBusy()) {
			return
		}
		beginWork("Signing in to ${connection.destination()} with this phone's key…")
		probe(connection) { result ->
			endWork()
			if (result.ok) {
				setStatus("${connection.destination()} accepted the key.", ScreenUi.OK)
			} else {
				setStatus(probeFailure(connection, result), ScreenUi.ERROR)
			}
		}
	}

	private fun save() {
		if (refuseWhileBusy()) {
			return
		}
		val connection = SshConnection(
			id = pendingId ?: UUID.randomUUID().toString().replace("-", "").take(12).also { pendingId = it },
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
		probe(connection) { result ->
			endWork()
			val password = passwordInput.text.toString()
			when {
				result.ok -> finish(connection, "Saved — ${connection.destination()} already accepts this phone's key.")
				// A server that drops the handshake cannot be fixed with a password either, so do not ask for one.
				NativeSsh.unreachableReason(result.detail()) != null -> setStatus(probeFailure(connection, result), ScreenUi.ERROR)
				password.isEmpty() -> setStatus(
					"${connection.destination()} did not accept this phone's key and no password was entered. Enter the " +
						"password once so Cline can authorize the key, or add this line to ~/.ssh/authorized_keys on the " +
						"server and press Save again — this phone offers the same key every time:\n\n${keyLine(connection)}",
					ScreenUi.ERROR,
				)
				else -> authorize(connection, password)
			}
		}
	}

	/** One round trip: does the server take this phone's key? Makes the key on first use. */
	private fun probe(connection: SshConnection, onAnswer: (SshCommandResult) -> Unit) {
		ssh({ NativeSsh.probe(applicationContext, connection, quick = false) }, onAnswer)
	}

	/**
	 * What a failed probe means, phrased as the one thing the user can still do.
	 *
	 * Two failures wear the same face: a server that looked at this phone's key and refused it, and a server that closed
	 * the connection during key exchange — a port that is not sshd, an address a firewall resets, sshd at its limit for
	 * unauthenticated connections. The second needs the host, port or server itself looked at, and asking for a password
	 * would only fail the same way again, so it must not be reported as the first.
	 */
	private fun probeFailure(connection: SshConnection, result: SshCommandResult): String {
		NativeSsh.unreachableReason(result.detail())?.let { reason ->
			return (
				"Could not reach ${connection.destination()}: $reason. " +
					"The connection closed before authentication, so this phone's key was never tried. Check the host and " +
					"port and what sits between them, including whether the server caps new connections (sshd's MaxStartups) " +
					"or blocks this address."
			)
		}
		return (
			"${connection.destination()} did not accept this phone's key. Enter its password once to authorize the key, " +
				"or add this line to ~/.ssh/authorized_keys on the server and try again — this phone offers the same " +
				"key every time:\n\n${keyLine(connection)}"
		)
	}

	private fun authorize(connection: SshConnection, password: String) {
		beginWork("Authorizing this phone's key on ${connection.destination()}…")
		ssh({ NativeSsh.authorizeKey(applicationContext, connection, password) }) { result ->
			endWork()
			if (!result.ok) {
				setStatus(
					"Could not authorize the key on ${connection.destination()}: " +
						result.detail().ifBlank { "the server refused the password" },
					ScreenUi.ERROR,
				)
				return@ssh
			}
			beginWork("Signing in to ${connection.destination()} with the new key…")
			probe(connection) { check ->
				endWork()
				if (check.ok) {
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
				"This removes it from the workspace list and deletes this phone's key for it. The entry in the server's " +
					"authorized_keys is left alone — delete that on the server to revoke the access itself.",
			)
			.setPositiveButton("Forget") { _, _ ->
				NativeSsh.forgetKey(applicationContext, connection)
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
		// The form is empty again, so the next one starts a fresh identity; until then, retries keep this key.
		pendingId = null
		passwordInput.setText("")
		nameInput.setText("")
		hostInput.setText("")
		portInput.setText("")
		userInput.setText("")
		setStatus(message, ScreenUi.OK)
	}


	/**
	 * The public half of this phone's key, as one `authorized_keys` line, for someone who would rather paste it in than
	 * hand Cline a password. Asking for it makes the key if this phone does not have one yet — cheap, and idempotent.
	 */
	private fun keyLine(connection: SshConnection): String =
		NativeSsh.publicKey(applicationContext, connection)
			?: NativeSsh.ensureKey(applicationContext, connection)?.let { NativeSsh.publicKey(applicationContext, connection) }
			?: "This phone could not make a key for ${connection.destination()}."

	/**
	 * Run [work] off the UI thread and deliver its answer back on it.
	 *
	 * A connect attempt parks for as long as the server takes to refuse it — tens of seconds when the address is merely
	 * unreachable — and that cannot happen on the main thread. Nothing here is cancellable: one action at a time
	 * ([refuseWhileBusy]) is enough for a screen with four buttons, and [NativeSsh] keeps one session per connection so a
	 * second test reuses what the first opened instead of doubling the load on sshd.
	 */
	private fun ssh(work: () -> SshCommandResult, onAnswer: (SshCommandResult) -> Unit) {
		Thread({
			val answer = try {
				work()
			} catch (error: Exception) {
				SshCommandResult("", "the in-app ssh client could not run: ${error.message}", -1)
			}
			mainHandler.post { if (alive()) onAnswer(answer) }
		}, "cline-ssh-screen").start()
	}

	/** A test can answer after the screen is gone; touching views then crashes the app. */
	private fun alive(): Boolean = !isFinishing && !isDestroyed

	private fun refuseWhileBusy(): Boolean {
		if (!working) {
			return false
		}
		setStatus("Still working on the previous command — wait for it to finish before starting another.", ScreenUi.MUTED)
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

}

