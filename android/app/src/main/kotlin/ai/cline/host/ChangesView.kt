package ai.cline.host

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * The workspace's recent changes: what differs from the last commit, how big each difference is, and a tap that
 * opens the file with the changed lines marked.
 *
 * The page is the git half of the file manager's job — [FileManagerView] answers "what is here", this answers "what
 * did I touch lately" — and it rides the same transport: one [ChangesCommands.changesScript] run through the shared
 * [WorkspaceCommands], parsed by [ChangesCommands.parse]. A workspace that is a git repository lists its changeset
 * with per-file line counts; one that is not gets the honest mtime fallback instead, and says why counts are absent.
 *
 * Tapping a row does not open the file here: [onOpenFile] hands the host the path, the entry, and — after one
 * on-demand `git diff -U0` round trip — the line ranges the viewer should tint. New files skip the round trip (every
 * line is new), and deleted files open as themselves, which the viewer already reports honestly when the read fails.
 * Navigation state survives page switches because the view does — it is only rebuilt when the workspace changes.
 */
class ChangesView(context: Context) : LinearLayout(context) {

	/**
	 * Set by the host: a row tap with the absolute path to open, the entry the viewer needs, and the 1-based inclusive
	 * line ranges to highlight — empty when there is nothing to tint (no git, a deleted file, a binary, or a fetch
	 * that failed, in which case the file still opens, just unmarked).
	 */
	var onOpenFile: ((path: String, entry: FileCommands.FileEntry, changedLines: List<IntRange>) -> Unit)? = null

	private var commands: WorkspaceCommands? = null
	private var target: WorkspaceTarget? = null

	/** The workspace root the script stands on; the repository root arrives with the answer and may be larger. */
	private var root: String = "/"

	/** The repository root of the rendered answer — what row paths are joined onto. Null between answers. */
	private var repoRoot: String? = null

	/** Bumped on every load; an answer carrying an older number belongs to a list no longer on screen. */
	private var generation = 0
	private var loading = false

	/** True while one row's changed lines are being fetched, so a second tap cannot queue a second fetch. */
	private var fetching = false

	private lateinit var ledeView: TextView
	private lateinit var summaryView: TextView
	private lateinit var statusView: TextView
	private lateinit var refreshButton: ImageView
	private lateinit var listContainer: LinearLayout

	init {
		orientation = VERTICAL
		setBackgroundColor(ScreenUi.SURFACE)
		setPadding(
			ScreenUi.dp(context, 20),
			ScreenUi.dp(context, 24),
			ScreenUi.dp(context, 20),
			ScreenUi.dp(context, 12),
		)
		buildHeader(context)
	}

	private fun buildHeader(context: Context) {
		addView(ScreenUi.heading(context, "Changes"))
		ledeView =
			ScreenUi.lede(context, "What differs from the last commit — tap a file to open it with the changes marked.")
		addView(ledeView)

		val actions = LinearLayout(context).apply {
			orientation = HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 10)
			}
		}
		refreshButton =
			ScreenUi.iconButton(context, R.drawable.ic_refresh, "Check for changes again") {
				if (!loading) {
					load()
				}
			}
		actions.addView(refreshButton)
		addView(actions)

		summaryView = ScreenUi.body(context, "").apply {
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
			setTextColor(Color.WHITE)
			setPadding(0, ScreenUi.dp(context, 8), 0, 0)
			visibility = View.GONE
		}
		addView(summaryView)
		statusView = ScreenUi.body(context, "").apply {
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
			setPadding(0, ScreenUi.dp(context, 6), 0, 0)
		}
		addView(statusView)
		addView(
			ScreenUi.hairline(context).apply {
				layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, ScreenUi.dp(context, 1)).apply {
					topMargin = ScreenUi.dp(context, 10)
					bottomMargin = ScreenUi.dp(context, 4)
				}
			},
		)

		val scroll = ScrollView(context).apply {
			isFillViewport = true
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f)
		}
		listContainer = LinearLayout(context).apply { orientation = VERTICAL }
		scroll.addView(listContainer)
		addView(scroll)
	}

	/**
	 * Point this screen at a workspace. Same contract as [FileManagerView.bind]: a null target is a state to explain,
	 * not a crash to risk, and the lede names the workspace the way the manager's does — the two pages are swiped
	 * neighbours and should read as one family.
	 */
	fun bind(commands: WorkspaceCommands, target: WorkspaceTarget?, profile: WorkspaceProfile?) {
		this.commands = commands
		this.target = target
		repoRoot = null
		if (target == null || profile == null) {
			currentPathReset()
			ledeView.text = "No workspace is connected right now."
			setStatus(
				if (profile != null) {
					"The workspace \"${profile.name}\" cannot be reached right now — its connection may have been " +
						"forgotten. Choose it again from the workspace picker."
				} else {
					"Choose a workspace first — this page lists the changes the workspace's repository can see."
				},
				ScreenUi.MUTED,
			)
			note("Nothing to list yet.")
			return
		}
		ledeView.text = "${profile.name} · ${TargetCommands.label(target)}"
		root = profile.workspaceRoot.trimEnd('/').ifEmpty { "/" }
		load()
	}

	private fun currentPathReset() {
		root = "/"
		summaryView.visibility = View.GONE
	}

	/** Ask the target what changed and redraw around the answer. */
	private fun load() {
		val runner = commands
		val workspace = target
		if (runner == null || workspace == null) {
			return
		}
		loading = true
		generation++
		val myGeneration = generation
		ScreenUi.setEnabled(refreshButton, false)
		listContainer.removeAllViews()
		listContainer.addView(
			ScreenUi.body(context, "Asking ${TargetCommands.label(workspace)} what changed…").apply {
				setPadding(0, ScreenUi.dp(context, 14), 0, 0)
			},
		)
		setStatus("", ScreenUi.MUTED)
		runner.run(workspace, ChangesCommands.changesScript(workspace, root), CHANGES_TIMEOUT_MS) { output ->
			if (myGeneration != generation) {
				// A newer load started while this one was in flight; its rows will say the truth.
				return@run
			}
			loading = false
			ScreenUi.setEnabled(refreshButton, true)
			if (!output.ok) {
				setStatus(output.detail().ifBlank { "the changes command failed" }, ScreenUi.ERROR)
				note("Nothing could be listed.")
				return@run
			}
			when (val outcome = ChangesCommands.parse(output.stdout)) {
				is ChangesCommands.Outcome.Repo -> renderRepo(outcome)
				is ChangesCommands.Outcome.NoRepo -> renderNoRepo(outcome)
				ChangesCommands.Outcome.RootMissing -> {
					setStatus("There is no folder at $root any more.", ScreenUi.ERROR)
					note("Nothing to list.")
				}
				is ChangesCommands.Outcome.Failed -> {
					setStatus(outcome.message, ScreenUi.ERROR)
					note("Nothing to list.")
				}
			}
		}
	}

	private fun renderRepo(outcome: ChangesCommands.Outcome.Repo) {
		repoRoot = outcome.root
		val files = outcome.files
		if (files.isEmpty()) {
			summaryView.visibility = View.GONE
			setStatus("", ScreenUi.MUTED)
			note(
				if (outcome.noCommits) {
					"This repository has no commits yet and nothing is staged — once there is a first commit, " +
						"everything that changes after it will show up here."
				} else {
					"Nothing has changed since the last commit."
				},
			)
			return
		}
		val hasCounts = files.any { it.added != null || it.removed != null }
		summaryView.visibility = View.VISIBLE
		summaryView.text =
			buildString {
				if (outcome.truncated) {
					append("${outcome.total} files changed · showing the first ${ChangesCommands.MAX_LISTED}")
				} else {
					append("${files.size} file${if (files.size == 1) "" else "s"} changed")
				}
				if (hasCounts) {
					val added = files.sumOf { it.added ?: 0L }
					val removed = files.sumOf { it.removed ?: 0L }
					append(" · +$added -$removed")
				}
				if (outcome.noCommits) {
					append(" · no commits yet, so there is nothing to count against")
				}
			}
		setStatus("", ScreenUi.MUTED)
		listContainer.removeAllViews()
		for (file in files) {
			listContainer.addView(changeRow(file))
		}
	}

	private fun renderNoRepo(outcome: ChangesCommands.Outcome.NoRepo) {
		repoRoot = null
		summaryView.visibility = View.GONE
		if (outcome.recent.isEmpty()) {
			setStatus("", ScreenUi.MUTED)
			note(
				"There is no git repository here, and nothing else was touched in the last " +
					"${ChangesCommands.RECENT_WINDOW_DAYS} days.",
			)
			return
		}
		// The fallback's whole honesty in one line: what this list is, and what it cannot do.
		setStatus(
			"No git repository here — files touched in the last ${ChangesCommands.RECENT_WINDOW_DAYS} days. " +
				"Line counts and highlights need a git repository.",
			ScreenUi.MUTED,
		)
		listContainer.removeAllViews()
		for (path in outcome.recent) {
			listContainer.addView(recentRow(path))
		}
	}

	/** The centered one-liner the list shows when there is nothing to list. */
	private fun note(text: String) {
		listContainer.removeAllViews()
		listContainer.addView(
			ScreenUi.body(context, text).apply {
				setPadding(0, ScreenUi.dp(context, 14), 0, 0)
			},
		)
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
	}

	/** One changed file's row: the kind's glyph, the path inside the repository, and the count badges. */
	private fun changeRow(file: ChangesCommands.ChangedFile): View {
		val repo = repoRoot ?: "/"
		val absolute = TargetCommands.joinPath(repo, file.path)
		val entry = FileCommands.FileEntry(file.path.substringAfterLast('/'), 'F', 0)
		val badges = badgesFor(file)
		return listRow(
			kind = entry.kind,
			name = entry.name,
			path = file.path,
			badges = badges,
			description = "${entry.name}, ${badges.joinToString(" ") { it.first }}, tap to open".trimEnd(','),
		) {
			if (!loading && !fetching) {
				openAt(absolute, entry, file)
			}
		}
	}

	/** One fallback row: no git, no counts — the absolute path is the whole answer, and it opens unmarked. */
	private fun recentRow(path: String): View {
		val entry = FileCommands.FileEntry(path.substringAfterLast('/'), 'F', 0)
		return listRow(
			kind = entry.kind,
			name = entry.name,
			path = path,
			badges = emptyList(),
			description = "${entry.name}, touched recently, tap to open",
		) {
			if (!loading && !fetching) {
				fire(path, entry, emptyList())
			}
		}
	}

	/** What the badges say about one file, in the order they read: state first, then the counts. */
	private fun badgesFor(file: ChangesCommands.ChangedFile): List<Pair<String, Int>> {
		val badges = mutableListOf<Pair<String, Int>>()
		if (file.binary) {
			badges += "binary" to ScreenUi.MUTED
			return badges
		}
		when (file.state) {
			ChangesCommands.State.UNTRACKED, ChangesCommands.State.NEW -> badges += "new" to ScreenUi.OK
			ChangesCommands.State.DELETED -> badges += "deleted" to ScreenUi.ERROR
			else -> Unit
		}
		// Zero-side counts are left out: a pure addition reads as "+12", not "+12 -0", and a deletion's "+0"
		// is already saying deleted.
		val added = file.added
		val removed = file.removed
		if (added != null && added > 0) {
			badges += "+$added" to ScreenUi.OK
		}
		if (removed != null && removed > 0) {
			badges += "-$removed" to ScreenUi.ERROR
		}
		return badges
	}

	/**
	 * Open a row's file, asking for the changed lines first when only git knows them.
	 *
	 * The fetch is one round trip and is worth its wait: the highlight is the whole point of arriving from this page.
	 * Everything that cannot have highlights — a new file (every line is one, no diff needed), a deleted file (the
	 * viewer will say so itself), a binary, a failure — fires immediately with nothing to tint, because a file that
	 * opens unmarked beats a file that does not open at all.
	 */
	private fun openAt(absolute: String, entry: FileCommands.FileEntry, file: ChangesCommands.ChangedFile) {
		when (file.state) {
			ChangesCommands.State.UNTRACKED, ChangesCommands.State.NEW ->
				// The unbounded end is deliberate: the viewer clamps it to however many lines the read brought back.
				fire(absolute, entry, listOf(1..Int.MAX_VALUE))
			ChangesCommands.State.DELETED -> fire(absolute, entry, emptyList())
			else -> {
				val runner = commands
				val workspace = target
				val repo = repoRoot
				if (file.binary || runner == null || workspace == null || repo == null) {
					fire(absolute, entry, emptyList())
					return
				}
				fetching = true
				setStatus("Fetching the changed lines of ${file.path}…", ScreenUi.MUTED)
				runner.run(workspace, ChangesCommands.hunkScript(workspace, repo, file.path)) { output ->
					fetching = false
					setStatus("", ScreenUi.MUTED)
					val lines = if (output.ok) ChangesCommands.parseHunks(output.stdout) else emptyList()
					fire(absolute, entry, lines)
				}
			}
		}
	}

	private fun fire(path: String, entry: FileCommands.FileEntry, changedLines: List<IntRange>) {
		onOpenFile?.invoke(path, entry, changedLines)
	}

	/**
	 * The row scaffold the file manager's rows use — icon tile, name over path, touch ripple — with the chevron
	 * replaced by whatever badges the row carries: on a changes list the counts *are* the right-hand column.
	 */
	private fun listRow(
		kind: FileCommands.FileKind,
		name: String,
		path: String,
		badges: List<Pair<String, Int>>,
		description: String,
		onTap: () -> Unit,
	): View {
		val row = LinearLayout(context).apply {
			orientation = HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			isClickable = true
			isFocusable = true
			background = ScreenUi.rowRipple(context)
			setPadding(ScreenUi.dp(context, 8), ScreenUi.dp(context, 7), ScreenUi.dp(context, 4), ScreenUi.dp(context, 7))
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
			setOnClickListener { onTap() }
		}
		row.addView(
			ImageView(context).apply {
				scaleType = ImageView.ScaleType.CENTER_INSIDE
				setPadding(ScreenUi.dp(context, 8), ScreenUi.dp(context, 8), ScreenUi.dp(context, 8), ScreenUi.dp(context, 8))
				setImageResource(iconFor(kind))
				imageTintList = android.content.res.ColorStateList.valueOf(tintFor(kind))
				background = ScreenUi.roundedSurface(context, 10, ScreenUi.CARD, 0x00000000)
				layoutParams = LayoutParams(ScreenUi.dp(context, 38), ScreenUi.dp(context, 38))
			},
		)
		val column = LinearLayout(context).apply {
			orientation = VERTICAL
			layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply {
				marginStart = ScreenUi.dp(context, 12)
			}
		}
		column.addView(
			TextView(context).apply {
				text = name
				setTextColor(Color.WHITE)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
				maxLines = 1
				ellipsize = android.text.TextUtils.TruncateAt.END
			},
		)
		column.addView(
			TextView(context).apply {
				text = path
				setTextColor(ScreenUi.MUTED)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
				maxLines = 1
				// The interesting end of a repository path is the right of it, like the manager's path bar.
				ellipsize = android.text.TextUtils.TruncateAt.START
			},
		)
		row.addView(column)
		for ((label, color) in badges) {
			row.addView(
				TextView(context).apply {
					text = label
					setTextColor(color)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
					typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
					maxLines = 1
					layoutParams =
						LinearLayout.LayoutParams(
							LinearLayout.LayoutParams.WRAP_CONTENT,
							LinearLayout.LayoutParams.WRAP_CONTENT,
						).apply { marginStart = ScreenUi.dp(context, 8) }
				},
			)
		}
		row.contentDescription = description
		return row
	}

	/** The same glyphs the file manager gives the same kinds, so a file looks like itself on both pages. */
	private fun iconFor(kind: FileCommands.FileKind): Int =
		when (kind) {
			FileCommands.FileKind.DIRECTORY -> R.drawable.ic_folder
			FileCommands.FileKind.IMAGE -> R.drawable.ic_image
			FileCommands.FileKind.CODE -> R.drawable.ic_code
			FileCommands.FileKind.TEXT -> R.drawable.ic_text
			FileCommands.FileKind.BINARY -> R.drawable.ic_file
		}

	/** The manager's tints, including its one deliberate exception: a picture never renders as plain grey. */
	private fun tintFor(kind: FileCommands.FileKind): Int =
		when (kind) {
			FileCommands.FileKind.DIRECTORY -> ScreenUi.LINK
			FileCommands.FileKind.IMAGE -> 0xFF7BC98A.toInt()
			FileCommands.FileKind.CODE -> ScreenUi.LINK
			FileCommands.FileKind.TEXT -> ScreenUi.MUTED
			FileCommands.FileKind.BINARY -> ScreenUi.MUTED
		}

	companion object {
		/**
		 * Patience for the changes script: `git status` on a large repository — and especially the no-git fallback's
		 * `find` walk — is the slowest thing these pages ask a target, and over SSH both scale with the tree, not
		 * the round trip. Sixty seconds is a repository too big to list honestly, not a command worth waiting out.
		 */
		private const val CHANGES_TIMEOUT_MS = 60_000L
	}
}