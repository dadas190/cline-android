package ai.cline.host

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity

/**
 * Picks a folder on the selected workspace target — the workspace selector's browser.
 *
 * Typing an absolute path is a poor fit for a phone — and worse when the path lives inside a proot distro or on a
 * remote machine, where nobody can remember it and one wrong segment turns into "cannot enter workspace" on every
 * later tool call. This screen lists what is actually there, through [TargetCommands]-shaped scripts delivered by
 * [WorkspaceCommands], so it uses the same transport the runtime will: Termux's shell directly,
 * `proot-distro login … sh -c` inside a distro, and this app's own SSH client for a saved connection. Listing with
 * plain Android file APIs instead would show this app's own sandbox, which contains none of the user's projects.
 *
 * The listing itself is the pager's [FileManagerView] bound for picking ([FileManagerView.bindForPicking]) rather than
 * a list of its own: the same rows, the same toolbar, the walk up to the nearest folder that exists when the suggested
 * one does not yet, and the *Choose this folder* footer. The browser the user picks a workspace in and the one they
 * browse it with afterwards are one screen, not two that can drift apart.
 *
 * What this Activity adds around the view is the screen's own chrome and contract: the back arrow, the
 * [RunCommandPermission] request for the Termux-backed targets, and the result — the chosen folder on [EXTRA_PATH],
 * [RESULT_OK] and all, which is where the picker's folder row reads it back from.
 */
class FolderPickerActivity : AppCompatActivity() {

	private val sshStore by lazy { SshConnectionStore(this) }

	/** Assigned in `onCreate` for the reason spelled out in [TermuxUiRunner]: no base context before Android attaches it. */
	private lateinit var commands: WorkspaceCommands
	private lateinit var ops: WorkspaceFileOps
	private lateinit var browser: FileManagerView

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commands = WorkspaceCommands(this)
		ops = WorkspaceFileOps(commands)

		val chosen = WorkspaceTarget.fromIntent(intent, sshStore)
		// A remote box is reached directly, so asking for Termux's permission here would only be noise — and one more
		// dialog between the user and the folder they came for.
		if (chosen !is WorkspaceTarget.Connection) {
			RunCommandPermission.request(this)
		}

		val column = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setBackgroundColor(ScreenUi.SURFACE)
		}
		// The arrow every other sub-screen of the picker opens with. The manager is a page of the pager and carries no
		// arrow of its own; the margin aligns it with the 20dp inset the manager gives its own content.
		column.addView(
			ScreenUi.backButton(this) { finish() },
			LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.WRAP_CONTENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				marginStart = ScreenUi.dp(this@FolderPickerActivity, 20)
				topMargin = ScreenUi.dp(this@FolderPickerActivity, 20)
			},
		)
		browser = FileManagerView(this)
		column.addView(
			browser,
			LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f),
		)
		setContentView(column)
		attachAmbientGlitter()

		browser.onChooseFolder = { path ->
			setResult(RESULT_OK, Intent().putExtra(EXTRA_PATH, path))
			finish()
		}
		val requested = intent.getStringExtra(EXTRA_INITIAL_PATH)?.takeIf { it.startsWith("/") } ?: "/"
		browser.bindForPicking(ops, chosen, requested)
	}

	override fun onDestroy() {
		// The ops first: a decode still running posts into the commands' answers, and both belong to a screen that
		// is already gone.
		ops.dispose()
		commands.dispose()
		super.onDestroy()
	}

	companion object {
		const val EXTRA_INITIAL_PATH = "cline.initial_path"

		/** The folder the user picked, on [android.app.Activity.RESULT_OK]. */
		const val EXTRA_PATH = "cline.path"

		fun intent(context: Context, target: WorkspaceTarget, initialPath: String?): Intent =
			WorkspaceTarget.putOn(Intent(context, FolderPickerActivity::class.java), target)
				.putExtra(EXTRA_INITIAL_PATH, initialPath)
	}
}
