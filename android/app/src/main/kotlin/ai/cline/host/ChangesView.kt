package ai.cline.host

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.widget.addTextChangedListener
import kotlin.math.min

/**
 * The workspace's changes, git's way: what differs from the last commit, what has been committed, and which
 * branches carry them — a small gitk that rides the phone's transport instead of an X11 connection.
 *
 * The page is the git half of the file manager's job — [FileManagerView] answers "what is here", this answers "what
 * changed" — and it rides the same transport: one [ChangesCommands.changesScript] run through the shared
 * [WorkspaceCommands], parsed by [ChangesCommands.parse]. Since the page went git-only, a workspace that is not a
 * repository gets the warning and nothing else; there is no fallback list of recently touched files to confuse with
 * changes.
 *
 * Three depths, one page. The list: the uncommitted changeset with per-file line counts and the latest
 * commits. The branches are the header's job now — a chip naming the branch the history belongs to opens the
 * searchable list as a sheet, and a pick narrows the history below. A commit, opened by its row: its meta, its
 * files, and its patch in colour — one [ChangesCommands.commitScript] per visit. A file, opened from either the
 * changeset or a commit's file list:
 * [onOpenFile] hands the host the path and the entry, and the viewer takes over — from the changeset it also carries
 * the changed line ranges, fetched on demand; from a commit it carries the file as it is now, because that is what
 * "open this file" has meant all along. Navigation state survives page switches because the view does — it is only
 * rebuilt when the workspace changes.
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

	/** The branch the history is filtered to, when a branch row has narrowed it; null for the whole repository. */
	private var historyRef: String? = null

	/** The last repository answer still in hand — the back link from a commit redraws it without a round trip. */
	private var lastRepo: ChangesCommands.Outcome.Repo? = null

	/** True while one commit's detail is being fetched, so taps and refresh wait their turn. */
	private var detailLoading = false

	/** True while a commit's own page is on screen, so a refresh-on-arrival leaves the reader alone. */
	private var showingCommitDetail = false

	/** The branch sheet while it is open — owned here, closed by [load], [bind], detach and the host's `onPause`. */
	private var branchSheet: PopupWindow? = null

	/** The branch list’s filter text — kept across redraws, so a refresh does not clear what was typed. */
	private var branchQuery = ""

	/** The container the branch list’s rows live in, so the search field refills it in place, caret and all. */
	private var branchListHost: LinearLayout? = null

	private lateinit var ledeView: TextView
	private lateinit var summaryView: TextView
	private lateinit var statusView: TextView
	private lateinit var branchPickerView: LinearLayout
	private lateinit var branchChipView: TextView
	private lateinit var branchChevronView: ImageView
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
		// The heading row carries the page's status line beside its title: the branch picker — a chip naming the
		// branch the history below belongs to, with the chevron that says it opens — and the refresh control.
		// The branch list used to live down in the list's own section behind a disclosure row; the header is
		// where "which repository state am I looking at" gets answered, and a chip that opens a sheet is the
		// house's shape for a control with a list behind it ([ScreenUi.issueChip], [DetailSheet]).
		val header = LinearLayout(context).apply {
			orientation = HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
		}
		header.addView(ScreenUi.heading(context, "Changes"))
		branchPickerView =
			LinearLayout(context).apply {
				orientation = HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
				isClickable = true
				isFocusable = true
				background = ScreenUi.roundedSurface(context, 999, ScreenUi.CARD, ScreenUi.BORDER)
				setPadding(
					ScreenUi.dp(context, 12),
					ScreenUi.dp(context, 7),
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 7),
				)
				visibility = View.GONE
				layoutParams = LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
					marginStart = ScreenUi.dp(context, 10)
				}
				setOnClickListener { openBranchSheet() }
			}
		branchChipView =
			TextView(context).apply {
				setTextColor(ScreenUi.LINK)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
				maxLines = 1
				ellipsize = android.text.TextUtils.TruncateAt.END
				// Capped against the screen, not a fixed dp: the cap has to leave the heading, the chevron and
				// the refresh button their room on a narrow phone, because a branch name is never so important
				// that it may push the page's one action off screen. The sheet always shows the full name.
				maxWidth = (context.resources.displayMetrics.widthPixels * 0.33f).toInt()
			}
		branchPickerView.addView(branchChipView)
		// The chevron is the affordance: without it the chip reads as a label wearing a colour. It flips while
		// the sheet is open, so the glyph always points at where the list is.
		branchChevronView = ScreenUi.statusIcon(context, R.drawable.ic_chevron_down, ScreenUi.LINK, "", sizeDp = 16)
		(branchChevronView.layoutParams as LinearLayout.LayoutParams).marginStart = ScreenUi.dp(context, 6)
		branchPickerView.addView(branchChevronView)
		header.addView(branchPickerView)
		// The spacer keeps the refresh at the row's end whatever width the chip takes; without it a short
		// branch name would pull the button in beside the chip. The height is 0, not WRAP_CONTENT, and that
		// is load-bearing: a plain View measured under an AT_MOST spec — which is what a wrap-height child
		// of a wrap-height row gets — reports the spec's whole size (View.getDefaultSize), so a WRAP spacer
		// measures itself at the page's full height, drags the row along with it, and squeezes everything
		// below the header to zero. A fixed 0 measures as a fixed 0.
		header.addView(
			View(context).apply {
				layoutParams = LayoutParams(0, 0, 1f)
			},
		)
		refreshButton =
			ScreenUi.iconButton(context, R.drawable.ic_refresh, "Check for changes again") {
				if (!loading && !detailLoading) {
					load()
				}
			}
		header.addView(refreshButton)
		addView(header)

		ledeView =
			ScreenUi.lede(context, "The repository's changes, commits, and branches — tap anything to open it.")
		addView(ledeView)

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
		lastRepo = null
		historyRef = null
		branchQuery = ""
		branchListHost = null
		DetailSheet.dismiss(branchSheet)
		branchPickerView.visibility = View.GONE
		showingCommitDetail = false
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

	/**
	 * The page became visible — a swipe landed on it. The list asks the target again, so what is on screen is the
	 * repository's truth and not a memory of the last visit: the edit, the commit, and the pull all happen on the
	 * far side, and this page has no way to hear about them while it is not being looked at.
	 *
	 * Two refusals, both about not moving the page under someone: a load already in flight (the answer coming back
	 * *is* the refresh) and a commit being read — the detail page stays until the user backs out of it, and the
	 * next arrival refreshes then.
	 */
	fun onPageVisible() {
		if (commands == null || target == null) {
			return
		}
		if (loading || detailLoading || showingCommitDetail) {
			return
		}
		load()
	}

	/**
	 * Close the branch sheet if one is open. The host calls this from its `onPause`: a popup whose Activity
	 * window has gone throws rather than vanishes quietly, which is the discipline every [DetailSheet] caller
	 * keeps — the window is tracked, not fired and forgotten.
	 */
	fun dismissBranchSheet() {
		DetailSheet.dismiss(branchSheet)
	}

	override fun onDetachedFromWindow() {
		// The page is going away underneath the sheet (a rotation, a teardown); the popup must not outlive
		// the window it is anchored to.
		DetailSheet.dismiss(branchSheet)
		super.onDetachedFromWindow()
	}

	/**
	 * Open the branch sheet under the header's chip: the searchable list the "Branches" section used to hold,
	 * in a window that floats above the page instead of occupying its first rows.
	 *
	 * A pick narrows the history below and closes the sheet — the house rule for sheets whose action redraws
	 * the screen behind them. The sheet carries its own way back ("Show everything") while the history is
	 * narrowed, so the escape hatch is where the picking happens, not a scroll away in the list.
	 */
	private fun openBranchSheet() {
		val outcome = lastRepo
		val anchor = branchPickerView
		if (outcome == null || !anchor.isAttachedToWindow) {
			return
		}
		val existing = branchSheet
		if (existing != null && existing.isShowing) {
			// Tapping the chip again is how a sheet says goodbye; the dismiss listener settles the chevron.
			existing.dismiss()
			return
		}
		val context = anchor.context
		val margin = ScreenUi.dp(context, 10)
		val windowWidth = anchor.rootView.width.takeIf { it > 0 } ?: context.resources.displayMetrics.widthPixels
		val windowHeight = anchor.rootView.height.takeIf { it > 0 } ?: context.resources.displayMetrics.heightPixels
		val width = min(windowWidth - 2 * margin, ScreenUi.dp(context, 380))
		val maxHeight = (windowHeight * 0.66f).toInt()

		val panel = LinearLayout(context).apply {
			orientation = VERTICAL
			background = ScreenUi.roundedSurface(context, 14, ScreenUi.CARD, ScreenUi.BORDER)
			setPadding(
				ScreenUi.dp(context, 14),
				ScreenUi.dp(context, 12),
				ScreenUi.dp(context, 14),
				ScreenUi.dp(context, 8),
			)
		}
		if (historyRef != null) {
			panel.addView(
				ScreenUi.headerAction(context, "Show everything") {
					DetailSheet.dismiss(branchSheet)
					historyRef = null
					load()
				},
			)
			panel.addView(ScreenUi.hairline(context))
		}
		panel.addView(
			sectionHeader("Branches").apply {
				// The section label's 26dp top pad is list spacing; in the sheet the label sits under the
				// panel's edge (or the action above), so it gets tightened to fit.
				setPadding(0, ScreenUi.dp(context, 2), 0, ScreenUi.dp(context, 6))
			},
		)
		panel.addView(branchSearchField())
		val rows = LinearLayout(context).apply { orientation = VERTICAL }
		branchListHost = rows
		// The cap reserves what the fixed parts above the scroll take, so the sheet as a whole stays inside
		// the same two-thirds-of-the-screen budget the detail sheets keep.
		val scroll =
			DetailSheet.BoundedScrollView(
				context,
				(maxHeight - ScreenUi.dp(context, 160)).coerceAtLeast(ScreenUi.dp(context, 120)),
			)
		scroll.addView(rows)
		panel.addView(scroll)
		fillBranchRows(outcome)

		// Measured before it is shown so the placement below decides with the real height — showing first and
		// correcting afterwards visibly jumps the sheet ([DetailSheet.show] measures the same way).
		panel.measure(
			View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
			View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
		)
		val height = min(maxOf(panel.measuredHeight, ScreenUi.dp(context, 120)), maxHeight)
		val popup = PopupWindow(panel, width, height, true).apply {
			isOutsideTouchable = true
			isFocusable = true // Back dismisses it, and the search field needs focus to type into it.
			// Transparent on purpose: a popup draws its shadow from its background drawable, and handing it our
			// rounded one produces a rectangular halo around the corners. The stroke is the edge here.
			setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
			setOnDismissListener { onBranchSheetClosed() }
		}
		branchSheet = popup
		// Below the chip when there is room, above when there is not — the chip lives at the top of the page,
		// so below is the shape this takes in practice, but the sheet is not pinned to that assumption.
		val at = IntArray(2)
		anchor.getLocationInWindow(at)
		val gap = ScreenUi.dp(context, 6)
		val x = at[0].coerceAtLeast(margin).coerceAtMost(windowWidth - margin - width)
		var y = at[1] + anchor.height + gap
		if (y + height > windowHeight - margin) {
			y = (at[1] - gap - height).coerceAtLeast(margin)
		}
		popup.showAtLocation(anchor, Gravity.TOP or Gravity.START, x, y)
		branchChevronView.rotation = 180f
	}

	/** The sheet went away by itself (outside tap, Back, a pick): forget it, and settle the chevron. */
	private fun onBranchSheetClosed() {
		branchSheet = null
		branchListHost = null
		branchChevronView.rotation = 0f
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
		// A sheet over a list that is about to be redrawn is a sheet over a memory: close it first, and the
		// answer coming back refills whatever the user opens next.
		DetailSheet.dismiss(branchSheet)
		loading = true
		showingCommitDetail = false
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
		runner.run(workspace, ChangesCommands.changesScript(workspace, root, historyRef), CHANGES_TIMEOUT_MS) { output ->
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
				ChangesCommands.Outcome.NoRepo -> renderNoGit()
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
		lastRepo = outcome
		branchListHost = null
		val files = outcome.files
		// The working-tree summary stays where it has always been — the page's first sentence — while the history
		// half of the answer gets the sections below it.
		if (files.isEmpty()) {
			summaryView.visibility = View.GONE
		} else {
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
		}
		setStatus("", ScreenUi.MUTED)
		listContainer.removeAllViews()
		// The working tree — the page's original job, unchanged in behaviour.
		listContainer.addView(sectionHeader("Working tree"))
		if (files.isEmpty()) {
			listContainer.addView(
				noteBody(
					if (outcome.noCommits) {
						"This repository has no commits yet and nothing is staged — once there is a first commit, " +
							"everything that changes after it will show up here."
					} else {
						"Nothing has changed since the last commit."
					},
				),
			)
		} else {
			for (file in files) {
				listContainer.addView(changeRow(file))
			}
		}
		// The branches left the list for the header: the chip there names whose history is below — the narrowed
		// branch when there is one, the checked-out branch otherwise — and tapping it opens the searchable list
		// as a sheet. A repository git cannot name a branch for (no commits yet, HEAD silent) hides the chip
		// unless it did list branches, in which case the chip is still the door to them.
		val shown = historyRef ?: outcome.branch
		val pickerLabel =
			when {
				!shown.isNullOrEmpty() -> if (shown == "HEAD") "(detached)" else shown
				outcome.branches.isNotEmpty() -> "(branches)"
				else -> null
			}
		if (pickerLabel == null) {
			branchPickerView.visibility = View.GONE
		} else {
			branchPickerView.visibility = View.VISIBLE
			branchChipView.text = pickerLabel
			branchPickerView.contentDescription =
				"Branch $pickerLabel" +
					(if (historyRef != null) ", the history below is narrowed to it" else ", checked out") +
					". Double-tap to pick a branch and narrow the history."
		}
		// The commits — newest first, in git's own order, however many the answer carried.
		listContainer.addView(sectionHeader(if (historyRef == null) "Commits" else "Commits on $historyRef"))
		if (historyRef != null) {
			val filterRow =
				LinearLayout(context).apply {
					orientation = HORIZONTAL
					gravity = Gravity.CENTER_VERTICAL
				}
			filterRow.addView(noteBody("History is narrowed to one branch — "))
			filterRow.addView(
				ScreenUi.headerAction(context, "show everything") {
					historyRef = null
					load()
				},
			)
			listContainer.addView(filterRow)
		}
		if (outcome.commits.isEmpty()) {
			listContainer.addView(noteBody(if (historyRef == null) "No commits yet." else "That branch has no commits."))
		} else {
			for (commit in outcome.commits) {
				listContainer.addView(commitRow(commit))
			}
			if (outcome.commits.size >= ChangesCommands.MAX_COMMITS) {
				listContainer.addView(
					noteBody("The latest ${ChangesCommands.MAX_COMMITS} — this history goes back further."),
				)
			}
		}
	}

	/** The git-only page's whole answer for a folder that is not a repository: the warning, and nothing else. */
	private fun renderNoGit() {
		repoRoot = null
		lastRepo = null
		summaryView.visibility = View.GONE
		branchPickerView.visibility = View.GONE
		setStatus("This workspace is not a git repository.", ScreenUi.ERROR)
		note(
			"The Changes page is git-only now — it needs a repository to have anything to say. Run git init on the " +
				"far side and make a first commit, or pick a workspace that already has one.",
		)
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

	/** A section's label — the same bold group label the picker's groups wear, at the same voice. */
	private fun sectionHeader(text: String): View = ScreenUi.sectionLabel(context, text)

	/** A padded one-liner of explanation inside a section — the [note] that does not clear the list around it. */
	private fun noteBody(text: String): View =
		ScreenUi.body(context, text).apply {
			setPadding(
				ScreenUi.dp(context, 8),
				ScreenUi.dp(context, 2),
				ScreenUi.dp(context, 8),
				ScreenUi.dp(context, 2),
			)
		}

	/** One commit's row: the subject over the who/when/what, which is all a history list owes anyone. */
	private fun commitRow(commit: ChangesCommands.Commit): View {
		val row =
			LinearLayout(context).apply {
				orientation = VERTICAL
				isClickable = true
				isFocusable = true
				background = ScreenUi.rowRipple(context)
				setPadding(
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 9),
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 9),
				)
				layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
				setOnClickListener {
					if (!loading && !detailLoading) {
						openCommit(commit)
					}
				}
			}
		row.addView(
			TextView(context).apply {
				text = commit.subject.ifBlank { "(no subject)" }
				setTextColor(Color.WHITE)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
				maxLines = 1
				ellipsize = android.text.TextUtils.TruncateAt.END
			},
		)
		row.addView(
			TextView(context).apply {
				// The tip's hash stays out of the list: a row owes "who, when, what", and the hash is only
				// readable where it can be acted on — the commit's own page, and the branch rows that name a tip.
				text = "${commit.author} · ${relativeTime(commit.atSeconds)}"
				setTextColor(ScreenUi.MUTED)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
				maxLines = 1
				ellipsize = android.text.TextUtils.TruncateAt.END
				layoutParams =
					LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
						topMargin = ScreenUi.dp(context, 2)
					}
			},
		)
		row.contentDescription =
			"Commit ${commit.subject}, by ${commit.author}, ${relativeTime(commit.atSeconds)}. Tap to open."
		return row
	}

	/**
	 * One branch's row in the header's sheet: the name, its tip, and — for the checked-out one — the marker that
	 * says so. Tapping a row narrows the history below to this branch and closes the sheet; [selected] marks the
	 * branch the history is already narrowed to, and [tapHint] is the sentence the content description ends with.
	 */
	private fun branchRow(
		name: String,
		sha: String?,
		current: Boolean,
		selected: Boolean,
		tapHint: String,
		onTap: () -> Unit,
	): View {
		val row =
			LinearLayout(context).apply {
				orientation = HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
				isClickable = true
				isFocusable = true
				background =
					if (selected) {
						ScreenUi.roundedSurface(context, 10, ScreenUi.CARD_SELECTED, 0x00000000)
					} else {
						ScreenUi.rowRipple(context)
					}
				setPadding(
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 8),
				)
				layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
				setOnClickListener {
					if (!loading && !detailLoading) {
						onTap()
					}
				}
			}
		row.addView(
			TextView(context).apply {
				text = name
				setTextColor(
					when {
						current -> ScreenUi.OK
						selected -> ScreenUi.LINK
						else -> Color.WHITE
					},
				)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
				maxLines = 1
				ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
				layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f)
			},
		)
		if (current) {
			row.addView(
				TextView(context).apply {
					text = "HEAD"
					setTextColor(ScreenUi.OK)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
					typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
					layoutParams =
						LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
							marginStart = ScreenUi.dp(context, 8)
						}
				},
			)
		}
		if (sha != null) {
			row.addView(
				TextView(context).apply {
					text = sha
					setTextColor(ScreenUi.MUTED)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
					layoutParams =
						LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
							marginStart = ScreenUi.dp(context, 8)
						}
				},
			)
		}
		row.contentDescription =
			("Branch $name" + if (current) ", checked out" else "") + ". Tap to $tapHint."
		return row
	}

	/**
	 * The search field over the branch list. It never redraws the page — every keystroke refills only the rows
	 * under it, caret and all — and the text it holds is [branchQuery], kept across redraws so a refresh does not
	 * clear what was typed. The IME's own action keys dismiss it: filtering is live, so they have nothing to submit.
	 */
	private fun branchSearchField(): EditText =
		ScreenUi.field(context, "Search branches…").apply {
			layoutParams =
				LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
					topMargin = ScreenUi.dp(context, 6)
					bottomMargin = ScreenUi.dp(context, 2)
				}
			setText(branchQuery)
			imeOptions = EditorInfo.IME_ACTION_SEARCH
			setOnEditorActionListener { _, actionId, _ ->
				if (actionId == EditorInfo.IME_ACTION_SEARCH || actionId == EditorInfo.IME_ACTION_DONE) {
					clearFocus()
					// The same manager ShellView shows its keyboard with — the field dismisses its own keyboard,
					// because filtering is live and the action key has nothing to submit.
					val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
					imm?.hideSoftInputFromWindow(windowToken, 0)
					true
				} else {
					false
				}
			}
			addTextChangedListener { editable ->
				branchQuery = editable?.toString().orEmpty()
				lastRepo?.let { fillBranchRows(it) }
			}
		}

	/**
	 * Fill the sheet's row host, filtered by [branchQuery] — in memory, so a keystroke never costs a round trip.
	 * A row that matches narrows the history below to its branch and closes the sheet: the picked branch keeps its
	 * [branchRow] highlight the next time the sheet opens, and the query survives, so narrowing again is a tap,
	 * not a retype.
	 */
	private fun fillBranchRows(outcome: ChangesCommands.Outcome.Repo) {
		val host = branchListHost ?: return
		host.removeAllViews()
		val detached = outcome.branch == "HEAD"
		val needle = branchQuery.trim()
		val matches =
			if (needle.isEmpty()) {
				outcome.branches
			} else {
				outcome.branches.filter { it.name.contains(needle, ignoreCase = true) }
			}
		if (matches.isEmpty()) {
			host.addView(
				noteBody(
					if (needle.isEmpty()) "No branches listed — the first commit will create one."
					else "No branch matches \"$needle\".",
				),
			)
			return
		}
		for (branch in matches) {
			host.addView(
				branchRow(
					name = branch.name,
					sha = branch.shortSha,
					current = !detached && branch.name == outcome.branch,
					selected = historyRef == branch.name,
					tapHint = "show its history",
					onTap = {
						// Close first: the pick redraws the screen behind the sheet, and a sheet left floating
						// over the list it just changed reads as a second problem.
						DetailSheet.dismiss(branchSheet)
						historyRef = branch.name
						load()
					},
				),
			)
		}
	}

	/**
	 * Swap the page for one commit's story: meta, files, patch. The main screen stays behind in [lastRepo], so the
	 * back link redraws it instantly instead of asking the target again — and a failed fetch leaves the list the
	 * user was reading exactly where it was, with the error in the status line above it.
	 */
	private fun openCommit(commit: ChangesCommands.Commit) {
		val runner = commands
		val workspace = target
		val repo = repoRoot
		if (runner == null || workspace == null || repo == null || detailLoading) {
			return
		}
		detailLoading = true
		ScreenUi.setEnabled(refreshButton, false)
		setStatus("Reading commit ${commit.shortSha}…", ScreenUi.MUTED)
		runner.run(
			workspace,
			ChangesCommands.commitScript(workspace, repo, commit.sha),
			CHANGES_TIMEOUT_MS,
		) { output ->
			detailLoading = false
			ScreenUi.setEnabled(refreshButton, true)
			setStatus("", ScreenUi.MUTED)
			if (!output.ok) {
				setStatus(output.detail().ifBlank { "the commit command failed" }, ScreenUi.ERROR)
				return@run
			}
			when (val outcome = ChangesCommands.parseCommitDetail(output.stdout)) {
				is ChangesCommands.DetailOutcome.Found -> showCommitDetail(outcome.detail)
				ChangesCommands.DetailOutcome.BadSha ->
					setStatus("That commit is no longer in this repository — refresh for a newer history.", ScreenUi.ERROR)
				is ChangesCommands.DetailOutcome.Failed -> setStatus(outcome.message, ScreenUi.ERROR)
			}
		}
	}

	/** The commit's whole page: back link, the message and its who/when, the files it touched, then the patch. */
	private fun showCommitDetail(detail: ChangesCommands.CommitDetail) {
		showingCommitDetail = true
		summaryView.visibility = View.GONE
		listContainer.removeAllViews()
		listContainer.addView(ScreenUi.headerAction(context, "← Changes") { showMain() })
		listContainer.addView(
			TextView(context).apply {
				text = detail.subject.ifBlank { "(no subject)" }
				setTextColor(Color.WHITE)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
				typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
				layoutParams =
					LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
						topMargin = ScreenUi.dp(context, 6)
					}
			},
		)
		listContainer.addView(
			TextView(context).apply {
				val who = if (detail.email.isBlank()) detail.author else "${detail.author} ‹${detail.email}›"
				text = "$who · ${absoluteTime(detail.atSeconds)} · ${detail.shortSha}"
				setTextColor(ScreenUi.MUTED)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
				layoutParams =
					LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
						topMargin = ScreenUi.dp(context, 4)
					}
			},
		)
		listContainer.addView(
			ScreenUi.hairline(context).apply {
				layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, ScreenUi.dp(context, 1)).apply {
					topMargin = ScreenUi.dp(context, 10)
				}
			},
		)
		listContainer.addView(sectionHeader("Files in this commit"))
		if (detail.files.isEmpty()) {
			listContainer.addView(noteBody("This commit touched no files."))
		} else {
			for (file in detail.files) {
				listContainer.addView(commitFileRow(file))
			}
		}
		listContainer.addView(sectionHeader("Diff"))
		if (detail.patchTruncated) {
			listContainer.addView(
				noteBody(
					"The patch was cut at ${ChangesCommands.MAX_PATCH_BYTES / 1024} KB — this commit has more " +
						"diff than one answer can carry.",
				),
			)
		}
		val sections = ChangesCommands.splitPatch(detail.patch)
		if (sections.isEmpty()) {
			listContainer.addView(
				noteBody("No textual patch — a merge commit, an empty commit, or changes git will not show as text."),
			)
		} else {
			for (section in sections) {
				listContainer.addView(diffSection(section))
			}
		}
	}

	/** Back from a commit to the list it came from — the answer is still in hand, so no round trip. */
	private fun showMain() {
		showingCommitDetail = false
		val cached = lastRepo
		if (cached == null) {
			load()
		} else {
			renderRepo(cached)
		}
	}

	/** One file the commit touched: the same row the working-tree list wears, opening the file as it is now. */
	private fun commitFileRow(file: ChangesCommands.ChangedFile): View {
		val repo = repoRoot ?: "/"
		val absolute = TargetCommands.joinPath(repo, file.path)
		val entry = FileCommands.FileEntry(file.path.substringAfterLast('/'), 'F', 0)
		return listRow(
			kind = entry.kind,
			name = entry.name,
			path = file.path,
			badges = badgesFor(file),
			description = "${entry.name}, in this commit, tap to open",
		) {
			if (!loading && !detailLoading) {
				// The editor shows the file as it is; the commit's own version of it is a different read, and a
				// tap on this page has always meant "show me the file".
				fire(absolute, entry, emptyList())
			}
		}
	}

	/** One file's slice of the patch: a tappable header, then the diff itself, coloured line by line. */
	private fun diffSection(section: ChangesCommands.PatchSection): View {
		val column =
			LinearLayout(context).apply {
				orientation = VERTICAL
				layoutParams =
					LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
						topMargin = ScreenUi.dp(context, 10)
					}
			}
		val header =
			LinearLayout(context).apply {
				orientation = HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
				isClickable = true
				isFocusable = true
				background = ScreenUi.rowRipple(context)
				setPadding(
					ScreenUi.dp(context, 6),
					ScreenUi.dp(context, 6),
					ScreenUi.dp(context, 6),
					ScreenUi.dp(context, 6),
				)
				setOnClickListener {
					val repo = repoRoot
					if (!loading && !detailLoading && repo != null) {
						val absolute = TargetCommands.joinPath(repo, section.path)
						val entry = FileCommands.FileEntry(section.path.substringAfterLast('/'), 'F', 0)
						fire(absolute, entry, emptyList())
					}
				}
			}
		header.addView(
			TextView(context).apply {
				text = section.path
				setTextColor(ScreenUi.LINK)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
				typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
				maxLines = 2
				ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
				layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f)
			},
		)
		header.addView(
			TextView(context).apply {
				text = "tap to open"
				setTextColor(ScreenUi.MUTED)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
				layoutParams =
					LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
						marginStart = ScreenUi.dp(context, 8)
					}
			},
		)
		column.addView(header)
		column.addView(diffTextView(section.text))
		return column
	}

	/**
	 * The diff as one monospace block on the viewer's code surface, each line tinted by what it is: added green,
	 * removed red, hunk headers link-blue, git's own scaffolding grey. Context lines take the view's soft default —
	 * the colour that carries no meaning is the one left alone.
	 *
	 * The text goes into the builder whole and [diffSpans]' ranges go on after it — the ranges are offsets
	 * into the text, and they only mean anything once the builder holds the same characters. A range set
	 * before its characters are appended is a range beyond the builder's current length, which is how the
	 * first coloured line of a patch once took the app down.
	 */
	private fun diffTextView(text: String): TextView {
		val view =
			TextView(context).apply {
				setTextColor(0xFFC9C9C9.toInt())
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
				typeface = Typeface.MONOSPACE
				setPadding(
					ScreenUi.dp(context, 10),
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 10),
					ScreenUi.dp(context, 8),
				)
				background = ScreenUi.roundedSurface(context, 8, ScreenUi.CODE_SURFACE, 0x00000000)
				layoutParams =
					LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
						topMargin = ScreenUi.dp(context, 2)
					}
			}
		val span = android.text.SpannableStringBuilder(text)
		for (range in diffSpans(text)) {
			val color =
				when (range.kind) {
					DiffLineKind.META -> ScreenUi.MUTED
					DiffLineKind.HUNK -> ScreenUi.LINK
					DiffLineKind.ADD -> ScreenUi.OK
					DiffLineKind.DELETE -> ScreenUi.ERROR
				}
			span.setSpan(
				android.text.style.ForegroundColorSpan(color),
				range.start,
				range.end,
				android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE,
			)
		}
		view.text = span
		return view
	}

	/** How long ago, in the words a history list uses: minutes and hours at first, days within the week, then dates. */
	private fun relativeTime(atSeconds: Long): String {
		val delta = (System.currentTimeMillis() / 1000L - atSeconds).coerceAtLeast(0L)
		return when {
			delta < 90 -> "just now"
			delta < 3600 -> "${delta / 60} min ago"
			delta < 86_400 -> "${delta / 3600} h ago"
			delta < 7 * 86_400 -> "${delta / 86_400} d ago"
			else ->
				java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US)
					.format(java.util.Date(atSeconds * 1000L))
		}
	}

	/** The commit detail's date: the day the relative form falls back to, with the clock attached. */
	private fun absoluteTime(atSeconds: Long): String =
		java.text
			.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.US)
			.format(java.util.Date(atSeconds * 1000L))

	companion object {
		/**
		 * Patience for the changes script: `git status` on a large repository — and especially the no-git fallback's
		 * `find` walk — is the slowest thing these pages ask a target, and over SSH both scale with the tree, not
		 * the round trip. Sixty seconds is a repository too big to list honestly, not a command worth waiting out.
		 */
		private const val CHANGES_TIMEOUT_MS = 60_000L
	}
}

/** What a diff's line is — the viewer colours it by this; the colours themselves stay on the Android side. */
internal enum class DiffLineKind {
	/** Git's own scaffolding: `diff --git`, `index`, `---`/`+++` file headers, rename and binary notes. */
	META,

	/** A `@@` hunk header. */
	HUNK,

	/** An added line. */
	ADD,

	/** A removed line. */
	DELETE,
}

/** A coloured range of a diff's text: [start, end) over the text's own characters, never spanning a newline. */
internal data class DiffSpan(val start: Int, val end: Int, val kind: DiffLineKind)

/**
 * The coloured ranges of a diff's text: added lines green, removed red, hunk headers link-blue, git's own
 * scaffolding grey — context lines carry no colour, because the colour that carries no meaning is the one left
 * alone. Pure and Android-free so the ranges can be tested without a screen: the commit page's diff block
 * appends the text whole and sets these ranges on it, and that order is the contract. The ranges are offsets
 * into `text`; a range set before the builder holds its characters is a range beyond the builder's length,
 * which is an [IndexOutOfBoundsException] rather than a colour — the way the first coloured line of a patch
 * (the `diff --git` header) once took a commit page down.
 *
 * Ranges cover a line's characters and never its newline. The `when` order matters: `+++` and `---` file
 * headers must be read as scaffolding before `+` and `-` get their turn, or every new file's header would be
 * coloured as an addition.
 */
internal fun diffSpans(text: String): List<DiffSpan> {
	val spans = mutableListOf<DiffSpan>()
	var offset = 0
	for (line in text.lines()) {
		val end = (offset + line.length).coerceAtMost(text.length)
		val kind =
			when {
				line.startsWith("+++") ||
					line.startsWith("---") ||
					line.startsWith("diff --git") ||
					line.startsWith("index ") ||
					line.startsWith("new file") ||
					line.startsWith("deleted file") ||
					line.startsWith("Binary files") ||
					line.startsWith("similarity ") ||
					line.startsWith("rename ") ->
					DiffLineKind.META
				line.startsWith("@@") -> DiffLineKind.HUNK
				line.startsWith("+") -> DiffLineKind.ADD
				line.startsWith("-") -> DiffLineKind.DELETE
				else -> null
			}
		if (kind != null && end > offset) {
			spans += DiffSpan(offset, end, kind)
		}
		offset = end
		if (offset < text.length) {
			offset++ // step over the newline that separates this line from the next
		}
	}
	return spans
}