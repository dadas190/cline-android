package ai.cline.host

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.RadioButton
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
 * appcompat, so plain widgets on a dark surface are what matches the rest of the app. The layout is deliberately tight —
 * one label per group, one line per option, no prose between them — because this screen is a switch between places that
 * already exist, and people come back to it more than once.
 */
class WorkspaceSelectorActivity : AppCompatActivity() {

	companion object {
		private const val TAG = "ClineWorkspacePicker"

		/** How long to wait after a Termux package broadcast before re-probing — one install sends several. */
		private const val PACKAGE_SETTLE_MS = 700L

		/** How often [termuxPoll] re-reads Android while a blocker is on screen. Reads only; never a command. */
		private const val TERMUX_POLL_MS = 2_000L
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

	/**
	 * What `com.termux` reported the last time this screen called it too old: version name and install timestamp.
	 *
	 * Comparing the pair on every probe is what turns `Check again` into an answer rather than a repeat of the same card.
	 * An update whose signing key differs from the installed package's fails quietly and leaves the old app in place, so
	 * unchanged numbers mean the user's new APK never landed — which is the one thing the card has to say out loud.
	 */
	private var wrongBuildSeen: Pair<String, Long>? = null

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

	/** The folder that will become the workspace: browsed on the target, or this screen's own suggestion. */
	private var selectedRoot: String? = null

	/** The box that opens the browser; [rootPathView] is the folder it currently names. */
	private lateinit var rootButton: LinearLayout

	private lateinit var rootPathView: TextView
	private lateinit var statusView: TextView
	private lateinit var useButton: Button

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
			active.workspaceRoot.takeIf { it.startsWith("/") }?.let { root -> selectedRoot = root.trimEnd('/') }
			updateRootRow()
		}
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
	}

	/** Stop listening: a picker nobody is looking at has no business reacting to installs, and Android wants it gone. */
	override fun onPause() {
		super.onPause()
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
		val column = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }

		column.addView(
			ImageView(context).apply {
				setImageResource(R.drawable.cline_logo)
				contentDescription = "Cline"
				layoutParams =
					LinearLayout.LayoutParams(ScreenUi.dp(context, 84), ScreenUi.dp(context, 84)).apply {
						gravity = Gravity.CENTER_HORIZONTAL
					}
			},
		)

		column.addView(
			ScreenUi.heading(context, "Where do you want to work?").apply {
				gravity = Gravity.CENTER_HORIZONTAL
				setPadding(0, ScreenUi.dp(context, 18), 0, 0)
			},
		)
		column.addView(
			ScreenUi.lede(
				context,
				"Cline reads files, runs git and executes commands in one of these places. Conversations and settings " +
					"stay the same whichever you choose.",
			),
		)

		optionsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(optionsContainer)

		// Where an unmet requirement is explained and fixed — below the options, because it belongs to one group (this
		// phone) and putting it on top made the whole screen look switched off when only part of it was.
		requirementsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(requirementsContainer)

		column.addView(ScreenUi.sectionLabel(context, "Project folder"))
		column.addView(
			ScreenUi.body(
				context,
				"Where commands start. Browse the target and pick a folder; Cline creates it if it is not there yet.",
			).apply { setPadding(0, 0, 0, ScreenUi.dp(context, 10)) },
		)
		rootButton = browseButton(context)
		column.addView(rootButton)

		statusView = ScreenUi.body(context, "").apply { setPadding(0, ScreenUi.dp(context, 14), 0, 0) }
		column.addView(statusView)

		useButton = Button(context).apply {
			text = "Use this workspace"
			setOnClickListener { confirm() }
		}
		column.addView(useButton)

		return ScrollView(context).apply {
			addView(column)
			setBackgroundColor(ScreenUi.SURFACE)
			setPadding(ScreenUi.dp(context, 24), ScreenUi.dp(context, 32), ScreenUi.dp(context, 24), ScreenUi.dp(context, 32))
		}
	}

	/** Rebuild the requirement cards and the option list. Cheap, and it keeps rows, ticks, hints and notes from drifting apart. */
	private fun renderOptions() {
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
		optionsContainer.addView(ScreenUi.sectionLabel(context, "Remote machine over SSH"))
		if (connections.isEmpty()) {
			optionsContainer.addView(
				ScreenUi.body(
					context,
					"No machines saved yet. Add a host and its password once; Cline makes this phone a key and signs in " +
						"with that from then on.",
				),
			)
		} else {
			for (connection in connections) {
				val health = sshHealth[connection.id] ?: ConnectionHealth.UNKNOWN
				optionsContainer.addView(
					optionRow(
						WorkspaceTarget.Connection(connection),
						connection.name,
						connection.destination() + when (health) {
							ConnectionHealth.WORKING -> " · signed in with this phone's key"
							ConnectionHealth.CHECKING -> " · checking sign-in…"
							ConnectionHealth.BROKEN -> " · this phone's key is not authorized"
							ConnectionHealth.UNKNOWN -> ""
						},
						// Only a server that actually said no takes the option away. A probe that never ran (the screen
						// left mid-flight) leaves the row selectable: greying out a working connection on a missed answer
						// is worse than letting one command fail and say why.
						enabled = health != ConnectionHealth.BROKEN,
						disabledHint = when (health) {
							ConnectionHealth.BROKEN ->
								"Enter this server's password once under “Manage SSH connections” to authorize this " +
									"phone's key."
							else -> null
						},
					),
				)
			}
		}
		/*
		 * The way into the connection manager has to exist before there is anything to manage: on a fresh phone this
		 * section is only an empty state, and describing a thing the screen offers no way to do is worse than saying it
		 * twice. The label changes because with nothing saved, "manage" is not what the next tap is.
		 *
		 * There is deliberately no separate "check again" link underneath the rows: the probes run when this screen
		 * appears and again after any action, and the manager behind this link already tests each host on demand.
		 */
		optionsContainer.addView(
			ScreenUi.linkButton(
				context,
				if (connections.isEmpty()) "+ Add an SSH connection" else "+ Manage SSH connections",
			) {
				startActivity(Intent(context, SshConnectionsActivity::class.java))
			},
		)

		/*
		 * This phone as one group: Termux is where commands run, and a proot-distro userspace is a choice inside it
		 * rather than a destination of its own. Splitting them into two sections made the screen read as three ways to
		 * work when there are two, and pushed the SSH rows off the first screen.
		 */
		optionsContainer.addView(ScreenUi.sectionLabel(context, "On this phone"))
		val phoneUsable = localReady
		optionsContainer.addView(
			optionRow(
				WorkspaceTarget.Termux,
				"Termux",
				ClineHostEngine.DEFAULT_WORKSPACE_ROOT,
				enabled = phoneUsable,
				disabledHint = rowHint(),
			),
		)
		when {
			checking -> optionsContainer.addView(ScreenUi.body(context, "Checking which distros are installed…"))
			// No rows and no extra line: there is nothing to list without proot-distro, and the hint under the group says
			// what would install it.
			!environment.prootDistro -> Unit
			else -> for (distro in environment.distros) {
				optionsContainer.addView(
					optionRow(
						WorkspaceTarget.Distro(distro),
						distro,
						"Linux user-space inside Termux",
						enabled = phoneUsable,
						disabledHint = rowHint(),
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
		} else {
			phoneHint()?.let { hint -> optionsContainer.addView(ScreenUi.hint(context, hint, ScreenUi.MUTED)) }
		}

		updateUseButton()
	}

	/**
	 * One selectable option, or a dimmed one that says what would make it usable.
	 *
	 * A greyed row keeps its place in the list rather than disappearing: an option that vanishes reads as a bug, while one
	 * that stays and explains itself reads as a step. The hint sits under the title in the same column so it lines up with
	 * the text rather than with the radio button.
	 */
	private fun optionRow(
		choice: WorkspaceTarget,
		title: String,
		subtitle: String,
		enabled: Boolean = true,
		disabledHint: String? = null,
	): View {
		val context = this
		val row = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			isClickable = true
			setPadding(0, ScreenUi.dp(context, 6), 0, ScreenUi.dp(context, 6))
			setOnClickListener { select(choice) }
		}
		row.addView(
			RadioButton(context).apply {
				// The row owns the tap: a radio button that also handled clicks would fight the parent over which one
				// ran, and the parent's `select` is what repaints every tick.
				isClickable = false
				isChecked = choice == selection
			},
		)
		row.addView(
			LinearLayout(context).apply {
				orientation = LinearLayout.VERTICAL
				addView(
					ScreenUi.body(context, title).apply {
						setTextColor(Color.WHITE)
						setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 16f)
					},
				)
				addView(ScreenUi.body(context, subtitle))
				if (!enabled && !disabledHint.isNullOrBlank()) {
					addView(ScreenUi.hint(context, disabledHint, ScreenUi.ERROR))
				}
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		ScreenUi.setEnabled(row, enabled)
		return row
	}

	private fun select(choice: WorkspaceTarget) {
		if (choice == selection) {
			return
		}
		selection = choice
		// A folder browsed on another target means nothing here — a Termux path is not a distro path, and neither is a
		// remote one — so drop it and let the new target suggest its own.
		if (lastPrefill == null) {
			selectedRoot = null
			updateRootRow()
		}
		renderOptions()
		prefillPath(choice)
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

	/** The one line under the phone group, shown only when something about it needs explaining. */
	private fun phoneHint(): String? = when {
		checking -> "Checking what Termux can do…"
		blocker == TermuxBlocker.NONE -> null
		// Its card is the explanation for a Termux on the wrong build, and it says this in full with two buttons under it.
		termuxWrongBuild -> null
		else -> Requirements.shortMessage(blocker)
	}

	/**
	 * Whether Termux is not on this phone at all, as opposed to installed and unusable.
	 *
	 * The distinction decides how loud the screen gets, because the two states have different audiences: a visitor who has
	 * never installed Termux is being told about an app they have not decided to want, so [termuxTip] under its own group is
	 * the whole message. Someone whose phone already has it and still cannot work is in a state they believe is fine — that
	 * one needs a card saying why ([termuxWrongBuild]).
	 */
	private val termuxAbsent: Boolean get() = blocker == TermuxBlocker.NOT_INSTALLED

	/**
	 * A Termux that predates Cline's commands: installed, visible, and declaring nothing Cline can be granted.
	 *
	 * `com.termux.permission.RUN_COMMAND` has to be declared by an installed package before Android has anything to ask
	 * about, and the copy of Termux still on the Google Play Store is a snapshot from before it existed. From here that is
	 * indistinguishable from having nothing installed, except that the user can see Termux on their home screen — so this
	 * gets the red card with the release page beside it, rather than a tip about installing something they already have.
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

	/**
	 * A greyed row's reason, or nothing when something below the group already says it.
	 *
	 * Absent Termux is covered by [termuxTip]; a Termux on the wrong build is covered by its red card, which says the same
	 * one line and adds the buttons. Repeating it under every phone row is how the screen got tall in the first place.
	 */
	private fun rowHint(): String? = if (localReady || termuxAbsent || termuxWrongBuild) null else blockedHint()


	/** The short reason shown inside a greyed-out row; the full sentence and its buttons live in the card above. */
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
	 * [explicitRecheck] marks a call from the card's `Check again` as opposed to a resume. Only then does an unchanged
	 * Termux version count as an install that failed: nobody who merely walked back to this screen tried anything, and
	 * telling them their update did not land would be blaming them for not tapping a button.
	 */
	private fun checkRequirements(explicitRecheck: Boolean = false, afterProbe: () -> Unit = {}) {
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
			settleRequirements(local, localDetail(local, explicitRecheck), onDone = afterProbe)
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
	private fun localDetail(found: TermuxBlocker, explicitRecheck: Boolean): String {
		if (found != TermuxBlocker.PERMISSION_UNAVAILABLE) {
			return ""
		}
		val install = runner.install
		val seen = install?.let { it.versionName to it.lastUpdateAt }
		val unchanged = explicitRecheck && seen != null && seen == wrongBuildSeen
		wrongBuildSeen = seen
		return Requirements.wrongBuildEvidence(
			install?.let { "${it.versionName}, updated ${updateLabel(it.lastUpdateAt)}" },
			unchanged,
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
	 * The cards under the options: one per unmet requirement, required ones first.
	 *
	 * Order matters here — a missing Termux makes proot-distro and ssh unanswerable, so listing all three as separate
	 * problems would send the user chasing two install buttons that cannot work until the first thing is fixed. While
	 * something is required, only that requirement is shown; optional cards appear once commands actually run.
	 *
	 * A Termux that is not installed gets no card at all: [termuxTip] under its own group is the whole message, and the
	 * probe's "checking" line lives there too rather than twice on one screen. A Termux that *is* installed but predates the
	 * Run Command permission does get one ([termuxWrongBuild]): from the user's side nothing is missing — the app is on their
	 * home screen — so only a card naming the build explains why every phone workspace is greyed out, and it needs the
	 * release page as a button because reinstalling is the whole fix.
	 */
	private fun renderRequirements() {
		requirementsContainer.removeAllViews()

		if (termuxAbsent || checking) {
			return
		}
		if (blocker != TermuxBlocker.NONE) {
			requirementCard(
				title = if (termuxWrongBuild) "This Termux is too old for Cline" else "Termux is not ready",
				message = Requirements.message(blocker, blockerDetail),
				color = ScreenUi.ERROR,
				fixes = Requirements.fixes(blocker),
			)
			return
		}
		for (pkg in listOf(TermuxPackage.PROOT_DISTRO, TermuxPackage.OPENSSH)) {
			if (!environment.has(pkg)) {
				requirementCard(
					title = "${pkg.label} is not installed",
					message = Requirements.missingPackageMessage(pkg),
					color = ScreenUi.MUTED,
					fixes = listOf(Fix.COPY_COMMAND, Fix.RECHECK),
					pkg = pkg,
				)
			}
		}
		val broken = connections.filter { sshHealth[it.id] == ConnectionHealth.BROKEN }
		if (broken.isNotEmpty()) {
			requirementCard(
				title = if (broken.size == 1) "One SSH connection cannot be used" else "${broken.size} SSH connections cannot be used",
				message =
					broken.joinToString(" ") { it.destination() } +
						" did not accept this phone's key. Open “Manage SSH connections” and enter the password once to " +
						"authorize it — or copy that screen's public key line into the server's authorized_keys.",
				color = ScreenUi.MUTED,
				fixes = listOf(Fix.OPEN_SSH_MANAGER, Fix.RECHECK),
			)
		}
	}

	/**
	 * One unmet requirement and the buttons that fix it.
	 *
	 * Plain buttons rather than link-styled text: when a card is showing, fixing it *is* the screen's primary action —
	 * nothing else on it can proceed until it is dealt with.
	 */
	private fun requirementCard(
		title: String,
		message: String,
		color: Int,
		fixes: List<Fix>,
		pkg: TermuxPackage? = null,
	) {
		val context = this
		val card = ScreenUi.card(context)
		card.addView(
			ScreenUi.body(context, title).apply {
				setTextColor(color)
				setTypeface(typeface, android.graphics.Typeface.BOLD)
			},
		)
		card.addView(ScreenUi.body(context, message).apply { setPadding(0, ScreenUi.dp(context, 4), 0, 0) })
		if (fixes.isNotEmpty()) {
			val actions = LinearLayout(context).apply {
				// Stacked, not in a row: a permission card carries four of these, and "Copy the command and open Termux"
				// already overflowed at two. A full-width button is also the thing to tap when it is the only way forward.
				orientation = LinearLayout.VERTICAL
				gravity = Gravity.START
				setPadding(0, ScreenUi.dp(context, 4), 0, 0)
			}
			for (fix in fixes) {
				actions.addView(
					Button(context).apply {
						text = fix.label
						isAllCaps = false
						background = null
						setTextColor(ScreenUi.LINK)
						setOnClickListener { applyFix(fix, pkg) }
					},
				)
			}
			card.addView(actions)
		}
		requirementsContainer.addView(card)
	}

	/** Do what a card's button asked: leave the app for something only the user can do, or re-run the check. */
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
			// The wrong-build card's way out: this app cannot uninstall or replace another package, so the release page is
			// opened and the user does the swap. `Check again` beside it re-probes when they come back.
			// The wrong-build card's first step. The current APK cannot replace a Termux signed with a different key, so
			// removing the old one is what makes an install land at all; `Check again` then names the version that arrived.
			Fix.UNINSTALL_TERMUX -> RequirementFixes.uninstallTermux(this)
			Fix.INSTALL_TERMUX_APK -> RequirementFixes.openUrl(this, Requirements.TERMUX_GITHUB)
			// Every command that changes something is handed over rather than run: Termux only reports a `RUN_COMMAND`
			// when the process exits, so a Cline-driven install is a silent screen for minutes, and the same line pasted
			// into Termux shows its download. A card with a package on it copies that package's `pkg install`; without one
			// this is the `allow-external-apps` blocker, whose command is the fix.
			Fix.COPY_COMMAND -> {
				RequirementFixes.copyAndOpenTermux(this, pkg?.installCommand ?: Requirements.EXTERNAL_APPS_COMMAND)
				setStatus("Copied. Run it in Termux — this card clears itself when you come back.", ScreenUi.MUTED)
			}
			Fix.OPEN_SSH_MANAGER -> startActivity(Intent(this, SshConnectionsActivity::class.java))
			Fix.RECHECK -> {
				sshHealth = emptyMap()
				// Explicit, so a Termux that has not moved since the last look gets reported as an install that did not
				// land instead of the card repeating itself with no word about the tap that brought the user here.
				checkRequirements(explicitRecheck = true)
			}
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
	 * The project folder as a control rather than a line of text.
	 *
	 * A path with a chevron on the end read as part of the paragraph above it, and this is the only way onto a filesystem
	 * the app cannot reach any other way (see [FolderPickerActivity]) — so it borrows the shape of a button: outlined,
	 * lifted off the surface, rippled to its own corners, with "Browse" pinned right. The path ellipsises from the front,
	 * because the tail of it is the part worth checking.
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
				ScreenUi.dp(context, 16),
				ScreenUi.dp(context, 14),
				ScreenUi.dp(context, 12),
				ScreenUi.dp(context, 14),
			)
			layoutParams =
				LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
			addView(path)
			addView(
				TextView(context).apply {
					text = "Browse  ›"
					setTextColor(ScreenUi.LINK)
					setTypeface(typeface, android.graphics.Typeface.BOLD)
					setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 15f)
					setPadding(ScreenUi.dp(context, 12), 0, 0, 0)
				},
			)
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
	private fun profileFor(choice: WorkspaceTarget, root: String): WorkspaceProfile =
		when (choice) {
			WorkspaceTarget.Termux ->
				WorkspaceProfile(
					id = "workspace-termux",
					name = "Termux on this phone",
					kind = WorkspaceKind.TERMUX,
					workspaceRoot = root,
				)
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
					// a new workspace instead of booting against a host that is no longer configured.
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
		updateUseButton()
		setStatus(message, ScreenUi.MUTED)
	}

	private fun endWork() {
		working = false
		updateUseButton()
	}

	/**
	 * Whether the choice can be saved right now.
	 *
	 * The button is the only place a user finds out that "Use this workspace" is not available, so it follows every input:
	 * a command in flight, a probe that has not answered, or a Termux that will not answer at all.
	 */
	private fun updateUseButton() {
		if (::useButton.isInitialized) {
			useButton.isEnabled = !working && readyToChoose
		}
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

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
	}
}


