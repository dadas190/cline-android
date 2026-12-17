package ai.cline.host

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
import androidx.core.content.ContextCompat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Where Cline runs its commands, chosen once and remembered.
 *
 * It is a separate Activity rather than a screen inside the WebView because the reused webview knows nothing about
 * Android execution targets — every change there has to be made in shared code and mirrored by an RPC (see
 * `host/test/rpc-surface-parity.test.ts`) — and this decision exists precisely because the host must know the target
 * before the runtime starts.
 *
 * The list is what actually exists, not a form to fill in: the SSH connections saved in [SshConnectionStore] first, then
 * this phone — Termux and the distros `proot-distro list` reports inside it. Installing a distro or saving a host happens
 * in [DistroManagerActivity] and [SshConnectionsActivity], which is why each group ends in a "Manage …" action.
 *
 * SSH leads because it asks for nothing: connecting, authorizing a key and running commands all happen inside this app
 * ([NativeSsh]), so a phone with no Termux at all can still work on a remote project. Working *on the phone* is what
 * needs Termux, and that is one group among others rather than a gate over the whole screen: when Termux cannot run a
 * command its rows grey out while the remote rows above stay selectable ([Requirements] decides which of the three layers
 * failed). A Termux that is simply absent gets nothing louder than [termuxTip] — one line that opens its release page —
 * because on a fresh device that is the first screen everyone sees, and a card about an app the visitor has not decided to
 * install buries the workspaces that do work. A Termux that is installed and refusing (no grant, `allow-external-apps`
 * off, never opened) keeps its card in [renderRequirements], because that fix is a Settings toggle or a command to paste
 * and there is nowhere else to put it. Hiding an unavailable option would leave someone hunting for the workspace they
 * know is configured, and a disabled control with no explanation reads as a broken app.
 *
 * Views are built in code, as in [MainActivity]: the app carries no layout XML and no Material dependency, only
 * appcompat, so plain widgets on a dark surface are what matches the rest of the app. The layout is deliberately tight — one
 * label per group, one line per option, no prose between them — because this screen is a switch between places that already
 * exist, and people come back to it more than once.
 *
 * What explains a problem never takes space on the list itself. An unmet requirement is one chip ([ScreenUi.issueChip]) —
 * glyph, one line, chevron — and tapping it opens [DetailSheet] with the full sentence, the command and the fix buttons. The
 * tiering that decides *whether* a chip appears at all is in [PickerStatus], where it can be tested; what moved here is only
 * where its text lives. Two things make that trade safe rather than a way of hiding bugs: the one-line fact of a blocker is
 * always on screen, and a row a blocker disables opens the same sheet when tapped, so a dead end explains itself instead of
 * merely existing. The action that leaves the screen sits in a sticky footer above the keyboard, because it used to sit below
 * a status line that grew with every warning — which is how "Use this workspace" ended up off-screen on a small phone exactly
 * when something had gone wrong.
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
		 * Why this screen was opened when there is something to say: Termux went away, the SSH connection behind the stored
		 * workspace was forgotten, the host refused to start it. Shown as the status line so the picker reads as the answer
		 * to a problem rather than a random detour on the way into a chat — [MainActivity] sets it.
		 */
		const val EXTRA_REASON = "ai.cline.host.extra.WORKSPACE_REASON"

		/** How long to wait after a Termux package broadcast before re-probing — one install sends several. */
		private const val PACKAGE_SETTLE_MS = 700L

		/** How often [termuxPoll] re-reads Android while a blocker is on screen. Reads only; never a command. */
		private const val TERMUX_POLL_MS = 2_000L

		/**
		 * How dim the text of an unavailable row gets.
		 *
		 * Not [ScreenUi.setEnabled]'s whole-view alpha: a greyed tile must stay tappable so it can explain itself, and at 0.4
		 * the alert glyph and the border dimmed with the words, which is what made the old rows read as a dead app rather
		 * than a step to take.
		 */
		private const val DISABLED_TEXT_ALPHA = 0.55f
	}

	private val store by lazy { WorkspaceStore(this) }
	private val sshStore by lazy { SshConnectionStore(this) }

	/**
	 * Assigned in `onCreate`, not as a property initializer: an Activity's base context does not exist until Android
	 * attaches it, and constructing the runner (which reads `applicationContext`) any earlier crashes with a null
	 * `getApplicationContext()` before the screen has drawn a single frame.
	 */
	private lateinit var runner: TermuxUiRunner

	/**
	 * Runs a command on whichever target a row names — Termux for the phone rows, [NativeSsh] for a saved connection.
	 *
	 * The picker used to send everything through [runner], `ssh` included, which meant a phone without Termux could not
	 * browse a remote folder or create a project on one. This is the same split the runtime makes ([CommandClient]), so
	 * what the screen proves when it says "reachable" is how an agent will actually reach it.
	 */
	private lateinit var commands: WorkspaceCommands

	/** What is highlighted right now; rebuilt rather than mutated, because the rows change when a distro is installed. */
	private var selection: WorkspaceTarget = WorkspaceTarget.Termux

	private var connections: List<SshConnection> = emptyList()

	/**
	 * What Termux reported about itself: which optional packages exist and which distros are installed.
	 *
	 * [Requirements.Environment.UNKNOWN] until the probe answers, which is what keeps the distro and SSH groups grey at
	 * first paint instead of offering an option this screen has not yet proved works.
	 */
	private var environment = Requirements.Environment.UNKNOWN

	/** Why nothing can run *on this phone*, or [TermuxBlocker.NONE]. The remote rows do not hang off it. */
	private var blocker: TermuxBlocker = TermuxBlocker.NONE

	/** The command's own complaint, shown under the blocker's sentence so a failure is not reduced to a guess. */
	private var blockerDetail = ""

	/** Why [MainActivity] opened this screen, when there was something to explain. See [restateReason]. */
	private var launchReason: String? = null

	/** Main-thread clock for the package watcher below; everything on this screen settles on the main thread. */
	private val handler = Handler(Looper.getMainLooper())

	/** Whether [termuxChanges] is registered — `onResume` can run again without an intervening pause. */
	private var watcherRegistered = false

	/**
	 * Termux being installed, replaced, or removed while this screen is open.
	 *
	 * `onResume` re-probes, which covers the install done in another app and reported when the user comes back. It does not
	 * cover a package that changes while someone is standing here — and that is now a path this card itself opens: tap
	 * "Uninstall this Termux", confirm in Android's sheet, and the screen would otherwise go on insisting that the build it
	 * just lost is too old.
	 *
	 * Every direction arrives in practice: ADDED, CHANGED and REMOVED each reached this receiver on an API 35 emulator. The
	 * reason it has to exist is that nothing else did — `onResume` was the only other re-probe, so a package that changed
	 * while this screen stayed open (the uninstall sheet this card opens, an install started from a download notification)
	 * left it asserting whatever was true when the screen first drew itself. [lookAtTermuxAgain] debounces the burst;
	 * [termuxPoll] is the cheap net for a re-check that has to be skipped because a probe already owns Termux's runner.
	 */
	private val termuxChanges = object : BroadcastReceiver() {

		override fun onReceive(context: Context, intent: Intent) {
			if (intent.data?.schemeSpecificPart != TermuxRunCommandClient.TERMUX_PACKAGE) {
				return
			}
			Log.i(TAG, "package broadcast ${intent.action}; re-reading Termux")
			// One install arrives as a burst — ADDED, then one or more CHANGED — and the environment probe is a command
			// against Termux's single runner, so react once, after the burst settles.
			handler.removeCallbacks(onPackageChange)
			handler.postDelayed(onPackageChange, PACKAGE_SETTLE_MS)
		}
	}

	/** What Android said at the last full check; [lookAtTermuxAgain] compares against this instead of re-probing blindly. */
	private var lastLocalBlocker: TermuxBlocker? = null

	/** The broadcast's debounced hop into [lookAtTermuxAgain]. */
	private val onPackageChange = Runnable { lookAtTermuxAgain("broadcast") }

	/**
	 * Re-read Android's view of Termux and act only if it moved.
	 *
	 * Both the broadcast and [termuxPoll] come through here so neither can stampede: a probe already in flight is left
	 * alone (the next tick sees the change anyway, so skipping loses nothing), and an unchanged answer costs three
	 * PackageManager reads rather than another command against Termux's one-at-a-time runner.
	 */
	private fun lookAtTermuxAgain(reason: String) {
		if (checking || working) {
			return
		}
		val local = Requirements.localBlocker(
			runner.termuxInstalled,
			runner.permissionGranted,
			RunCommandPermission.declaration(this).askable,
		)
		if (local == lastLocalBlocker) {
			return
		}
		Log.i(TAG, "Termux changed ($reason): ${lastLocalBlocker?.name ?: "nothing missing"} -> ${local?.name ?: "nothing missing"}")
		checkRequirements()
	}

	/**
	 * The safety net behind [termuxChanges].
	 *
	 * While this screen shows a blocker it re-reads Android every couple of seconds — three cheap reads and never a Termux
	 * command, so it cannot collide with the single runner, and it stops as soon as the rows go live. [lookAtTermuxAgain]
	 * keeps it quiet: an unchanged answer does nothing. It is here for what a broadcast cannot settle by itself — a change
	 * that lands while a probe is in flight has to be skipped, and without a second look the card would go on saying what
	 * was true before it.
	 */
	private val termuxPoll = object : Runnable {

		override fun run() {
			// No resumed-check here: `onPause` removes this callback, so a tick can only ever land while the screen is up.
			if (blocker != TermuxBlocker.NONE) {
				lookAtTermuxAgain("poll")
			}
			handler.postDelayed(this, TERMUX_POLL_MS)
		}
	}

	/** True while the environment probe is in flight; see [readyToChoose] for why that greys the screen out. */
	private var checking = false

	/** Per saved connection, whether this phone's key authenticates it. Absent means "not probed yet". */
	private var sshHealth: Map<String, ConnectionHealth> = emptyMap()

	/** The path this screen prefilled, so a probe replaces its own suggestion but never something the user typed. */
	private var lastPrefill: String? = null

	private var working = false

	private lateinit var requirementsContainer: LinearLayout
	private lateinit var optionsContainer: LinearLayout

	/** The line above the confirm button that names what is about to be used: `Alpine · /root/code`. */
	private lateinit var destinationView: TextView

	/**
	 * The detail sheet currently open, if any.
	 *
	 * Owned here rather than left to float, because Android throws when a popup outlives its window — `onPause` must close
	 * it — and because [renderOptions] rebuilds the views a sheet is anchored to. See [pendingRepaint].
	 */
	private var openSheet: PopupWindow? = null

	/**
	 * A repaint requested while [openSheet] was showing, folded up until it closes.
	 *
	 * This screen repaints on a two-second poll whenever a blocker is up — the exact condition under which someone has a
	 * sheet open and is reading it. Rebuilding `optionsContainer` underneath would yank the list around mid-sentence (and
	 * leave the popup anchored to a detached view), so the tick sets this flag and the dismiss flushes it.
	 */
	private var pendingRepaint = false

	/** What [PickerStatus] said on the last repaint; a greyed row looks its explanation up here when tapped. */
	private var issues: List<PickerIssue> = emptyList()

	/** The workspace actually in use, so its row can carry a "Current" pill instead of a paragraph saying the same. */
	private var currentChoice: WorkspaceTarget? = null

	/** The folder that will become the workspace: browsed on the target, or this screen's own suggestion. */
	private var selectedRoot: String? = null

	/** The box that opens the browser; [rootPathView] is the folder it currently names. */
	private lateinit var rootButton: LinearLayout

	private lateinit var rootPathView: TextView
	private lateinit var statusView: TextView
	private lateinit var useButton: Button

	/**
	 * The Cline mark in the header — and the only control Sparkle mode has anywhere in the app.
	 *
	 * Ten presses of it close together turn the pink theme on; ten more put the grey back ([ConsecutiveTaps] holds the run).
	 * Nothing announces it: no menu entry, no long-press, no tooltip. That is what makes it an easter egg rather than a
	 * setting — and it is why the mark keeps its plain look and gets no ripple either, since a highlight would advertise it.
	 */
	private var logoView: ImageView? = null

	/** The presses so far in this run; a gap longer than [Glitter.TAP_WINDOW_MS] starts a new one. */
	private val logoTaps = ConsecutiveTaps()

	/** The browser screen hands the chosen path back here; it never touches [lastPrefill], so a probe cannot erase it. */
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
		runner = TermuxUiRunner(this)
		commands = WorkspaceCommands(this)
		setContentView(buildView())
		installBackNavigation()
		// Ask on open, not only from the card's button: on a fresh install this is the screen that decides whether
		// anything can run, and answering one dialog is cheaper than reading a card about it. [MainActivity] holds its
		// own request back while this screen is up so the two do not answer each other with no dialog at all.
		//
		// Conditional on Android being able to answer at all: with no Termux installed nothing declares `RUN_COMMAND`, and
		// `requestPermissions` then replies instantly with a denial and no dialog — a "grant stalled" report on a screen
		// whose tip already says "install Termux". Nothing waits for it: the same call goes out from the card's button
		// once there is a Termux to ask about.
		if (RunCommandPermission.declaration(this).askable) {
			RunCommandPermission.request(this)
		}
		// Open on what was used last so switching back to a distro or a remote box is one tap — and show the folder that
		// workspace actually uses rather than suggesting a new one over it.
		store.active()?.let { active ->
			selection = choiceOf(active)
			currentChoice = selection
			active.workspaceRoot.takeIf { it.startsWith("/") }?.let { root -> selectedRoot = root.trimEnd('/') }
			updateRootRow()
		}
		launchReason = intent.getStringExtra(EXTRA_REASON)?.takeIf { it.isNotBlank() }
		restateReason()
		// Last, over a finished view tree: the glitter layer covers the whole window, and this is also where a flip that
		// came from the logo gets its fireworks (see [onLogoTapped] for why they cannot fire at the tap).
		attachGlitter()
	}

	/**
	 * Ten presses of the mark, close together, put the app in pink — and ten more take it out again.
	 *
	 * The flip is followed by `recreate()` rather than a repaint because every native colour is read while views are being
	 * built: [ScreenUi] hands out finished drawables and [DetailSheet] tints glyphs at construction, so there is no hook
	 * that would recolour what is already on screen. Rebuilding this one Activity covers the picker, and whatever opened it
	 * re-reads the theme itself — [MainActivity.onResume] for the page behind, its own `onCreate` for the surface under it.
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

	/**
	 * Re-read on every visit: a distro installed or a host saved in the manager screens must be pickable the moment the
	 * user comes back, and a distro removed elsewhere must disappear from here.
	 */
	override fun onResume() {
		super.onResume()
		registerTermuxWatcher()
		handler.removeCallbacks(termuxPoll)
		handler.postDelayed(termuxPoll, TERMUX_POLL_MS)
		connections = sshStore.all()
		currentChoice = store.active()?.let { choiceOf(it) }
		// Whether this phone's key still gets in is a live fact, and the reason someone comes back to this screen is
		// usually that they just fixed it somewhere else — a password entered in the manager, a server switched back on.
		// Dropping the verdicts lets the probes below ask again; holding onto them is what a re-check button existed for.
		sshHealth = emptyMap()
		renderOptions()
		val target = selection
		// The folder suggestion needs a command (ask the target for its home), and Termux answers one at a time — so it
		// runs *after* the environment probe rather than beside it. Firing both on resume used to make the second come back
		// "Another command is still running." as a red error line on a screen nobody had touched yet.
		checkRequirements {
			if (target == WorkspaceTarget.Termux) {
				// Through setPrefill, not setText: what this screen suggests has to be recorded as a suggestion, or the next
				// choice cannot replace it and switching from Termux to a distro or a remote host leaves the old path in the
				// box (which is exactly what happened when this line wrote straight into the field).
				setPrefill(ClineHostEngine.DEFAULT_WORKSPACE_ROOT)
			} else {
				prefillPath(target)
			}
		}
		// Last, so a probe that has its own thing to say wins: [restateReason] only fills a blank status line, and the
		// blocker a fresh probe found is better news than the sentence this screen was opened with.
		restateReason()
	}

	/** Stop listening: a picker nobody is looking at has no business reacting to installs, and Android wants it gone. */
	override fun onPause() {
		super.onPause()
		// A popup whose window goes away does not vanish quietly, it throws; and a sheet left anchored to a detached chip
		// would point at nothing when the user comes back. Whatever the poll stacked up while it was open repaints on its own
		// dismiss callback.
		DetailSheet.dismiss(openSheet)
		if (watcherRegistered) {
			unregisterReceiver(termuxChanges)
			watcherRegistered = false
		}
		handler.removeCallbacks(termuxPoll)
		handler.removeCallbacks(onPackageChange)
	}

	/**
	 * Start listening for Termux coming and going. See [termuxChanges] for why resume alone is not enough.
	 *
	 * `RECEIVER_NOT_EXPORTED` states the flag Android 14+ requires, and it is the honest choice: every action on the filter
	 * is a protected system broadcast, so nothing outside the system can send one, while an exported receiver would be an
	 * invitation to fake an install into this screen.
	 */
	private fun registerTermuxWatcher() {
		if (watcherRegistered) {
			return
		}
		val filter = IntentFilter().apply {
			addAction(Intent.ACTION_PACKAGE_ADDED)
			addAction(Intent.ACTION_PACKAGE_REMOVED)
			addAction(Intent.ACTION_PACKAGE_CHANGED)
			// No PACKAGE_FULLY_REPLACED / PACKAGE_REPLACED: the first is not public at this compileSdk, and both are covered
			// anyway — a reinstall sends ADDED (with or without the replacing extra), and PACKAGE_REPLACED only ever goes to
			// the app that was replaced, never to an onlooker like us.
			addDataScheme("package")
		}
		ContextCompat.registerReceiver(this, termuxChanges, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
		watcherRegistered = true
	}

	override fun onDestroy() {
		if (::commands.isInitialized) {
			commands.dispose()
		}
		if (::runner.isInitialized) {
			runner.dispose()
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
						"Cline reads files, runs git and executes commands in one place at a time — either a machine you " +
							"reach over SSH, or this phone through Termux.\n\nConversations, settings and history stay the " +
							"same whichever you pick; only where commands run changes. The workspace in use is marked on its " +
							"row.",
					tone = ScreenUi.MUTED,
				)
			},
		)
		column.addView(title)

		optionsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(optionsContainer)

		// Where an unmet requirement is named — below the options, because it belongs to one group (this phone) and putting it
		// on top made the whole screen look switched off when only part of it was. One line each; the rest is a tap away.
		requirementsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(requirementsContainer)

		column.addView(
			sectionHeader(
				label = "Project folder",
				infoBody =
					"Where commands start. Tap to browse the target and pick a folder; Cline creates it if it is not there " +
						"yet.\n\nEach workspace keeps its own folder: a Termux path is not a distro path, and neither is a " +
						"remote one, so choosing a different machine starts you on a fresh suggestion.",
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
	 * Deferred while a detail sheet is open — see [pendingRepaint] — because this runs on a two-second poll whenever a
	 * blocker is showing, which is precisely when someone is reading the sheet that explains it.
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
		// row's state rather than whether Termux works: a remote row is usable on a phone with no Termux at all.
		ScreenUi.setEnabled(rootButton, targetReady(selection))

		/*
		 * Remote first. It is the one option that installs nothing — this app connects, authorizes its own key and runs
		 * the command — so leading with it means a fresh device shows a working path instead of an install checklist.
		 */
		optionsContainer.addView(
			sectionHeader(
				label = "Remote machine over SSH",
				action = ScreenUi.headerAction(context, if (connections.isEmpty()) "+ Add" else "Manage") {
					startActivity(Intent(context, SshConnectionsActivity::class.java))
				},
				infoBody =
					"Cline connects this itself: it makes the phone a key, signs in with the host's password once, and uses " +
						"that key from then on.\n\nNothing has to be installed for this route — a phone without Termux can " +
						"still work on a remote project.",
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
		 * The way into the connection manager lives in that header rather than under the rows: on a fresh phone this section
		 * is only an empty state, and describing a thing with no visible way to do it is worse than saying it twice — but a
		 * full-height `Button` per group was also a good part of why the screen ran off the bottom. The label changes because
		 * with nothing saved, "manage" is not what the next tap is.
		 *
		 * There is deliberately no separate "check again" control: the probes run when this screen appears and again after any
		 * action, and the manager behind that link already tests each host on demand.
		 */

		/*
		 * This phone as one group: Termux is where commands run, and a proot-distro userspace is a choice inside it
		 * rather than a destination of its own. Splitting them into two sections made the screen read as three ways to
		 * work when there are two, and pushed the SSH rows off the first screen.
		 */
		optionsContainer.addView(
			sectionHeader(
				label = "On this phone",
				trailing = if (checking) ScreenUi.spinner(context, sizeDp = 16) else null,
				infoBody =
					"Commands run inside Termux; a Linux distro is a choice within it rather than somewhere else to " +
						"connect.\n\nCline installs nothing here by itself. Anything that changes the phone is copied for you " +
						"to paste into Termux, where its download and any questions it asks are visible.",
			),
		)
		val phoneUsable = localReady
		optionsContainer.addView(
			optionTile(
				choice = WorkspaceTarget.Termux,
				title = "Termux",
				subtitle = ClineHostEngine.DEFAULT_WORKSPACE_ROOT,
				icon = R.drawable.ic_terminal,
				enabled = phoneUsable,
				detailIdPrefix = "termux:",
				trailing = phoneBlockGlyph(phoneUsable),
			),
		)
		when {
			// The header's spinner is the whole message while the probe runs; a line under it would say the same thing twice.
			checking -> Unit
			// No rows and no extra line: there is nothing to list without proot-distro, and its chip says what installs it.
			!environment.prootDistro -> Unit
			else -> for (distro in environment.distros) {
				optionsContainer.addView(
					optionTile(
						choice = WorkspaceTarget.Distro(distro),
						title = distro,
						subtitle = "Linux user-space inside Termux",
						icon = R.drawable.ic_terminal,
						enabled = phoneUsable,
						detailIdPrefix = "termux:",
						trailing = phoneBlockGlyph(phoneUsable),
					),
				)
			}
		}
		if (environment.prootDistro) {
			optionsContainer.addView(
				ScreenUi.linkButton(context, "+ Manage Linux distros") {
					startActivity(Intent(context, DistroManagerActivity::class.java))
				},
			)
		}
		if (termuxAbsent) {
			optionsContainer.addView(termuxTip(context))
		}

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
	 *  - The reason is not printed inside the row. With four phone rows and one blocker, an inline hint said the same sentence
	 *    four times and pushed the SSH options off the first screen. The glyph carries the verdict at a glance, and
	 *    [detailIdPrefix] names the chip whose sheet explains it.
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
		// screen-reader user should not have to assemble "alpine", "Current", "Linux user-space inside Termux" from three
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

	/**
	 * The mark on a phone row that cannot be used: an alert whose words name the build, not just the failure.
	 *
	 * For sighted users this is confirmation of what the dimmed tile already said; for TalkBack it is the whole message, so
	 * it carries [Requirements.shortMessage] — and for the wrong-build case, the thing someone has to hear before hunting for
	 * a Settings toggle that cannot exist ([termuxWrongBuild]).
	 *
	 * A Termux that is simply **absent** gets no glyph. Red means *this phone is refusing you*; what it means here is that an
	 * app nobody has decided to want yet is missing, and the tiering in [PickerStatus] keeps that state quiet for exactly one
	 * reason — this is the first screen every new device sees, and a red mark on the group it cannot use yet buries the SSH
	 * rows that work today. The one-line tip under the group carries it instead, in the accent colour, with the install route.
	 */
	private fun phoneBlockGlyph(phoneUsable: Boolean): View? {
		if (phoneUsable || checking || termuxAbsent) {
			return null
		}
		val description =
			if (termuxWrongBuild) "This Termux is too old for Cline" else Requirements.shortMessage(blocker)
		return ScreenUi.statusIcon(this, R.drawable.ic_alert, ScreenUi.ERROR, description)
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

	private fun select(choice: WorkspaceTarget) {
		if (choice == selection) {
			return
		}
		selection = choice
		// Per-workspace memory: a workspace used before reopens on the folder it last used — the same thing this screen
		// does for the workspace in use when it opens — so switching away and back never costs the pick. The recents
		// keep every workspace's own root under its deterministic id, which is also what makes this cheap: no home
		// probe, and no generic suggestion drawn over a folder the user already chose.
		val remembered = store.lastRootFor(WorkspaceStore.profileIdFor(choice))
		if (remembered != null) {
			// A choice, not a suggestion: `lastPrefill` stays null, so a resume's home probe cannot replace it with a
			// generic path, and the next row switch drops it like any browsed folder — a Termux path is not a distro
			// path, and neither is a remote one.
			selectedRoot = remembered
			lastPrefill = null
			updateRootRow()
		} else {
			// A folder browsed on another target means nothing here — a Termux path is not a distro path, and neither is a
			// remote one — so drop it and let the new target suggest its own.
			if (lastPrefill == null) {
				selectedRoot = null
				updateRootRow()
			}
		}
		renderOptions()
		if (remembered == null) {
			prefillPath(choice)
		}
	}

	/**
	 * Whether commands can run *on this phone* right now.
	 *
	 * False while the probe is in flight as well as when it failed: an option offered before its target has been checked
	 * can be tapped, and a tap that turns into "cannot enter workspace" costs more than a second of dimmed rows. The probe
	 * answers in well under a second on a working device, so this is rarely noticed — only when something is wrong, which
	 * is exactly when it matters. It says nothing about the remote rows above: those never go through Termux.
	 */
	private val localReady: Boolean get() = !checking && blocker == TermuxBlocker.NONE

	/**
	 * Whether the row currently chosen can be acted on.
	 *
	 * Deliberately about the *choice*, not about Termux: a saved connection is decided by its own health, so a phone that
	 * has never installed Termux can still browse a remote folder and confirm a remote workspace while the environment
	 * probe says Termux is missing. Everything that runs inside Termux waits on it.
	 */
	private val readyToChoose: Boolean get() = targetReady(selection)

	/**
	 * Whether the row behind [choice] could run a command — the only gate this screen applies to its own controls.
	 *
	 * A saved connection needs nothing from Termux: [NativeSsh] holds its own key and opens its own socket, so a device
	 * that has never installed Termux can still browse a remote folder, create the project and confirm the workspace.
	 * Everything else runs inside Termux and waits on it.
	 */
	private fun targetReady(choice: WorkspaceTarget): Boolean = when (choice) {
		is WorkspaceTarget.Connection -> sshHealth[choice.connection.id] != ConnectionHealth.BROKEN
		else -> localReady
	}

	/**
	 * Whether Termux is not on this phone at all, as opposed to installed and unusable.
	 *
	 * The distinction decides how loud the screen gets, because the two states have different audiences: a visitor who has
	 * never installed Termux is being told about an app they have not decided to want, so [termuxTip] under its own group is
	 * the whole message and [PickerStatus] gives them no chip. Someone whose phone already has it and still cannot work is in
	 * a state they believe is fine — that one needs the red chip and its sheet ([termuxWrongBuild]).
	 */
	private val termuxAbsent: Boolean get() = blocker == TermuxBlocker.NOT_INSTALLED

	/**
	 * A Termux that predates Cline's commands: installed, visible, and declaring nothing Cline can be granted.
	 *
	 * `com.termux.permission.RUN_COMMAND` has to be declared by an installed package before Android has anything to ask
	 * about, and the copy of Termux still on the Google Play Store is a snapshot from before it existed. From here that is
	 * indistinguishable from having nothing installed, except that the user can see Termux on their home screen — so this gets
	 * the red chip with the release page in its sheet, rather than a tip about installing something they already have.
	 */
	private val termuxWrongBuild: Boolean get() = blocker == TermuxBlocker.PERMISSION_UNAVAILABLE

	/**
	 * The whole of what this screen says about a missing Termux: one line, one destination.
	 *
	 * A link rather than a card because installing an app is a decision, not a step in choosing a workspace — the SSH rows
	 * above work without it, and someone who does want the phone as their machine only needs pointing at the release page.
	 * The rows stay greyed rather than hidden, so what they would install into is visibly the thing switched off, and
	 * [onResume] re-probes when they come back from the browser with it installed.
	 */
	private fun termuxTip(context: Context): View =
		ScreenUi.linkButton(context, "Tip: Install Termux to work directly on your phone") {
			RequirementFixes.openUrl(context, Requirements.TERMUX_GITHUB)
		}

	/** The short reason shown in the status line when an action is refused; the fix's buttons live in the chip's sheet. */
	private fun blockedHint(): String = if (checking) {
		"Checking what Termux can do…"
	} else {
		Requirements.shortMessage(blocker)
	}

	/**
	 * Ask Termux what it can do, then decide what this screen is allowed to offer.
	 *
	 * One command answers three questions — is Termux taking orders, which optional packages are installed, and which
	 * distros exist — and a failure is classified rather than displayed raw, because "proot-distro: not found" and "Termux
	 * has never been opened" need different buttons.
	 *
	 * [afterProbe] runs on every path, including the blocked ones, so the folder suggestion can never fire while this
	 * command still owns Termux's one-at-a-time runner.
	 *
	 * No caller passes a flag: a check is a check. It happens on resume, on a package broadcast, and on the poll that runs
	 * while a card is up — see [termuxChanges] and [termuxPoll] — so nothing needs to ask for one by hand.
	 */
	private fun checkRequirements(afterProbe: () -> Unit = {}) {
		val declaration = RunCommandPermission.declaration(this)
		val local = Requirements.localBlocker(
			runner.termuxInstalled,
			runner.permissionGranted,
			// Without this the screen calls "no dialog can appear" a grant that has not been given yet, and offers a
			// Grant button forever. See [RunCommandPermission.declaration].
			declaration.askable,
		)
		// What the poll compares the next read against. Recorded here, at the one place that computes it, so a change is
		// never missed by a second caller deciding the same thing independently.
		lastLocalBlocker = local
		if (local != null) {
			settleRequirements(local, localDetail(local), onDone = afterProbe)
			return
		}
		checking = true
		renderOptions()
		runner.run(Requirements.environmentProbe(), Requirements.PROBE_TIMEOUT_MS) { output ->
			val parsed = Requirements.parseEnvironment(output)
			if (parsed == null) {
				settleRequirements(
					Requirements.diagnose(runner.termuxInstalled, runner.permissionGranted, output),
					output.detail(),
					onDone = afterProbe,
				)
				return@run
			}
			checking = false
			blocker = TermuxBlocker.NONE
			blockerDetail = ""
			environment = parsed
			renderOptions()
			// Health checks are background work: the folder suggestion is what the user came here for, so it goes first
			// and the connection probes follow once it has finished.
			afterProbe()
			probeConnections(0)
		}
	}

	/**
	 * The evidence a locally-decided blocker can back itself up with, or nothing.
	 *
	 * Only the wrong-build card needs it. Its advice is "run a different Termux install", and whether that happened is
	 * readable from the installed package's version and timestamp — the same two numbers Android weighs when it refuses an
	 * update over a signature mismatch. The other blockers settled here either get their explanation from the screen's own
	 * tip under the phone rows or from the probe command, not from PackageManager.
	 */
	private fun localDetail(found: TermuxBlocker): String {
		if (found != TermuxBlocker.PERMISSION_UNAVAILABLE) {
			return ""
		}
		val install = runner.install
		return Requirements.wrongBuildEvidence(
			install?.let { "${it.versionName}, updated ${updateLabel(it.lastUpdateAt)}" },
		)
	}

	/** `19 Nov, 15:41` — short enough for one line of a card, precise enough to tell two installs apart. */
	private fun updateLabel(epochMs: Long): String =
		SimpleDateFormat("d MMM, HH:mm", Locale.getDefault()).format(Date(epochMs))

	private fun settleRequirements(found: TermuxBlocker, detail: String, onDone: () -> Unit) {
		checking = false
		blocker = found
		blockerDetail = detail
		environment = Requirements.Environment.UNKNOWN
		renderOptions()
		onDone()
	}

	/**
	 * The chips under the options: one per unmet requirement, required ones first.
	 *
	 * Which states earn a chip at all is [PickerStatus]'s decision — including the two that earn none (a probe in flight, and
	 * a Termux that was never installed, where [termuxTip] is the whole message). That rule lives there so it can be tested;
	 * this turns the list into pills and wires each one to its sheet.
	 */
	private fun renderRequirements() {
		val context = this
		requirementsContainer.removeAllViews()
		issues = PickerStatus.issues(
			blocker = blocker,
			checking = checking,
			environment = environment,
			brokenHosts = connections.filter { sshHealth[it.id] == ConnectionHealth.BROKEN }.map { it.destination() },
			detail = blockerDetail,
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
	 * [idPrefix] is how a greyed tile finds its explanation: `termux:` for anything in the phone group, `ssh-key:` for a
	 * connection whose key was refused. When no chip matches there is nothing to explain yet — the probe is still in flight —
	 * so the status line says that instead of opening an empty sheet.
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
	 * Show one issue in full: its sentence, the command if it has one, and the buttons that fix it.
	 *
	 * The window is tracked rather than fired and forgotten — [onPause] has to close it, and [renderOptions] defers itself
	 * while it is open (see [pendingRepaint]). Dismissing flushes whatever the poll stacked up in the meantime, so a sheet
	 * that was open through an install being fixed shows the truth the moment it is closed and reopened.
	 */
	private fun showIssueSheet(anchor: View, issue: PickerIssue) {
		openSheet?.takeIf { it.isShowing }?.dismiss()
		openSheet = DetailSheet.show(
			anchor = anchor,
			title = issue.title,
			body = issue.body,
			icon = issueGlyph(issue),
			tone = issueColor(issue),
			code = issue.command,
			actions = issue.fixes.map { fix -> SheetAction(fix.label) { applyFix(fix, packageOf(issue)) } },
			onDismiss = {
				openSheet = null
				if (pendingRepaint) {
					pendingRepaint = false
					renderOptions()
				}
			},
		)
	}

	/** The package a chip is about, or null when the command its fix copies comes from the blocker instead. */
	private fun packageOf(issue: PickerIssue): TermuxPackage? =
		TermuxPackage.entries.firstOrNull { "package:${it.command}" == issue.id }

	/**
	 * Do what a detail sheet's button asked — all of which mean leaving this app for something only the user can do.
	 *
	 * There is nothing to tap to make this screen look again: returning here re-runs the whole check ([onResume]), and a
	 * package that changes while the screen is open is caught by [termuxChanges]. So no button repeats the probe.
	 */
	private fun applyFix(fix: Fix, pkg: TermuxPackage?) {
		when (fix) {
			// A request that did not go out has to say so: Android refuses to ask twice inside a breath, and once it has
			// remembered a refusal it answers without any dialog — either way the tap would otherwise look dead. Already
			// granted is its own case, or a stale card would be answered with a refusal message.
			Fix.GRANT_PERMISSION -> when {
				RunCommandPermission.isGranted(this) -> checkRequirements()
				!RunCommandPermission.request(this) -> permissionStalled()
			}
			Fix.OPEN_PERMISSION_SETTINGS -> RequirementFixes.openPermissionSettings(this)
			Fix.OPEN_TERMUX -> RequirementFixes.openTermux(this)
			// The wrong-build card's two steps in order. This app cannot uninstall or replace another package, so Android's
			// own confirmation removes the old one and the release page supplies the new one — and removing has to come
			// first, because a current APK cannot be installed over a different signing key. [termuxChanges] notices either
			// landing and repaints the screen, which is why neither button needs a re-check beside it.
			Fix.UNINSTALL_TERMUX -> RequirementFixes.uninstallTermux(this)
			Fix.INSTALL_TERMUX_APK -> RequirementFixes.openUrl(this, Requirements.TERMUX_GITHUB)
			// Every command that changes something is handed over rather than run: Termux only reports a `RUN_COMMAND`
			// when the process exits, so a Cline-driven install is a silent screen for minutes, and the same line pasted
			// into Termux shows its download. A card with a package on it copies that package's `pkg install`; without one
			// this is the `allow-external-apps` blocker, whose command is the fix.
			Fix.COPY_COMMAND -> {
				RequirementFixes.copyAndOpenTermux(this, pkg?.installCommand ?: Requirements.EXTERNAL_APPS_COMMAND)
				setStatus("Copied. Run it in Termux — this chip clears itself when you come back.", ScreenUi.MUTED)
			}
			Fix.OPEN_SSH_MANAGER -> startActivity(Intent(this, SshConnectionsActivity::class.java))
		}
	}

	/**
	 * Ask each saved SSH connection, in turn, whether this phone's key gets in.
	 *
	 * Sequential so one switched-off box does not make three others wait behind it, and background because a dead host
	 * spends its whole connect timeout saying so: rows repaint as answers arrive rather than the screen waiting on the
	 * slowest one. Nothing here needs Termux — [NativeSsh.probe] opens its own socket — which is why the check still runs
	 * on a phone that has never installed it.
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
		if (choice == WorkspaceTarget.Termux) {
			setPrefill(ClineHostEngine.DEFAULT_WORKSPACE_ROOT)
			return
		}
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
				// Two different failures wear the same face here: the box never answered, and it answered without a path
				// to be found. They call for different things from the user, and when the command says nothing at all the
				// exit code is the only clue there is.
				val why = output.detail().ifBlank { "the command exited ${output.exitCode ?: "?"} without any output" }
				setStatus(
					"${label(choice)} did not report a folder ($why). Tap the folder row to browse anyway, or type a " +
						"path.",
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
	 * A path with a chevron on the end read as part of the paragraph above it, and this is the only way onto a filesystem the
	 * app cannot reach any other way (see [FolderPickerActivity]) — so it borrows the shape of a button: outlined, lifted off
	 * the surface, rippled to its own corners. The path ellipsises from the front, because the tail is the part worth checking.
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
		folderBrowser.launch(FolderPickerActivity.intent(this, selection, selectedRoot))
	}

	private fun confirm() {
		if (working) {
			setStatus("Wait for the check that is already running to finish.", ScreenUi.MUTED)
			return
		}
		if (guardBlocked()) {
			return
		}
		// The row can have been switched off since it was chosen — a distro removed in Termux, a key revoked on the
		// server — while this screen still shows it selected. Saving it anyway would boot a workspace whose every command
		// fails, which is exactly what the greyed-out row exists to prevent.
		selectionProblem()?.let { problem ->
			setStatus(problem, ScreenUi.ERROR)
			return
		}
		val root = selectedRoot.orEmpty().trim().trimEnd('/')
		if (!root.startsWith("/")) {
			setStatus("Choose a folder first — it is where commands start.", ScreenUi.ERROR)
			return
		}
		val profile = profileFor(selection, root)
		profile.problem()?.let { problem ->
			setStatus(problem, ScreenUi.ERROR)
			return
		}
		// Creating the folder here is what turns "picked a path" into a choice checked end to end: it goes through the same
		// transport the runtime will use (`TargetCommands.ensureFolder`), over ssh or inside the distro. A missing
		// directory would otherwise surface later as exit 68 on every tool call.
		beginWork("Preparing $root on ${label(selection)}…")
		commands.run(selection, TargetCommands.ensureFolder(selection, root)) { output ->
			endWork()
			if (!output.ok) {
				setStatus(
					"$root is not usable on ${label(selection)}: " +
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
	private fun profileFor(choice: WorkspaceTarget, root: String): WorkspaceProfile {
		// The id is derived in one place — the same function the picker's per-workspace folder memory looks rows up
		// by — so what gets saved and what gets remembered can never disagree about which workspace this is.
		val id = WorkspaceStore.profileIdFor(choice)
		return when (choice) {
			WorkspaceTarget.Termux ->
				WorkspaceProfile(
					id = id,
					name = "Termux on this phone",
					kind = WorkspaceKind.TERMUX,
					workspaceRoot = root,
				)
			is WorkspaceTarget.Distro ->
				WorkspaceProfile(
					id = id,
					name = choice.name,
					kind = WorkspaceKind.PROOT,
					workspaceRoot = root,
					prootDistro = choice.name,
				)
			is WorkspaceTarget.Connection ->
				WorkspaceProfile(
					// The connection id rides along so [MainActivity] can notice the connection was forgotten and ask for
					// a new workspace instead of booting against a host that is no longer configured.
					id = id,
					name = choice.connection.name,
					kind = WorkspaceKind.SSH,
					workspaceRoot = root,
					sshConnectionId = choice.connection.id,
					sshHost = choice.connection.host,
					sshPort = choice.connection.port,
					sshUser = choice.connection.user,
				)
		}
	}

	/** The stored profile mapped back to a row, so the picker opens on the workspace actually in use. */
	private fun choiceOf(profile: WorkspaceProfile): WorkspaceTarget =
		when (profile.kind) {
			WorkspaceKind.TERMUX -> WorkspaceTarget.Termux
			WorkspaceKind.PROOT -> profile.prootDistro?.let { WorkspaceTarget.Distro(it) } ?: WorkspaceTarget.Termux
			WorkspaceKind.SSH -> sshStore.get(profile.sshConnectionId.orEmpty())?.let { WorkspaceTarget.Connection(it) } ?: WorkspaceTarget.Termux
		}

	private fun label(choice: WorkspaceTarget): String = TargetCommands.label(choice)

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
	 * Only SSH has a per-row failure that outlives the probe — everything else is decided by the group being available at
	 * all — but this is written as a `when` so the next one (a distro whose login fails, say) lands here rather than in a
	 * second place that decides whether [confirm] may run.
	 */
	private fun selectionProblem(): String? =
		when (val choice = selection) {
			is WorkspaceTarget.Connection ->
				if (sshHealth[choice.connection.id] == ConnectionHealth.BROKEN) {
					"${choice.connection.destination()} does not accept this phone's key. Authorize it under \"Manage SSH " +
						"connections\", or choose another workspace."
				} else {
					null
				}
			else -> if (readyToChoose) null else blockedHint()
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

	/**
	 * The sticky footer: what is about to be used, and whether it can be used yet.
	 *
	 * The summary exists because the folder row scrolls away above the fold on a phone with two distros and a chip, while the
	 * button that commits that folder stays fixed at the bottom — without it, confirming means trusting something you cannot
	 * currently see. It ellipsises from the front for the same reason the path does: the tail is the part worth checking.
	 */
	private fun updateFooter() {
		if (!::useButton.isInitialized) {
			return
		}
		useButton.isEnabled = !working && readyToChoose
		val root = selectedRoot.orEmpty().trim().trimEnd('/')
		destinationView.text = if (root.isEmpty()) label(selection) else "${label(selection)} · $root"
		destinationView.setTextColor(ScreenUi.MUTED)
	}

	/**
	 * Re-check after the permission dialog closes, whichever way it went.
	 *
	 * The grant is what the card's button asked for, and Termux can also revoke it while this screen is open; waiting for
	 * a resume instead would leave the options grey on a device that is now ready. A refusal simply repaints the same
	 * card — unless Android answered without showing a dialog at all, which is the one case where repainting is not an
	 * answer and the user needs to be told where else to go.
	 */
	override fun onRequestPermissionsResult(
		requestCode: Int,
		permissions: Array<out String>,
		grantResults: IntArray,
	) {
		super.onRequestPermissionsResult(requestCode, permissions, grantResults)
		val outcome = RunCommandPermission.resolve(this, requestCode, grantResults)
		checkRequirements()
		when (outcome) {
			RunCommandPermission.Outcome.DENIED_WITHOUT_DIALOG -> permissionStalled()
			RunCommandPermission.Outcome.GRANTED -> setStatus("Termux can run commands now.", ScreenUi.OK)
			else -> Unit
		}
	}

	/**
	 * Explain a grant that could not be asked for, rather than repainting the card and waiting for another tap — unless
	 * the screen already explained it, in which case say nothing.
	 *
	 * Android answers a `RUN_COMMAND` request with no dialog once it has remembered a refusal, or when no installed app
	 * declares the permission as a runtime one. Only the first is news here: a phone with nothing to ask about has already
	 * greyed its phone rows and put a tip under them naming the Termux install that fixes it, so the paragraph went where
	 * the workspace the user was choosing should be. [RequirementFixes.permissionStallMessage] decides which of the two
	 * this is from the declaration, rather than this screen guessing.
	 */
	private fun permissionStalled() {
		val declaration = RunCommandPermission.declaration(this)
		val message = RequirementFixes.permissionStallMessage(declaration.askable)
		if (message == null) {
			Log.i(
				TAG,
				"RUN_COMMAND denial needs no message: declared by ${declaration.definingPackage ?: "no installed app"}, " +
					"so the picker's Termux tip is the whole explanation",
			)
			return
		}
		Log.w(TAG, "RUN_COMMAND could not be requested: $message")
		setStatus(message, ScreenUi.ERROR)
	}

	/**
	 * Back ends Cline.
	 *
	 * This screen is the outermost level of the app's back stack: [MainActivity] routes a Back press here once the chat's
	 * full-screen views and the conversation have been left, and it opens here first when no workspace has been chosen.
	 * Nothing lies behind it that a user could go back to — with no active workspace `MainActivity` never starts an engine,
	 * and with one that failed to boot, every command would be refused — so the press closes the task rather than
	 * finishing this Activity and dropping the user onto a page with nothing running behind it. How that close is issued
	 * depends on whether this screen happens to be the task's root, which [handleOnBackPressed] explains.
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
	 * This screen is normally a choice; when [MainActivity] opens it because the stored workspace stopped working, it is
	 * the answer to a problem, and the sentence explaining that must not vanish on the next resume. A probe's own line wins
	 * — it is fresher, and it names the live blocker rather than the reason someone pressed a button earlier.
	 */
	private fun restateReason() {
		val reason = launchReason ?: return
		if (statusView.text.isNullOrBlank()) {
			setStatus(reason, ScreenUi.MUTED)
		}
	}
}


