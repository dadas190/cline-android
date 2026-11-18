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
 * Everything here is `proot-distro`, run inside Termux — the same tool a user would run by hand, so nothing about this
 * screen is a private contract that can drift from the CLI. proot-distro 5.x works from OCI images: `list -q` prints one
 * installed container per line, `install <image>[:tag] [-n name]` pulls and unpacks one, and `remove <name>` deletes it
 * without asking (hence the confirmation dialog below — that destroys the distro's data, not just its download).
 */
class DistroManagerActivity : AppCompatActivity() {

	/** Assigned in `onCreate`: an Activity's base context does not exist until Android attaches it, so building the
	 * runner (which reads `applicationContext`) as a property initializer crashes before the first frame. */
	private lateinit var runner: TermuxUiRunner

	private var installed: List<String> = emptyList()

	/** Set while a command is in flight so [onResume] does not start a second one behind it. */
	private var working = false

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
		TermuxUiRunner.ensurePermission(this)
	}

	/** Re-read after coming back to this screen; a stale list here would offer to remove a distro that is already gone. */
	override fun onResume() {
		super.onResume()
		if (!working) {
			loadInstalled()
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
				"This downloads a Linux image through Termux — from Docker Hub unless you name another registry or give " +
					"a URL. It can take several minutes; keep this screen open while it runs.",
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
					setStatus("Ready to install $image. Press Install when you mean it.", ScreenUi.MUTED)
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
			text = "Install"
			setOnClickListener { confirmInstall() }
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

	private fun loadInstalled(keepStatus: Boolean = false) {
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
			// The refresh clears its own progress line, except when it follows an install or a removal — that message is
			// the thing the user needs to see, and it would otherwise vanish a second later.
			if (!keepStatus) {
				setStatus("", ScreenUi.MUTED)
			}
		}
	}

	private fun confirmInstall() {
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
		AlertDialog.Builder(this)
			.setTitle("Install $image?")
			.setMessage(
				"Download size depends on the image: Alpine is tens of megabytes, a full Ubuntu image is hundreds. " +
					"On a metered connection, install only what you came for.",
			)
			.setPositiveButton("Install") { _, _ -> install(image, name) }
			.setNegativeButton("Cancel", null)
			.show()
	}

	private fun install(image: String, name: String) {
		val script = buildString {
			append("proot-distro install ")
			if (name.isNotEmpty()) {
				append("-n ").append(TermuxRunCommandClient.shq(name)).append(' ')
			}
			append(TermuxRunCommandClient.shq(image))
		}
		beginWork("Installing $image — downloading and unpacking can take several minutes.")
		runner.run(script, TermuxUiRunner.INSTALL_TIMEOUT_MS) { output ->
			endWork()
			if (!output.ok) {
				setStatus("Install failed: " + output.detail(), ScreenUi.ERROR)
				return@run
			}
			loadInstalled(keepStatus = true)
			val created = name.ifEmpty { image.substringBefore('@').substringBefore(':').substringAfterLast('/') }
			setStatus("Installed $created. Go back to choose it as your workspace.", ScreenUi.OK)
		}
	}

	private fun confirmRemove(distro: String) {
		AlertDialog.Builder(this)
			.setTitle("Remove $distro?")
			.setMessage(
				"This deletes the container and everything inside it — installed packages, its home directory, your " +
					"project if you kept it in there. Files under Termux's own home are not touched.",
			)
			.setPositiveButton("Remove") { _, _ -> remove(distro) }
			.setNegativeButton("Keep it", null)
			.show()
	}

	private fun remove(distro: String) {
		beginWork("Removing $distro…")
		runner.run("proot-distro remove " + TermuxRunCommandClient.shq(distro)) { output ->
			endWork()
			if (!output.ok) {
				setStatus("Could not remove $distro: " + output.detail(), ScreenUi.ERROR)
				return@run
			}
			loadInstalled(keepStatus = true)
			setStatus("Removed $distro.", ScreenUi.OK)
		}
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

		/** proot-distro's own rule for container names, enforced here so a bad name fails before a download starts. */
		private val CONTAINER_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

		/** Image references and rootfs URLs: no spaces, no shell metacharacters. Values are quoted regardless. */
		private val IMAGE = Regex("^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")
	}
}

