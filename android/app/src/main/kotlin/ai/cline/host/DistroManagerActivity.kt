package ai.cline.host

import android.graphics.Color
import android.os.Bundle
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

/**
 * Install and remove the Linux distros that appear in [WorkspaceSelectorActivity].
 *
 * Everything here is `proot-distro`, the same tool a user would run by hand, so nothing about this screen is a private
 * contract that can drift from the CLI. proot-distro 5.x works from OCI images: `list -q` prints one installed container
 * per line, `install <image>[:tag] [-n name]` pulls and unpacks one, and `remove <name>` deletes it without asking.
 *
 * Only the read-only listing runs through Cline. Installing and removing are handed to Termux as a copied command —
 * [Fix.COPY_COMMAND] explains why: `RUN_COMMAND` returns output only when the process exits, so a download driven from
 * here is a silent screen for minutes, while the same line pasted into Termux shows its progress and answers anything it
 * wants confirmed. Removal additionally destroys the distro's data, so it keeps a confirmation dialog before the command
 * is even copied.
 */
class DistroManagerActivity : AppCompatActivity() {

	/** Assigned in `onCreate`: an Activity's base context does not exist until Android attaches it, so building the
	 * runner (which reads `applicationContext`) as a property initializer crashes before the first frame. */
	private lateinit var runner: TermuxUiRunner

	private var installed: List<String> = emptyList()

	/** Set while a command is in flight so [onResume] does not start a second one behind it. */
	private var working = false

	/**
	 * What to show after the next resume, when the reason for leaving was a copied command.
	 *
	 * The refresh that runs on resume otherwise clears the status line, which leaves someone who just ran
	 * `proot-distro install` in Termux back at "No distros installed yet." with no explanation of what they are looking at.
	 */
	private var returnNote: String? = null

	private lateinit var statusView: TextView
	private lateinit var installedList: LinearLayout
	private lateinit var imageInput: EditText
	private lateinit var nameInput: EditText

	/** Every button that starts work, so one running command can disable the rest of the screen. */
	private val actionViews = mutableListOf<View>()

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		runner = TermuxUiRunner(this)
		setContentView(buildView())
		RunCommandPermission.request(this)
	}

	/** Re-read after coming back to this screen; a stale list here would offer to remove a distro that is already gone. */
	override fun onResume() {
		super.onResume()
		if (!working) {
			// Coming back from Termux is the moment a copied install or removal has finished. The refresh says nothing
			// about why the user was sent away, and this screen cannot see the command end — so repeat the reason once.
			val note = returnNote
			returnNote = null
			loadInstalled(statusAfter = note)
		}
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
		column.addView(ScreenUi.heading(context, "Linux distros"))
		column.addView(
			ScreenUi.lede(
				context,
				"Distros run inside Termux through proot-distro. Every distro installed here appears in the workspace " +
					"list as a place to work.",
			),
		)

		column.addView(ScreenUi.sectionLabel(context, "Installed"))
		installedList = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(installedList)

		column.addView(ScreenUi.sectionLabel(context, "Install a distro"))
		column.addView(
			ScreenUi.body(
				context,
				"Cline copies the command and opens Termux; you press Enter there. A download shows its progress in " +
					"Termux, which is more than this screen could tell you. Size depends on the image — Alpine is tens of " +
					"megabytes, a full Ubuntu image is hundreds — so check your connection first.",
			).apply { setPadding(0, 0, 0, ScreenUi.dp(context, 10)) },
		)

		for ((image, label) in SUGGESTIONS) {
			val button = Button(context).apply {
				text = label
				isAllCaps = false
				background = null
				gravity = Gravity.START
				setTextColor(ScreenUi.LINK)
				setOnClickListener {
					imageInput.setText(image)
					nameInput.setText("")
					setStatus("Ready to install $image. Press “$COPY_INSTALL_LABEL” and run it in Termux.", ScreenUi.MUTED)
				}
			}
			actionViews.add(button)
			column.addView(button)
		}

		imageInput = ScreenUi.field(context, "Image, e.g. ubuntu:24.04").apply { setText("ubuntu:24.04") }
		nameInput = ScreenUi.field(context, "Container name (optional — defaults to the image name)")
		column.addView(imageInput)
		column.addView(nameInput)

		val installButton = Button(context).apply {
			text = COPY_INSTALL_LABEL
			setOnClickListener { copyInstall() }
		}
		actionViews.add(installButton)
		column.addView(installButton)

		statusView = ScreenUi.body(context, "").apply { setPadding(0, ScreenUi.dp(context, 16), 0, 0) }
		column.addView(statusView)

		return ScrollView(context).apply {
			addView(column)
			setBackgroundColor(ScreenUi.SURFACE)
			setPadding(ScreenUi.dp(context, 24), ScreenUi.dp(context, 24), ScreenUi.dp(context, 24), ScreenUi.dp(context, 32))
		}
	}

	private fun loadInstalled(statusAfter: String? = null) {
		if (!runner.ready()) {
			installed = emptyList()
			renderInstalled(unavailableMessage())
			return
		}
		beginWork("Checking what is installed…")
		runner.run("proot-distro list -q") { output ->
			endWork()
			if (!output.ok) {
				installed = emptyList()
				renderInstalled("Could not read the distro list: " + output.detail())
				return@run
			}
			installed = parseInstalled(output.stdout)
			renderInstalled(if (installed.isEmpty()) NO_DISTROS else "")
			setStatus(statusAfter.orEmpty(), if (statusAfter == null) ScreenUi.MUTED else ScreenUi.OK)
		}
	}

	/**
	 * Validate the image and name, then put `proot-distro install …` on the clipboard and open Termux.
	 *
	 * Validation still happens here, before anything is copied: a bad image reference should fail on this screen where it
	 * can be corrected, not three minutes later in a Termux scrollback the user has to read.
	 */
	private fun copyInstall() {
		val image = imageInput.text.toString().trim()
		val name = nameInput.text.toString().trim()
		when {
			!IMAGE.matches(image) -> {
				setStatus(
					"That is not something proot-distro can install. Use an image reference like ubuntu:24.04, " +
						"ghcr.io/org/image:tag, or a URL to a rootfs archive — no spaces.",
					ScreenUi.ERROR,
				)
				return
			}
			name.isNotEmpty() && !CONTAINER_NAME.matches(name) -> {
				setStatus(
					"A container name must start with a letter or digit, and then contain only letters, digits, dot, " +
						"dash and underscore.",
					ScreenUi.ERROR,
				)
				return
			}
		}
		handOver(installCommand(image, name), "Copied. Run it in Termux — the download shows there, not here.")
	}

	/** The line proot-distro needs for one image, quoted the way [TermuxRunCommandClient] would run it. */
	private fun installCommand(image: String, name: String): String = buildString {
		append("proot-distro install ")
		if (name.isNotEmpty()) {
			append("-n ").append(TermuxRunCommandClient.shq(name)).append(' ')
		}
		append(TermuxRunCommandClient.shq(image))
	}

	private fun confirmRemove(distro: String) {
		AlertDialog.Builder(this)
			.setTitle("Remove $distro?")
			.setMessage(
				"This deletes the container and everything inside it — installed packages, its home directory, your " +
					"project if you kept it in there. Files under Termux's own home are not touched.\n\n" +
					"Cline copies the command and opens Termux; nothing is deleted until you run it there.",
			)
			.setPositiveButton("Copy the command") { _, _ ->
				handOver(
					"proot-distro remove " + TermuxRunCommandClient.shq(distro),
					"Copied. Run it in Termux to delete $distro, then come back — this list refreshes itself.",
				)
			}
			.setNegativeButton("Keep it", null)
			.show()
	}

	/**
	 * Copy [command], open Termux, and say what happens next.
	 *
	 * The status line names the round trip — run it there, come back here — because the screen cannot see the command
	 * finish, and a user who does not know that presses nothing further and concludes the install did nothing.
	 */
	private fun handOver(command: String, message: String) {
		if (!RequirementFixes.copyAndOpenTermux(this, command)) {
			return
		}
		returnNote = "If that finished in Termux, the list above is up to date — install another or go back to work."
		setStatus(message, ScreenUi.OK)
	}

	private fun renderInstalled(note: String) {
		val context = this
		installedList.removeAllViews()
		if (installed.isEmpty()) {
			installedList.addView(ScreenUi.body(context, note.ifBlank { NO_DISTROS }))
			return
		}
		for (distro in installed) {
			val row = LinearLayout(context).apply {
				orientation = LinearLayout.HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
			}
			row.addView(
				ScreenUi.body(context, distro).apply {
					setTextColor(Color.WHITE)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
				},
				LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
			)
			val removeButton = Button(context).apply {
				text = "Remove"
				isAllCaps = false
				background = null
				setTextColor(ScreenUi.ERROR)
				setOnClickListener { confirmRemove(distro) }
			}
			actionViews.add(removeButton)
			row.addView(removeButton)
			installedList.addView(row)
		}
		if (note.isNotBlank()) {
			installedList.addView(ScreenUi.body(context, note))
		}
	}

	private fun beginWork(message: String) {
		working = true
		setActionsEnabled(false)
		setStatus(message, ScreenUi.MUTED)
	}

	private fun endWork() {
		working = false
		setActionsEnabled(true)
	}

	private fun setActionsEnabled(enabled: Boolean) {
		actionViews.forEach { it.isEnabled = enabled }
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
	}

	/** Why nothing could be listed. Naming the missing piece beats claiming "none installed" when that is not the reason. */
	private fun unavailableMessage(): String =
		"Termux cannot run commands right now, so nothing can be listed. Install Termux and open it once, grant Cline " +
			"its RUN_COMMAND permission, and set allow-external-apps=true in ~/.termux/termux.properties."

	private fun parseInstalled(stdout: String): List<String> =
		stdout.lineSequence()
			.map { it.trim() }
			.filter { CONTAINER_NAME.matches(it) }
			.distinct()
			.toList()

	companion object {
		/**
		 * Images that exist for this device's architecture and are small enough to be worth offering. Anything the user
		 * types instead goes to proot-distro unchanged, including a private registry reference or a rootfs URL.
		 */
		private val SUGGESTIONS = listOf(
			"ubuntu:24.04" to "Ubuntu 24.04",
			"debian:stable" to "Debian (stable)",
			"alpine:latest" to "Alpine Linux (smallest)",
			"opensuse/leap:15.6" to "openSUSE Leap 15.6",
		)

		private const val NO_DISTROS = "No distros installed yet."

		/** The install button's label: nothing here runs on its own, so the label says where the command goes. */
		private const val COPY_INSTALL_LABEL = "Copy the install command and open Termux"

		/** proot-distro's own rule for container names, enforced here so a bad name fails before a download starts. */
		private val CONTAINER_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

		/** Image references and rootfs URLs: no spaces, no shell metacharacters. Values are quoted regardless. */
		private val IMAGE = Regex("^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")
	}
}

