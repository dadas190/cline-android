package ai.cline.host

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity

/**
 * Where commands run: a Linux distro inside this app, or a machine reached over SSH.
 *
 * Two groups of rows, one section header each, because they fail in different ways and the difference is the whole point of
 * the screen. A distro row is about *this phone* — whether a rootfs is on disk and whether this device's ABI has a proot
 * build in the APK — and it can be fixed here, by installing one. An SSH row is about *a machine somewhere else* — whether
 * this phone's key is accepted — and it can only be fixed on that machine or in the connection manager. Grouping them
 * together under one heading would make a dead rootfs and a revoked key look like the same problem.
 *
 * Every row is tappable even when it cannot be chosen: a greyed tile opens a sheet explaining what is missing and what to
 * do about it, because a disabled control with no explanation is the most common way a user ends up reinstalling an app
 * where its text lives. The one-line fact of a blocker is always on screen, and a row a blocker disables opens the same
 * sheet when tapped, so a dead end explains itself instead of merely existing. The action that leaves the screen sits in a
 * sticky footer above the keyboard, because it used to sit below a status line that grew with every warning — which is how
 * "Use this workspace" ended up off-screen on a small phone exactly when something had gone wrong.
 *
 * There is deliberately no third group and no fallback. A workspace whose distro is missing gets no command client at all
 * rather than something that looks like it works; [WorkspaceReadiness] and [ClineHostEngine] are the two places that policy
 * is enforced, and this screen is where the user learns about it.
 */
class WorkspaceSelectorActivity : AppCompatActivity() {

	companion object {
		private const val TAG = "ClineWorkspacePicker"

		/**
		 * A theme flip is in flight.
		 *
		 * Set when the logo gesture toggles [Glitter], consumed by the recreated instance to fire the fireworks. Process
		 * state rather than a field because `recreate()` builds a *new* Activity — the one that noticed the gesture is gone
		 * by the time there is a fresh view tree to draw on — and it cannot travel as an intent extra, since `recreate()`
		 * carries no intent at all.
		 */
		private var celebrateOnCreate = false

		/**
		 * Why this screen was opened when there is something to say: a distro was deleted, the SSH connection behind the
		 * stored workspace was forgotten, the host refused to start it. Shown as the status line so the picker reads as the
		 * answer to a problem rather than a random detour on the way into a chat — [MainActivity] sets it.
		 */
		const val EXTRA_REASON = "ai.cline.host.extra.WORKSPACE_REASON"

		/**
		 * How dim the text of an unavailable row gets.
		 *
		 * Not [ScreenUi.setEnabled]'s whole-view alpha: a greyed tile must stay tappable so it can explain itself, and at
		 * 0.4 the alert glyph and the border dimmed with the words, which is what made the old rows read as a dead app
		 * rather than a step to take.
		 */
		private const val DISABLED_TEXT_ALPHA = 0.55f
	}

	private val store by lazy { WorkspaceStore(this) }
	private val sshStore by lazy { SshConnectionStore(this) }

	/**
	 * The one place distro commands are asked for on this screen.
	 *
	 * Shared with the engine on purpose: it holds a [LocalProotCommandClient] per distro and an SSH connection per saved
	 * host, so what this screen proves works is what the runtime will do later. A screen that rolled its own probe would be
	 * testing something the app never runs.
	 */
	private lateinit var commands: WorkspaceCommands

	/** What is highlighted right now; rebuilt rather than mutated, because the rows change when a distro is installed. */
	private var selection: WorkspaceTarget? = null

	private var connections: List<SshConnection> = emptyList()

	/** Installed distros, read fresh from [DistroStore] on every resume — the manager screen can change them while away. */
	private var distros: List<DistroInfo> = emptyList()

	/**
	 * Per saved connection, whether this phone's key authenticates it. Absent means "not probed yet".
	 *
	 * Dropped on every resume: whether a key still gets in is a live fact, and the reason someone comes back to this screen
	 * is usually that they just changed it — a password entered in the manager, a server switched back on. Holding the old
	 * verdicts is what a re-check button existed for.
	 */
	private var sshHealth: Map<String, ConnectionHealth> = emptyMap()

	/** Why [MainActivity] opened this screen, when there was something to explain. See [restateReason]. */
	private var launchReason: String? = null

	/** The path this screen prefilled, so a probe replaces its own suggestion but never something the user typed. */
	private var lastPrefill: String? = null

	private var working = false

	private lateinit var requirementsContainer: LinearLayout
	private lateinit var optionsContainer: LinearLayout

	/** The line above the confirm button that names what is about to be used: `Alpine · /root/code`. */
	private lateinit var destinationView: TextView

	/** The open detail sheet, if any. Held so [onPause] can dismiss it: a popup whose window goes away throws. */
	private var openSheet: PopupWindow? = null

	/**
	 * Whether a repaint is owed because state changed while a sheet was open.
	 *
	 * A sheet covers the rows it would repaint, so repainting under it is wasted work — and worse, rebuilding the rows
	 * detaches the very view the sheet is anchored to.
	 */
	private var pendingRepaint = false

	/** What [PickerStatus] said on the last repaint; a greyed row looks its explanation up here when tapped. */
	private var issues: List<PickerIssue> = emptyList()

	/** The workspace actually in use, so its row can carry a "Current" pill instead of a paragraph saying the same. */
	private var currentChoice: WorkspaceTarget? = null

	/** The folder that will become the workspace root; null until chosen or suggested. */
	private var selectedRoot: String? = null

	private lateinit var rootButton: LinearLayout
	private lateinit var rootPathView: TextView
	private lateinit var statusView: TextView
	private lateinit var useButton: Button
	private lateinit var logoView: ImageView

	/** The presses so far in this run; a gap longer than [Glitter.TAP_WINDOW_MS] starts a new one. */
	private val logoTaps = ConsecutiveTaps()

	private val folderBrowser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
		val picked = result.data?.getStringExtra(FolderPickerActivity.EXTRA_PATH)?.trim()?.trimEnd('/')
		if (result.resultCode == RESULT_OK && !picked.isNullOrBlank()) {
			selectedRoot = picked
			lastPrefill = null
			updateRootRow()
			setStatus("", ScreenUi.MUTED)
		}
	}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commands = WorkspaceCommands(this)
		setContentView(buildView())
		installBackNavigation()
		attachGlitter()
		launchReason = intent.getStringExtra(EXTRA_REASON)
		refresh()
	}

	/**
	 * Re-read on every visit: a distro installed or a host saved in the manager screens must be pickable the moment the
	 * user comes back, and a distro removed elsewhere must disappear from here.
	 *
	 * This used to be a package broadcast plus a two-second poll, because the thing being watched lived in another app.
	 * Both distros and SSH connections now live in this app's own storage, so a resume is the only signal needed — there is
	 * no background process that can change them behind this screen's back.
	 */
	override fun onResume() {
		super.onResume()
		connections = sshStore.all()
		distros = DistroStore(this).installed()
		currentChoice = store.active()?.let { choiceOf(it) }
		sshHealth = emptyMap()
		// Keep a choice that still exists; otherwise open on the best thing available, and on nothing at all when there is
		// nothing. Picking for the user here would silently answer "where should Cline work?" before they asked.
		if (selection?.let { targetReady(it) } != true) {
			selection = currentChoice?.takeIf { targetReady(it) } ?: firstAvailable()
		}
		refresh()
		selection?.let { prefillPath(it) }
		// Last, so a probe that has its own thing to say wins: [restateReason] only fills a blank status line, and the
		// blocker a fresh probe found is better news than the sentence this screen was opened with.
		restateReason()
		probeConnections(0)
	}

	/** Stop the sheet; nothing here reacts to the outside world while paused. */
	override fun onPause() {
		super.onPause()
		// A popup whose window goes away does not vanish quietly, it throws; and a sheet left anchored to a detached chip
		// would point at nothing when the user comes back. Whatever changed while it was open repaints on its own dismiss
		// callback, via [pendingRepaint].
		DetailSheet.dismiss(openSheet)
	}

	override fun onDestroy() {
		if (::commands.isInitialized) {
			commands.dispose()
		}
		super.onDestroy()
	}
	private fun buildView(): View {
		val context = this
		val column = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(
				ScreenUi.dp(context, 20),
				ScreenUi.dp(context, 16),
				ScreenUi.dp(context, 20),
				ScreenUi.dp(context, 24),
			)
		}

		// Mark and heading share one line. A centred 84dp logo over a two-line lede spent the top third of every phone screen
		// on branding, and this is a screen people return to rather than arrive at for the first time.
		val title = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
		}
		// The mark doubles as Sparkle mode's switch (see [onLogoTapped]), so its touch target is a finger rather than a
		// glyph: 40dp of view around a 30dp picture, centred by padding instead of by another wrapper layout. Ten presses
		// on a 30dp square is the kind of thing people miss, and a missed gesture is an easter egg that does not exist.
		title.addView(
			ImageView(context).apply {
				setImageResource(R.drawable.cline_logo)
				contentDescription = "Cline"
				scaleType = ImageView.ScaleType.CENTER_INSIDE
				isClickable = true
				isFocusable = true
				logoView = this
				setOnClickListener { onLogoTapped() }
				layoutParams = LinearLayout.LayoutParams(ScreenUi.dp(context, 40), ScreenUi.dp(context, 40))
			},
		)
		title.addView(
			TextView(context).apply {
				text = "Where do you want to work?"
				setTextColor(Color.WHITE)
				setTypeface(typeface, android.graphics.Typeface.BOLD)
				setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 19f)
				setPadding(ScreenUi.dp(context, 10), 0, 0, 0)
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		title.addView(
			ScreenUi.iconButton(
				context,
				R.drawable.ic_info,
				"How workspaces work",
				tint = ScreenUi.MUTED,
				glyphDp = 18,
				targetDp = 38,
			) { anchor ->
				DetailSheet.show(
					anchor = anchor,
					title = "Two ways to work",
					body =
						"Cline reads files, runs git and executes commands in one place at a time — either a Linux distro " +
							"installed inside this app, or a machine you reach over SSH.\n\nConversations, settings and " +
							"history stay the same whichever you pick; only where commands run changes. The workspace in use " +
							"is marked on its row.",
					tone = ScreenUi.MUTED,
				)
			},
		)
		column.addView(title)

		optionsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(optionsContainer)

		// Where an unmet requirement is named — below the options, because it belongs to one group (this phone) and putting
		// it on top made the whole screen look switched off when only part of it was. One line each; the rest is a tap away.
		requirementsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(requirementsContainer)

		column.addView(
			sectionHeader(
				label = "Project folder",
				infoBody =
					"Where commands start. Tap to browse the target and pick a folder; Cline creates it if it is not there " +
						"yet.\n\nEach workspace keeps its own folder: a distro path is not a remote one, so choosing a " +
						"different machine starts you on a fresh suggestion.",
			),
		)
		rootButton = browseButton(context)
		column.addView(rootButton)

		statusView = ScreenUi.body(context, "").apply { setPadding(0, ScreenUi.dp(context, 14), 0, 0) }
		column.addView(statusView)

		val scroll = ScrollView(context).apply {
			addView(column)
			isVerticalScrollBarEnabled = true
			layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
		}

		// The action that ends this screen sits outside the scroll. It used to live under a status line that grew with every
		// warning, so on a small phone the button fell off the bottom exactly when something had gone wrong and needed
		// confirming — and the summary above it answers "which folder am I about to use?" without scrolling back up.
		val footer = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(
				ScreenUi.dp(context, 20),
				ScreenUi.dp(context, 10),
				ScreenUi.dp(context, 20),
				ScreenUi.dp(context, 14),
			)
		}
		destinationView = ScreenUi.body(context, "").apply {
			maxLines = 1
			ellipsize = android.text.TextUtils.TruncateAt.START
			setPadding(0, 0, 0, ScreenUi.dp(context, 8))
		}
		footer.addView(destinationView)
		useButton = ScreenUi.primaryButton(context, "Use this workspace") { confirm() }
		footer.addView(useButton)

		return LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setBackgroundColor(ScreenUi.SURFACE)
			addView(scroll)
			addView(ScreenUi.hairline(context))
			addView(footer)
		}
	}
	/**
	 * Rebuild the chips and the option list. Cheap, and it keeps rows, glyphs, footer and notes from drifting apart.
	 *
	 * Deferred while a detail sheet is open — see [pendingRepaint] — because rebuilding the rows detaches the very view the
	 * sheet is anchored to, and a sheet that points at nothing is worse than a stale row.
	 */
	private fun renderOptions() {
		if (openSheet?.isShowing == true) {
			pendingRepaint = true
			return
		}
		pendingRepaint = false
		val context = this
		renderRequirements()
		optionsContainer.removeAllViews()
		// Browsing and "prepare the folder" both run a command on the chosen target, so the folder control follows that
		// row's state rather than whether this phone can run a distro at all: a remote row is usable with no rootfs on disk.
		ScreenUi.setEnabled(rootButton, selection?.let { targetReady(it) } == true)

		/*
		 * Remote first. It is the one option that installs nothing — this app connects, authorizes its own key and runs the
		 * command — so leading with it means a fresh device shows a working path instead of an install checklist.
		 */
		optionsContainer.addView(
			sectionHeader(
				label = "Remote machine over SSH",
				action = ScreenUi.headerAction(context, if (connections.isEmpty()) "+ Add" else "Manage") {
					startActivity(Intent(context, SshConnectionsActivity::class.java))
				},
				infoBody =
					"Cline connects this itself: it makes the phone a key, signs in with the host's password once, and uses " +
						"that key from then on.\n\nNothing has to be installed on the phone for this route.",
			),
		)
		if (connections.isEmpty()) {
			optionsContainer.addView(emptyRow("Nothing saved yet. Add a host and its password once."))
		} else {
			for (connection in connections) {
				val health = sshHealth[connection.id] ?: ConnectionHealth.UNKNOWN
				optionsContainer.addView(
					optionTile(
						choice = WorkspaceTarget.Connection(connection),
						title = connection.name,
						subtitle = connection.destination(),
						icon = R.drawable.ic_server,
						// Only a server that actually said no takes the option away. A probe that never ran (the screen left
						// mid-flight) leaves the row selectable: greying out a working connection on a missed answer is worse
						// than letting one command fail and say why. The verdict itself is a glyph — tapping the row opens the
						// sheet that says what to do about it, so a dead end is never silent.
						enabled = health != ConnectionHealth.BROKEN,
						detailIdPrefix = "ssh-key:",
						trailing = when (health) {
							ConnectionHealth.WORKING ->
								ScreenUi.statusIcon(context, R.drawable.ic_check, ScreenUi.OK, "Signed in with this phone's key")
							ConnectionHealth.CHECKING -> ScreenUi.spinner(context)
							ConnectionHealth.BROKEN ->
								ScreenUi.statusIcon(
									context,
									R.drawable.ic_alert,
									ScreenUi.ERROR,
									"This phone's key is not authorized",
								)
							ConnectionHealth.UNKNOWN -> null
						},
					),
				)
			}
		}

		/*
		 * This phone, as a list of distros rather than a list of ways to work. There is no Termux row any more: commands
		 * run inside these rootfs directly, so the group is exactly what is installed plus the way to install more.
		 */
		optionsContainer.addView(
			sectionHeader(
				label = "Linux distro on this phone",
				infoBody =
					"A distro is a small Linux system Cline downloads into its own storage and runs commands inside with " +
						"proot — it is where `node`, `git` and a package manager live for phone workspaces.\n\nNothing is " +
						"installed on the phone outside this app, and no permission is needed to run a command.",
			),
		)
		if (distros.isEmpty()) {
			optionsContainer.addView(emptyRow("Nothing installed yet."))
		} else {
			for (distro in distros) {
				val choice = WorkspaceTarget.Distro(distro.name)
				val enabled = targetReady(choice)
				optionsContainer.addView(
					optionTile(
						choice = choice,
						title = distro.name,
						subtitle = distro.meta.source.ifBlank { "Linux user-space inside Cline" },
						icon = R.drawable.ic_terminal,
						enabled = enabled,
						detailIdPrefix = distroBlocker(distro),
						trailing = if (enabled) {
							null
						} else {
							ScreenUi.statusIcon(context, R.drawable.ic_alert, ScreenUi.ERROR, blockerTitle(distroBlocker(distro)))
						},
					),
				)
			}
		}
		optionsContainer.addView(
			ScreenUi.linkButton(context, if (distros.isEmpty()) "+ Install a distro" else "+ Manage Linux distros") {
				startActivity(Intent(context, DistroManagerActivity::class.java))
			},
		)

		updateFooter()
	}
	/**
	 * One selectable option as a tile: kind glyph, name, one line of substance, status mark on the right.
	 *
	 * A greyed tile keeps its place in the list rather than disappearing — an option that vanishes reads as a bug, while one
	 * that stays explains itself. Two things changed from the radio row this replaces:
	 *
	 *  - The tile is never Android-disabled. It has to keep receiving taps so a dead end can open its own explanation, which
	 *    means dimming applies to the text column only: a full-strength alert glyph inside a plain border still reads as
	 *    *"there is a reason here"*, whereas 40%-alpha everything did not.
	 *  - The reason is not printed inside the row. With several distro rows and one blocker, an inline hint said the same
	 *    sentence once per row and pushed the SSH options off the first screen. The glyph carries the verdict at a glance,
	 *    and [detailIdPrefix] names the chip whose sheet explains it.
	 */
	private fun optionTile(
		choice: WorkspaceTarget,
		title: String,
		subtitle: String,
		icon: Int,
		enabled: Boolean = true,
		detailIdPrefix: String? = null,
		trailing: View? = null,
	): View {
		val context = this
		val tile = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			isClickable = true
			isFocusable = true
			background = ScreenUi.tileBackground(context, choice == selection)
			setPadding(
				ScreenUi.dp(context, 14),
				ScreenUi.dp(context, 12),
				ScreenUi.dp(context, 10),
				ScreenUi.dp(context, 12),
			)
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply { topMargin = ScreenUi.dp(context, 8) }
			setOnClickListener {
				if (enabled) {
					select(choice)
				} else {
					openDetailFor(this, detailIdPrefix)
				}
			}
		}
		tile.addView(ScreenUi.statusIcon(context, icon, if (enabled) ScreenUi.LINK else ScreenUi.MUTED, "", sizeDp = 22))

		val text = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(ScreenUi.dp(context, 12), 0, ScreenUi.dp(context, 6), 0)
			alpha = if (enabled) 1f else DISABLED_TEXT_ALPHA
		}
		val headline = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
		}
		headline.addView(
			ScreenUi.body(context, title).apply {
				setTextColor(Color.WHITE)
				setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 16f)
			},
		)
		if (currentChoice == choice) {
			headline.addView(currentPill(context))
		}
		text.addView(headline)
		text.addView(
			ScreenUi.body(context, subtitle).apply {
				maxLines = 2
				ellipsize = android.text.TextUtils.TruncateAt.END
			},
		)
		tile.addView(text, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
		trailing?.let { tile.addView(it) }
		// The whole row spoken as one thing: the pill and the glyphs are decoration next to this sentence, because a
		// screen-reader user should not have to assemble "alpine", "Current", "Linux user-space inside Cline" from three
		// stops into the single fact a sighted read gives in a glance.
		tile.contentDescription =
			listOfNotNull(
				title.takeIf { it.isNotBlank() },
				subtitle.takeIf { it.isNotBlank() },
				"current workspace".takeIf { currentChoice == choice },
				"not available".takeIf { !enabled },
			).joinToString(", ")
		return tile
	}

	/**
	 * A group label with room for a trailing spinner and an action, plus an optional info glyph.
	 *
	 * The old layout was label, then a sentence of prose, then the rows — three lines before anything tappable in every
	 * group, twice over. Here the sentence lives behind the glyph and the group's own action (*+ Add*, *Manage*) shares the
	 * label line, so what someone came to look at is what they see first.
	 */
	private fun sectionHeader(
		label: String,
		action: View? = null,
		trailing: View? = null,
		infoBody: String? = null,
	): View {
		val context = this
		val header = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			setPadding(0, ScreenUi.dp(context, 22), 0, ScreenUi.dp(context, 2))
		}
		header.addView(
			TextView(context).apply {
				text = label
				setTextColor(Color.WHITE)
				setTypeface(typeface, android.graphics.Typeface.BOLD)
				setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 14f)
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		if (infoBody != null) {
			header.addView(
				ScreenUi.iconButton(
					context,
					R.drawable.ic_info,
					"How $label works",
					tint = ScreenUi.MUTED,
					glyphDp = 16,
					targetDp = 34,
				) { anchor -> DetailSheet.show(anchor, title = label, body = infoBody, tone = ScreenUi.MUTED) },
			)
		}
		trailing?.let { header.addView(it) }
		action?.let { header.addView(it) }
		return header
	}
	/** One muted line for a group with nothing in it: the empty state, without the paragraph that used to follow it. */
	private fun emptyRow(text: String): View {
		val context = this
		return ScreenUi.body(context, text).apply {
			setPadding(ScreenUi.dp(context, 4), ScreenUi.dp(context, 8), 0, 0)
		}
	}

	/**
	 * The marker on the row in use right now.
	 *
	 * This used to be a line of prose somewhere above the list, true of exactly one row and readable as chrome. On the row
	 * itself it answers the question this screen actually poses — *which one am I on?* — for the price of eleven sp of type.
	 */
	private fun currentPill(context: Context): TextView =
		TextView(context).apply {
			text = "Current"
			setTextColor(ScreenUi.OK)
			setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 11f)
			setTypeface(typeface, android.graphics.Typeface.BOLD)
			gravity = Gravity.CENTER
			background = ScreenUi.roundedSurface(context, 999, 0x00000000, ScreenUi.OK)
			setPadding(ScreenUi.dp(context, 8), 0, ScreenUi.dp(context, 8), 0)
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.WRAP_CONTENT,
				ScreenUi.dp(context, 18),
			).apply { leftMargin = ScreenUi.dp(context, 8) }
		}

	/**
	 * The chips under the options: one per unmet requirement, blockers first.
	 *
	 * Which states earn a chip at all is [PickerStatus]'s decision — including the ones that earn none, where the empty
	 * group's own "+ Install a distro" link is the whole message. That rule lives there so it can be tested; this turns the
	 * list into pills and wires each one to its sheet.
	 *
	 * Both inputs are synchronous: the ABI and the rootfs list are read from disk, and a broken host is only broken once
	 * [probeConnections] has an answer. There is no "still looking" state to render, which is why this needs no spinner of
	 * its own the way the old phone probe did.
	 */
	private fun renderRequirements() {
		val context = this
		requirementsContainer.removeAllViews()
		issues = PickerStatus.issues(
			prootSupported = ProotRuntime.deviceAbi() != null,
			distroCount = distros.size,
			brokenHosts = connections.filter { sshHealth[it.id] == ConnectionHealth.BROKEN }.map { it.destination() },
		)
		for (issue in issues) {
			requirementsContainer.addView(
				ScreenUi.issueChip(context, issueGlyph(issue), issueColor(issue), issue.summary) { anchor ->
					showIssueSheet(anchor, issue)
				},
			)
		}
	}

	/** Red for something that stops phone work, muted for one option being short of something: the two card tiers, kept. */
	private fun issueColor(issue: PickerIssue): Int =
		if (issue.tone == IssueTone.BLOCKER) ScreenUi.ERROR else ScreenUi.MUTED

	private fun issueGlyph(issue: PickerIssue): Int =
		if (issue.tone == IssueTone.BLOCKER) R.drawable.ic_alert else R.drawable.ic_info
	/**
	 * Open the sheet behind a chip — or behind a row that a blocker switched off.
	 *
	 * [idPrefix] is how a greyed tile finds its explanation: `distro:` for anything in the phone group, `ssh-key:` for a
	 * connection whose key was refused. When no chip matches there is nothing to explain — the row is greyed for a reason
	 * this screen has no wording for — so the status line says that instead of opening an empty sheet.
	 */
	private fun openDetailFor(anchor: View, idPrefix: String?) {
		val issue = idPrefix?.let { prefix -> issues.firstOrNull { it.id.startsWith(prefix) } }
		if (issue == null) {
			setStatus(blockedHint(), ScreenUi.MUTED)
			return
		}
		showIssueSheet(anchor, issue)
	}

	/**
	 * Which chip explains this distro being unusable, or null when it is usable.
	 *
	 * An ABI with no proot build in the APK greys out *every* row and is explained by one chip, so all of them point at
	 * that chip rather than each claiming a different reason. A rootfs deleted on disk — which [DistroStore.installed] can
	 * still list, since it reads the index and not the files — points at the "nothing installed" notice instead.
	 */
	private fun distroBlocker(distro: DistroInfo): String? = when {
		ProotRuntime.deviceAbi() == null -> "proot:abi"
		!commands.ready(WorkspaceTarget.Distro(distro.name)) -> "distro:none"
		else -> null
	}

	/** The sheet's title for a chip id, which is what a greyed row's glyph says out loud. */
	private fun blockerTitle(idPrefix: String?): String =
		issues.firstOrNull { issue -> idPrefix != null && issue.id.startsWith(idPrefix) }?.title
			?: "Not available on this phone"

	/**
	 * Show one issue in full: its sentence and the buttons that fix it.
	 *
	 * The window is tracked rather than fired and forgotten — [onPause] has to close it, and [renderOptions] defers itself
	 * while it is open (see [pendingRepaint]). Dismissing flushes whatever changed in the meantime, so a sheet that was
	 * open through an install shows the truth the moment it is closed and reopened.
	 */
	private fun showIssueSheet(anchor: View, issue: PickerIssue) {
		openSheet?.takeIf { it.isShowing }?.dismiss()
		openSheet = DetailSheet.show(
			anchor = anchor,
			title = issue.title,
			body = issue.body,
			icon = issueGlyph(issue),
			tone = issueColor(issue),
			actions = issue.fixes.map { fix -> SheetAction(fix.label) { applyFix(fix) } },
			onDismiss = {
				openSheet = null
				if (pendingRepaint) {
					pendingRepaint = false
					renderOptions()
				}
			},
		)
	}

	/**
	 * Do what a detail sheet's button asked — each one opens the screen that can actually fix the thing it names.
	 *
	 * There is nothing to tap to make this screen look again: coming back re-reads both lists ([onResume]), and a distro
	 * installed or a connection saved in those screens is exactly what changes this one. So no button re-checks anything.
	 */
	private fun applyFix(fix: Fix) {
		when (fix) {
			Fix.OPEN_DISTRO_MANAGER -> startActivity(Intent(this, DistroManagerActivity::class.java))
			Fix.OPEN_SSH_MANAGER -> startActivity(Intent(this, SshConnectionsActivity::class.java))
		}
	}

	/** The short reason shown in the status line when an action is refused; the fix's buttons live in the chip's sheet. */
	private fun blockedHint(): String = when {
		selection == null -> "Nothing can run yet — install a distro or save an SSH connection, then choose one."
		!targetReady(selection) -> "That option is not available on this phone yet. Tap its row to see what is missing."
		else -> "Wait for the check that is already running to finish."
	}

	private fun select(choice: WorkspaceTarget) {
		if (choice == selection) {
			return
		}
		selection = choice
		// A folder browsed on another target means nothing here — a distro path is not a remote path — so drop it and let
		// the new target suggest its own.
		if (lastPrefill == null) {
			selectedRoot = null
			updateRootRow()
		}
		renderOptions()
		prefillPath(choice)
	}

	/**
	 * Whether the row behind [choice] could run a command — the only gate this screen applies to its own controls.
	 *
	 * A saved connection needs nothing from this phone: [NativeSsh] holds its own key and opens its own socket, so a device
	 * with no rootfs at all can still browse a remote folder, create the project and confirm the workspace. A distro waits
	 * on both its files and a proot build for this ABI, which is the same question [WorkspaceCommands.ready] asks the
	 * engine — deliberately the same code path, so a row that looks usable here is usable at runtime.
	 */
	private fun targetReady(choice: WorkspaceTarget?): Boolean = when (choice) {
		null -> false
		is WorkspaceTarget.Connection -> sshHealth[choice.connection.id] != ConnectionHealth.BROKEN
		is WorkspaceTarget.Distro -> commands.ready(choice)
	}

	/** Whether the row currently chosen can be acted on. Deliberately about the *choice*, not about this phone. */
	private val readyToChoose: Boolean get() = targetReady(selection)

	/** What to open on when nothing has been chosen: a distro that can run, failing that the first saved connection. */
	private fun firstAvailable(): WorkspaceTarget? =
		distros.firstOrNull { commands.ready(WorkspaceTarget.Distro(it.name)) }?.let { WorkspaceTarget.Distro(it.name) }
			?: connections.firstOrNull()?.let { WorkspaceTarget.Connection(it) }
	/** Refuse an action the current choice cannot support, naming the gate that is shut instead of failing silently. */
	private fun guardBlocked(): Boolean {
		if (readyToChoose) {
			return false
		}
		setStatus(selectionProblem() ?: blockedHint(), ScreenUi.ERROR)
		return true
	}

	/**
	 * Why the currently selected row cannot be used, or null when it can.
	 *
	 * Only SSH has a per-row failure that outlives the screen's own reading of the world — a distro row is greyed by the
	 * same facts [WorkspaceCommands.ready] uses — but this is written as a `when` so the next one (a distro whose login
	 * fails, say) lands here rather than in a second place that decides whether [confirm] may run.
	 */
	private fun selectionProblem(): String? =
		when (val choice = selection) {
			null -> "Choose a workspace first: install a distro or save an SSH connection, then pick one."
			is WorkspaceTarget.Connection ->
				if (sshHealth[choice.connection.id] == ConnectionHealth.BROKEN) {
					"${choice.connection.destination()} does not accept this phone's key. Authorize it under “Manage SSH " +
						"connections”, or choose another workspace."
				} else {
					null
				}
			is WorkspaceTarget.Distro -> if (readyToChoose) null else blockedHint()
		}

	private fun beginWork(message: String) {
		working = true
		updateFooter()
		setStatus(message, ScreenUi.MUTED)
	}

	private fun endWork() {
		working = false
		updateFooter()
	}

	/** Re-read everything the screen shows. Cheap, and it keeps rows, chips, glyphs and footer from drifting apart. */
	private fun refresh() {
		renderOptions()
	}

	/**
	 * The sticky footer: what is about to be used, and whether it can be used yet.
	 *
	 * The summary exists because the folder row scrolls away above the fold on a phone with two distros and a chip, while
	 * the button that commits that folder stays fixed at the bottom — without it, confirming means trusting something you
	 * cannot currently see. It ellipsises from the front for the same reason the path does: the tail is the part worth
	 * checking.
	 */
	private fun updateFooter() {
		if (!::useButton.isInitialized) {
			return
		}
		useButton.isEnabled = !working && readyToChoose && !selectedRoot.isNullOrBlank()
		val root = selectedRoot.orEmpty().trim().trimEnd('/')
		destinationView.text = if (root.isEmpty()) label(selection) else "${label(selection)} · $root"
		destinationView.setTextColor(ScreenUi.MUTED)
	}
	private fun confirm() {
		if (working) {
			setStatus("Wait for the check that is already running to finish.", ScreenUi.MUTED)
			return
		}
		val choice = selection
		if (choice == null) {
			setStatus(selectionProblem().orEmpty(), ScreenUi.ERROR)
			return
		}
		if (guardBlocked()) {
			return
		}
		// The row can have been switched off since it was chosen — a distro deleted in the manager, a key revoked on the
		// server — while this screen still shows it selected. Saving it anyway would boot a workspace whose every command
		// fails, which is exactly what the greyed-out row exists to prevent.
		selectionProblem()?.let { problem ->
			setStatus(problem, ScreenUi.ERROR)
			return
		}
		val root = selectedRoot.orEmpty().trim().trimEnd('/')
		if (root.isEmpty()) {
			setStatus("Choose a folder for this workspace first.", ScreenUi.ERROR)
			return
		}
		val profile = profileFor(choice, root)
		profile.problem()?.let { problem ->
			setStatus(problem, ScreenUi.ERROR)
			return
		}
		// Creating the folder here is what turns "picked a path" into a choice checked end to end: it goes through the same
		// transport the runtime will use (`TargetCommands.ensureFolder`), over ssh or inside the distro. A missing directory
		// would otherwise surface later as exit 68 on every tool call.
		beginWork("Preparing $root on ${label(choice)}…")
		commands.run(choice, TargetCommands.ensureFolder(choice, root)) { output ->
			endWork()
			if (!output.ok) {
				setStatus(
					"$root is not usable on ${label(choice)}: " +
						output.detail().ifBlank { "the command exited with ${output.exitCode}" },
					ScreenUi.ERROR,
				)
				return@run
			}
			store.saveActive(profile)
			setResult(RESULT_OK)
			finish()
		}
	}

	/** The profile each row stands for, once a folder has been chosen on it. */
	private fun profileFor(choice: WorkspaceTarget, root: String): WorkspaceProfile =
		when (choice) {
			is WorkspaceTarget.Distro ->
				WorkspaceProfile(
					id = "workspace-proot-${choice.name}",
					name = choice.name,
					kind = WorkspaceKind.PROOT,
					workspaceRoot = root,
					prootDistro = choice.name,
				)
			is WorkspaceTarget.Connection ->
				WorkspaceProfile(
					// The connection id rides along so [MainActivity] can notice the connection was forgotten and ask for
					// another one, rather than booting a workspace with no key to authenticate with.
					id = "workspace-ssh-${choice.connection.id}",
					name = choice.connection.name,
					kind = WorkspaceKind.SSH,
					workspaceRoot = root,
					sshConnectionId = choice.connection.id,
					sshHost = choice.connection.host,
					sshPort = choice.connection.port,
					sshUser = choice.connection.user,
				)
		}

	/**
	 * The stored profile mapped back to a row, so the picker opens on the workspace actually in use.
	 *
	 * Null when the row it named is gone: a distro deleted in the manager, a connection forgotten. That is the case this
	 * screen exists to explain, so it stays null and [onResume] picks something available instead of pretending the old
	 * workspace is still there.
	 */
	private fun choiceOf(profile: WorkspaceProfile): WorkspaceTarget? =
		when (profile.kind) {
			WorkspaceKind.PROOT ->
				profile.prootDistro?.let { name ->
					distros.firstOrNull { it.name == name }?.let { WorkspaceTarget.Distro(it.name) }
				}
			WorkspaceKind.SSH ->
				profile.sshConnectionId
					?.let { id -> connections.firstOrNull { it.id == id }?.let { WorkspaceTarget.Connection(it) } }
		}

	/** The name a row is known by, in the footer and in every message about it. */
	private fun label(choice: WorkspaceTarget?): String =
		choice?.let { TargetCommands.label(it) } ?: "No workspace chosen"
	/**
	 * Ask each saved SSH connection, in turn, whether this phone's key gets in.
	 *
	 * Sequential so one switched-off box does not make three others wait behind it, and background because a dead host
	 * spends its whole connect timeout saying so: rows repaint as answers arrive rather than the screen waiting on the
	 * slowest one. Nothing here needs anything installed on the phone — [NativeSsh] opens its own socket — which is why the
	 * check runs on a device with no distro at all.
	 */
	private fun probeConnections(index: Int) {
		if (working) {
			return
		}
		val pending = connections.drop(index).firstOrNull { sshHealth[it.id] == null } ?: return
		sshHealth = sshHealth + (pending.id to ConnectionHealth.CHECKING)
		renderOptions()
		commands.checkConnection(pending) { ok, detail ->
			sshHealth = when {
				ok -> sshHealth + (pending.id to ConnectionHealth.WORKING)
				// A box that is asleep, unplugged or on the wrong port says nothing about the key. Put the row back to
				// unprobed rather than telling someone to authorize a key the server never saw.
				NativeSsh.unreachableReason(detail) != null -> sshHealth - pending.id
				else -> sshHealth + (pending.id to ConnectionHealth.BROKEN)
			}
			renderOptions()
			probeConnections(connections.indexOf(pending) + 1)
		}
	}

	/**
	 * Suggest a folder that exists where the target is, rather than guessing one. The guest home inside a distro and the
	 * remote home over SSH are both places this app cannot know, and a path that does not exist would make every tool call
	 * fail with "cannot enter workspace" — an error that reads like a broken agent, not a wrong setting.
	 */
	private fun prefillPath(choice: WorkspaceTarget) {
		if (guardBlocked()) {
			return
		}
		beginWork("Asking ${label(choice)} where its home directory is…")
		commands.run(choice, TargetCommands.homeProbe(choice)) { output ->
			endWork()
			val home = output.stdout.trim().lines().lastOrNull { it.startsWith("/") }
			if (output.ok && home != null) {
				setStatus("", ScreenUi.MUTED)
				setPrefill(if (home == "/") "/cline-workspace" else home.trimEnd('/') + "/cline-workspace")
			} else {
				// Two different failures wear the same face here: the target never answered, and it answered without a path
				// to be found. They call for different things from the user, and when the command says nothing at all the
				// exit code is the only clue there is.
				val why = output.detail().ifBlank { "the command exited ${output.exitCode ?: "?"} without any output" }
				setStatus(
					"${label(choice)} did not report a folder ($why). Tap the folder row to browse anyway, or type a path.",
					ScreenUi.ERROR,
				)
			}
			// The connection checks pause while this runs ([probeConnections] will not start a probe on top of an action
			// the user took); pick the chain back up now that it is over.
			probeConnections(0)
		}
	}

	/** Replace the suggestion only while nothing has been chosen — never over a browsed or typed path. */
	private fun setPrefill(path: String) {
		if (selectedRoot == null || selectedRoot == lastPrefill) {
			selectedRoot = path
			lastPrefill = path
			updateRootRow()
		}
	}

	/** The folder the browse button names, muted until someone has picked one. */
	private fun updateRootRow() {
		val root = selectedRoot
		rootPathView.text = if (root.isNullOrBlank()) "Choose a folder" else root
		rootPathView.setTextColor(if (root.isNullOrBlank()) ScreenUi.MUTED else Color.WHITE)
	}
	/**
	 * The project folder as a control rather than a line of text: folder glyph, path, and the word *Browse* with a chevron.
	 *
	 * A path with a chevron on the end read as part of the paragraph above it, and this is the only way onto a filesystem
	 * the app cannot reach any other way (see [FolderPickerActivity]) — so it borrows the shape of a button: outlined,
	 * lifted off the surface, rippled to its own corners. The path ellipsises from the front, because the tail is the part
	 * worth checking.
	 */
	private fun browseButton(context: Context): LinearLayout {
		val path = TextView(context).apply {
			setTextColor(ScreenUi.MUTED)
			setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 16f)
			maxLines = 1
			ellipsize = android.text.TextUtils.TruncateAt.START
			layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
		}
		rootPathView = path
		return LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			isClickable = true
			isFocusable = true
			background = ScreenUi.boxedSurface(context)
			setPadding(
				ScreenUi.dp(context, 14),
				ScreenUi.dp(context, 13),
				ScreenUi.dp(context, 8),
				ScreenUi.dp(context, 13),
			)
			layoutParams =
				LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
			addView(ScreenUi.statusIcon(context, R.drawable.ic_folder, ScreenUi.LINK, "", sizeDp = 20))
			// Added straight into the row: a weight only stretches along a LinearLayout's own axis, so giving this
			// `width = 0, weight = 1f` inside a nested *vertical* column made it zero pixels wide and the path vanished.
			addView(path, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
				leftMargin = ScreenUi.dp(context, 12)
				rightMargin = ScreenUi.dp(context, 6)
			})
			addView(
				TextView(context).apply {
					text = "Browse"
					setTextColor(ScreenUi.LINK)
					setTypeface(typeface, android.graphics.Typeface.BOLD)
					setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 15f)
					setPadding(ScreenUi.dp(context, 4), 0, 0, 0)
				},
			)
			addView(ScreenUi.statusIcon(context, R.drawable.ic_chevron_right, ScreenUi.LINK, "", sizeDp = 18))
			contentDescription = "Project folder"
			setOnClickListener { browseForFolder() }
		}
	}

	/**
	 * Open the browser on the folder currently named.
	 *
	 * The suggestion (`<home>/cline-workspace`) usually does not exist yet — [confirm] is what creates it — so the browser
	 * walks up to the nearest directory that does rather than opening on an error, and the user still lands one level from
	 * where they meant to work.
	 */
	private fun browseForFolder() {
		if (guardBlocked()) {
			return
		}
		val choice = selection ?: return
		folderBrowser.launch(FolderPickerActivity.intent(this, choice, selectedRoot))
	}

	/**
	 * Back ends Cline.
	 *
	 * This screen is the outermost level of the app's back stack: [MainActivity] routes a Back press here once the chat's
	 * full-screen views and the conversation have been left, and it opens here first when no workspace has been chosen.
	 * Nothing lies behind it that a user could go back to — with no active workspace `MainActivity` never starts an engine,
	 * and with one that failed to boot, every command would be refused — so the press closes the task rather than finishing
	 * this Activity and dropping the user onto a page with nothing running behind it. How that close is issued depends on
	 * whether this screen happens to be the task's root, which the callback below explains.
	 */
	private fun installBackNavigation() {
		onBackPressedDispatcher.addCallback(
			this,
			object : OnBackPressedCallback(true) {
				override fun handleOnBackPressed() {
					if (isTaskRoot) {
						// Opened straight from a shell — `android:exported` makes that a supported way to recover a device
						// with a workspace that will not boot. This screen is the whole task, so ending it ends Cline.
						Log.i(TAG, "System Back in the picker, and it is the task root: closing Cline")
						finishAndRemoveTask()
						return
					}
					// `finishAndRemoveTask` only removes a task when called on its root; from here it would finish this
					// screen and drop back onto the chat. Hand the close to [MainActivity], which is that root: `singleTask`
					// plus CLEAR_TOP brings it forward, finishing this screen, and delivers the request to `onNewIntent`.
					Log.i(TAG, "System Back in the picker: asking MainActivity to close the task")
					startActivity(
						Intent(this@WorkspaceSelectorActivity, MainActivity::class.java)
							.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
							.putExtra(MainActivity.EXTRA_CLOSE, true),
					)
				}
			},
		)
	}
	/**
	 * Write the status line, with one exception: an empty message means "nothing to report", and while this screen was
	 * opened for a reason, that reason is what belongs there instead of blank space. Probes clear the line on success (see
	 * [prefillPath]), which would otherwise blink the explanation out seconds after the user arrived to read it. Any real
	 * message still wins, and choosing a workspace replaces it with the next thing that needs saying.
	 */
	private fun setStatus(message: String, color: Int) {
		if (message.isBlank() && launchReason != null) {
			statusView.text = launchReason
			statusView.setTextColor(ScreenUi.MUTED)
			return
		}
		statusView.text = message
		statusView.setTextColor(color)
	}

	/**
	 * Put [launchReason] on the status line, but only while nothing else is being said there.
	 *
	 * This screen is normally a choice; when [MainActivity] opens it because the stored workspace stopped working, it is the
	 * answer to a problem, and the sentence explaining that must not vanish on the next resume. A probe's own line wins — it
	 * is fresher, and it names the live blocker rather than the reason someone pressed a button earlier.
	 */
	private fun restateReason() {
		val reason = launchReason ?: return
		if (statusView.text.isNullOrBlank()) {
			setStatus(reason, ScreenUi.MUTED)
		}
	}

	/**
	 * The logo gesture, which is Sparkle mode's only switch.
	 *
	 * The fireworks cannot fire from here: `recreate()` throws this view tree away mid-celebration. So the intent travels in
	 * [celebrateOnCreate] and [attachGlitter] spends it once the new instance has a decor to paint on, which is also why the
	 * burst appears over a freshly pink screen rather than fading one out of grey.
	 */
	private fun onLogoTapped() {
		if (!logoTaps.tap(SystemClock.elapsedRealtime())) {
			return
		}
		val on = Glitter.toggle(this)
		Log.i(TAG, "the logo gesture turned sparkle mode ${if (on) "on" else "off"}")
		celebrateOnCreate = true
		recreate()
	}

	/**
	 * Put the glitter overlay over this window: ambient sparkle while Sparkle mode is on, plus the fireworks if the logo has
	 * just set it off.
	 *
	 * [attachAmbientGlitter] hangs it on the decor view rather than in a slot of [buildView]'s column, because the effect has
	 * to reach the sticky confirm bar as well as the scrolling list — and hanging it there means no layout change anywhere in
	 * the picker. That helper is also what tints the status bar, which the picker used to leave at the platform default: a
	 * plum screen with a black band along the top was what the first device run showed.
	 */
	private fun attachGlitter() {
		val celebrate = celebrateOnCreate
		celebrateOnCreate = false
		attachAmbientGlitter(celebrate = celebrate)
	}
}

/**
 * Whether a saved SSH connection has been checked, and what said so.
 *
 * Four states rather than a Boolean because "not checked yet" and "checked, and it worked" have to be different things on
 * this screen: the first leaves a row selectable (a probe that never ran says nothing about the key), the second earns the
 * green mark. [ConnectionHealth.CHECKING] is the spinner on a row whose answer is in flight.
 */
enum class ConnectionHealth { UNKNOWN, CHECKING, WORKING, BROKEN }