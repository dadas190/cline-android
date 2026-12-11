package ai.cline.host

import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

/**
 * Picks a folder on the selected workspace target by walking its directory tree.
 *
 * Typing an absolute path is a poor fit for a phone — and worse when the path lives inside a proot distro or on a remote
 * machine, where nobody can remember it and one wrong segment turns into "cannot enter workspace" on every later tool
 * call. This screen lists what is actually there, through [TargetCommands] scripts delivered by [WorkspaceCommands], so
 * it uses the same transport the runtime will: Termux's shell directly, `proot-distro login … sh -c` inside a distro,
 * and this app's own SSH client for a saved connection. Listing with plain Android file APIs instead would show this
 * app's own sandbox, which contains none of the user's projects.
 *
 * Directories only: this chooses where work happens, not which file to open. The listing is one round trip per directory
 * (Termux answers one command at a time — see [TermuxUiRunner]), so navigation shows a "Reading…" line rather than
 * pretending an empty list is the truth.
 */
class FolderPickerActivity : AppCompatActivity() {

	private val sshStore by lazy { SshConnectionStore(this) }

	/** Assigned in `onCreate` for the reason spelled out in [TermuxUiRunner]: no base context before Android attaches it. */
	private lateinit var commands: WorkspaceCommands

	private var target: WorkspaceTarget? = null

	/** The directory whose contents are on screen; also what "Choose this folder" returns. */
	private var currentPath: String = "/"

	private var showHidden = false
	private var loading = false

	private lateinit var pathView: TextView
	private lateinit var statusView: TextView
	private lateinit var listContainer: LinearLayout
	private lateinit var chooseButton: Button
	private lateinit var hiddenToggle: CheckBox

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commands = WorkspaceCommands(this)

		val chosen = WorkspaceTarget.fromIntent(intent, sshStore)
		target = chosen
		setContentView(buildView())
		attachAmbientGlitter()
		if (chosen == null) {
			statusView.text = "The workspace this browser was opened for is no longer configured."
			statusView.setTextColor(ScreenUi.ERROR)
			return
		}
		val requested = intent.getStringExtra(EXTRA_INITIAL_PATH)?.takeIf { it.startsWith("/") } ?: "/"
		load(requested)
	}

	override fun onDestroy() {
		if (::commands.isInitialized) {
			commands.dispose()
		}
		super.onDestroy()
	}

	private fun buildView(): View {
		val context = this
		val column = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }

		column.addView(ScreenUi.backButton(context) { finish() })
		column.addView(ScreenUi.heading(context, "Choose a folder"))
		column.addView(
			ScreenUi.lede(
				context,
				target?.let { "Navigating ${TargetCommands.label(it)}. Tap a folder to open it, then choose the one " +
					"you want to work in." } ?: "",
			),
		)

		pathView = ScreenUi.body(context, currentPath).apply {
			setTextColor(Color.WHITE)
			setPadding(0, ScreenUi.dp(context, 14), 0, ScreenUi.dp(context, 6))
		}
		column.addView(pathView)

		listContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(listContainer)

		statusView = ScreenUi.body(context, "").apply { setPadding(0, ScreenUi.dp(context, 10), 0, 0) }
		column.addView(statusView)

		val actions = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			setPadding(0, ScreenUi.dp(context, 10), 0, 0)
		}
		actions.addView(ScreenUi.linkButton(context, "New folder") { promptForNewFolder() })
		actions.addView(ScreenUi.linkButton(context, "Reload") { load(currentPath) })
		column.addView(actions)

		hiddenToggle = CheckBox(context).apply {
			text = "Show hidden folders"
			setTextColor(ScreenUi.MUTED)
			isChecked = showHidden
			setOnCheckedChangeListener { _, checked ->
				if (checked != showHidden) {
					showHidden = checked
					load(currentPath)
				}
			}
		}
		column.addView(hiddenToggle)

		chooseButton = Button(context).apply {
			text = "Choose this folder"
			setOnClickListener { choose() }
		}
		column.addView(chooseButton)

		return ScrollView(context).apply {
			addView(column)
			setBackgroundColor(ScreenUi.SURFACE)
			setPadding(ScreenUi.dp(context, 24), ScreenUi.dp(context, 32), ScreenUi.dp(context, 24), ScreenUi.dp(context, 32))
		}
	}


	/** Read [path] on the target and redraw the list around whatever comes back. */
	private fun load(path: String) {
		val workspace = target ?: return
		currentPath = path
		pathView.text = path
		if (!commands.ready(workspace)) {
			setStatus(TARGET_NOT_READY, ScreenUi.ERROR)
			renderListing(emptyList())
			return
		}
		loading = true
		chooseButton.isEnabled = false
		listContainer.removeAllViews()
		listContainer.addView(ScreenUi.body(this, "Reading $path…"))
		setStatus("", ScreenUi.MUTED)

		commands.run(workspace, TargetCommands.listDirectories(workspace, path, showHidden)) { output ->
			if (!alive()) {
				return@run
			}
			loading = false
			chooseButton.isEnabled = true
			if (output.failure != null) {
				setStatus(output.failure, ScreenUi.ERROR)
				renderListing(emptyList())
				return@run
			}
			val lines = output.stdout.lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.toList()
			if (lines.contains(TargetCommands.NOT_A_DIRECTORY)) {
				setStatus("There is no folder to read at $path on ${TargetCommands.label(workspace)}.", ScreenUi.ERROR)
				renderListing(emptyList())
				return@run
			}
			val listed = lines.firstOrNull { it.startsWith(TargetCommands.RESOLVED_PREFIX) }
				?.removePrefix(TargetCommands.RESOLVED_PREFIX)
				?.trim()
				?.takeIf { it.startsWith("/") }
			if (listed != null && listed != path) {
				currentPath = listed
				pathView.text = listed
				setStatus("$path does not exist yet — showing $listed.", ScreenUi.MUTED)
			}
			if (!output.ok) {
				setStatus(
					"Could not read $currentPath on ${TargetCommands.label(workspace)}: " +
						output.detail().ifBlank { "the command exited with ${output.exitCode}" },
					ScreenUi.ERROR,
				)
			}
			renderListing(lines.filterNot { it.startsWith(TargetCommands.RESOLVED_PREFIX) })
		}
	}

	/** Redraw the rows. Hidden ones sort last so a home directory still opens with the folders the user recognises. */
	private fun renderListing(entries: List<String>) {
		listContainer.removeAllViews()
		if (currentPath != "/") {
			listContainer.addView(row("↑ Parent folder", ScreenUi.LINK) { load(TargetCommands.parentPath(currentPath)) })
		}
		val folders = entries.filter { it != ".." && !it.contains('/') }
			.sortedWith(compareBy({ it.startsWith(".") }, { it.lowercase() }))
		if (folders.isEmpty()) {
			listContainer.addView(ScreenUi.body(this, "No folders here."))
			return
		}
		for (name in folders) {
			listContainer.addView(row("$name/", Color.WHITE) { load(TargetCommands.joinPath(currentPath, name)) })
		}
	}

	private fun row(text: String, color: Int, onTap: () -> Unit): TextView =
		TextView(this).apply {
			this.text = text
			setTextColor(color)
			setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 16f)
			setPadding(0, ScreenUi.dp(context, 12), 0, ScreenUi.dp(context, 12))
			isClickable = true
			setOnClickListener { if (!loading) onTap() }
		}

	private fun promptForNewFolder() {
		val workspace = target ?: return
		if (loading) {
			return
		}
		val input = ScreenUi.field(this, "folder name", InputType.TYPE_CLASS_TEXT)
		val dialog = AlertDialog.Builder(this)
			.setTitle("New folder in $currentPath")
			.setView(input)
			.setNegativeButton("Cancel", null)
			.setPositiveButton("Create") { _, _ -> }
			.create()
		dialog.show()
		// Re-bound after show: the default positive button would dismiss on an empty or invalid name, and the user would
		// only see the folder fail to appear.
		dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
			val name = input.text.toString().trim()
			if (name.isBlank() || name.contains('/') || name == ".") {
				input.error = "Use a plain folder name with no slashes"
				return@setOnClickListener
			}
			dialog.dismiss()
			createFolder(workspace, name)
		}
	}

	private fun createFolder(workspace: WorkspaceTarget, name: String) {
		val created = TargetCommands.joinPath(currentPath, name)
		loading = true
		chooseButton.isEnabled = false
		setStatus("Creating $created…", ScreenUi.MUTED)
		commands.run(workspace, TargetCommands.createDirectory(workspace, currentPath, name)) { output ->
			if (!alive()) {
				return@run
			}
			loading = false
			chooseButton.isEnabled = true
			if (!output.ok) {
				setStatus(
					"Could not create $created: " + output.detail().ifBlank { "it may already exist" },
					ScreenUi.ERROR,
				)
				return@run
			}
			load(created)
		}
	}

	private fun choose() {
		if (loading) {
			setStatus("Wait for the folder to finish loading.", ScreenUi.MUTED)
			return
		}
		setResult(RESULT_OK, Intent().putExtra(EXTRA_PATH, currentPath))
		finish()
	}

	/** A command can answer after the screen is gone; touching views then crashes the app. */
	private fun alive(): Boolean = !isFinishing && !isDestroyed

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
	}

	companion object {
		const val EXTRA_INITIAL_PATH = "cline.initial_path"

		/** The folder the user picked, on [android.app.Activity.RESULT_OK]. */
		const val EXTRA_PATH = "cline.path"

		/**
		 * Why a target cannot list anything, in the words a screen shows.
		 *
		 * Both ways this happens now are recoverable by the user, and neither is this app's fault: the distro was
		 * removed under "Manage Linux distros", or the SSH connection was forgotten under "Manage SSH connections". A
		 * browser that only said "cannot list" would send someone looking for a bug that is really a missing workspace.
		 */
		private const val TARGET_NOT_READY =
			"This workspace cannot run commands right now, so nothing can be listed. Its distro may have been removed, " +
				"or its SSH connection forgotten — open the workspace picker and choose one that is still there."

		fun intent(context: Context, target: WorkspaceTarget, initialPath: String?): Intent =
			WorkspaceTarget.putOn(Intent(context, FolderPickerActivity::class.java), target)
				.putExtra(EXTRA_INITIAL_PATH, initialPath)
	}
}
