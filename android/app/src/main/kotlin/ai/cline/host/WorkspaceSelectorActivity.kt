package ai.cline.host

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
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

/**
 * Where Cline runs its commands, chosen once and remembered.
 *
 * It is a separate Activity rather than a screen inside the WebView because the reused webview knows nothing about
 * Android execution targets — every change there has to be made in shared code and mirrored by an RPC (see
 * `host/test/rpc-surface-parity.test.ts`) — and this decision exists precisely because the host must know the target
 * before the runtime starts.
 *
 * The list is what actually exists, not a form to fill in: Termux, the distros `proot-distro list` reports, and the SSH
 * connections saved in [SshConnectionStore]. Installing a distro or saving a host happens in [DistroManagerActivity] and
 * [SshConnectionsActivity], which is why each group ends in a "Manage …" action. An option that cannot work — a distro
 * that is not installed, a host whose key was never authorized — has no business being selectable.
 *
 * What cannot work stays on screen, greyed out, with the reason and the fix next to it ([Requirements] decides which of
 * the three layers failed; [renderRequirements] turns that into a card with buttons). Hiding an unavailable option would
 * leave someone hunting for the workspace they know is configured, and a disabled control with no explanation reads as a
 * broken app. Termux itself being unusable switches the whole screen off, because there is nothing to choose until it is
 * fixed; a missing `proot-distro` or `ssh` switches off only the group that needs it.
 *
 * Views are built in code, as in [MainActivity]: the app carries no layout XML and no Material dependency, only
 * appcompat, so plain widgets on a dark surface are what matches the rest of the app.
 */
class WorkspaceSelectorActivity : AppCompatActivity() {

	companion object {
		private const val TAG = "ClineWorkspacePicker"
	}

	private val store by lazy { WorkspaceStore(this) }
	private val sshStore by lazy { SshConnectionStore(this) }

	/**
	 * Assigned in `onCreate`, not as a property initializer: an Activity's base context does not exist until Android
	 * attaches it, and constructing the runner (which reads `applicationContext`) any earlier crashes with a null
	 * `getApplicationContext()` before the screen has drawn a single frame.
	 */
	private lateinit var runner: TermuxUiRunner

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

	/** Why nothing can run, or [TermuxBlocker.NONE]. Every control on the screen hangs off this one flag. */
	private var blocker: TermuxBlocker = TermuxBlocker.NONE

	/** The command's own complaint, shown under the blocker's sentence so a failure is not reduced to a guess. */
	private var blockerDetail = ""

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
		setContentView(buildView())
		installBackNavigation()
		// Ask on open, not only from the card's button: on a fresh install this is the screen that decides whether
		// anything can run, and answering one dialog is cheaper than reading a card about it. [MainActivity] holds its
		// own request back while this screen is up so the two do not answer each other with no dialog at all.
		RunCommandPermission.request(this)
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

	override fun onDestroy() {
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
				"Cline reads files, runs git and executes commands in one of these places. Your conversations and " +
					"settings stay the same whichever you choose.",
			),
		)

		// Where a missing requirement is explained and fixed, above the options it greys out: the reason has to be where it
		// is read before the dimmed row, or the screen looks broken rather than waiting for something.
		requirementsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(requirementsContainer)

		optionsContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(optionsContainer)

		column.addView(ScreenUi.sectionLabel(context, "Project folder"))
		column.addView(
			ScreenUi.body(
				context,
				"Commands start here. Browse the target and pick a folder; Cline creates it if it is not there yet.",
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
		val usable = readyToChoose
		// Browsing lists the chosen target through Termux, so a blocked environment blocks the folder control too — and a
		// dimmed button says that better than one that answers with an error.
		ScreenUi.setEnabled(rootButton, usable)

		optionsContainer.addView(ScreenUi.sectionLabel(context, "On this phone"))
		optionsContainer.addView(
			optionRow(
				WorkspaceTarget.Termux,
				"Termux",
				ClineHostEngine.DEFAULT_WORKSPACE_ROOT,
				enabled = usable,
				disabledHint = if (usable) null else blockedHint(),
			),
		)

		optionsContainer.addView(ScreenUi.sectionLabel(context, "Linux distro inside Termux"))
		when {
			checking -> optionsContainer.addView(ScreenUi.body(context, "Checking which distros are installed…"))
			// No rows, because there is nothing to list without proot-distro. The card above carries the install action;
			// this line only points at it, so the group is not simply empty with no explanation.
			!environment.prootDistro -> optionsContainer.addView(
				ScreenUi.body(context, "Install proot-distro in Termux to work inside a Linux distro."),
			)
			environment.distros.isEmpty() -> optionsContainer.addView(
				ScreenUi.body(context, "No distros installed yet. Add one and it appears here."),
			)
			else -> for (distro in environment.distros) {
				optionsContainer.addView(
					optionRow(
						WorkspaceTarget.Distro(distro),
						distro,
						"Linux user-space on this phone, through proot-distro",
						enabled = usable,
						disabledHint = if (usable) null else blockedHint(),
					),
				)
			}
		}
		optionsContainer.addView(
			ScreenUi.linkButton(context, "+ Manage Linux distros") {
				startActivity(Intent(context, DistroManagerActivity::class.java))
			}.also { ScreenUi.setEnabled(it, usable) },
		)

		optionsContainer.addView(ScreenUi.sectionLabel(context, "Remote machine over SSH"))
		when {
			!environment.ssh -> optionsContainer.addView(
				ScreenUi.body(context, "Install the OpenSSH client in Termux to work on another machine."),
			)
			connections.isEmpty() -> optionsContainer.addView(
				ScreenUi.body(context, "No SSH connections saved yet. Add one and it appears here."),
			)
			else -> for (connection in connections) {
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
						// Only a server that actually said no takes the option away. A probe that never ran (Termux busy
						// with something the user asked for, or the screen left mid-flight) leaves the row selectable:
						// greying out a working connection on a missed answer is worse than letting one command fail.
						enabled = usable && health != ConnectionHealth.BROKEN,
						disabledHint = when {
							!usable -> blockedHint()
							health == ConnectionHealth.BROKEN ->
								"Enter this server's password once under “Manage SSH connections” to authorize this " +
									"phone's key."
							else -> null
						},
					),
				)
			}
		}
		optionsContainer.addView(
			ScreenUi.linkButton(context, "+ Manage SSH connections") {
				startActivity(Intent(context, SshConnectionsActivity::class.java))
			}.also { ScreenUi.setEnabled(it, usable) },
		)
		if (readyToChoose && environment.ssh && connections.isNotEmpty()) {
			optionsContainer.addView(
				ScreenUi.linkButton(context, "Check the saved connections again") {
					sshHealth = emptyMap()
					renderOptions()
					probeConnections(0)
				},
			)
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
	 * Whether anything on this screen can be chosen yet.
	 *
	 * False while the probe is in flight as well as when it failed: an option offered before its target has been checked
	 * can be tapped, and a tap that turns into "cannot enter workspace" costs more than a second of dimmed rows. The probe
	 * answers in well under a second on a working device, so this is rarely noticed — only when something is wrong, which
	 * is exactly when it matters.
	 */
	private val readyToChoose: Boolean get() = !checking && blocker == TermuxBlocker.NONE

	/**
	 * A health check owns Termux right now, so nothing else should ask it for anything.
	 *
	 * [TermuxUiRunner] answers an overlapping request with a refusal instead of queueing it — right for the runtime, wrong
	 * for this screen, where the collision would otherwise be reported as though the workspace itself had failed.
	 */
	private val probingSsh: Boolean get() = sshHealth.values.any { it == ConnectionHealth.CHECKING }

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
		if (local != null) {
			settleRequirements(
				local,
				if (local == TermuxBlocker.PERMISSION_UNAVAILABLE) declaration.problem().orEmpty() else "",
				onDone = afterProbe,
			)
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

	private fun settleRequirements(found: TermuxBlocker, detail: String, onDone: () -> Unit) {
		checking = false
		blocker = found
		blockerDetail = detail
		environment = Requirements.Environment.UNKNOWN
		renderOptions()
		onDone()
	}

	/**
	 * The cards above the options: one per unmet requirement, required ones first.
	 *
	 * Order matters here — a missing Termux makes proot-distro and ssh unanswerable, so listing all three as separate
	 * problems would send the user chasing two install buttons that cannot work until the first thing is fixed. While
	 * something is required, only that requirement is shown; optional cards appear once commands actually run.
	 */
	private fun renderRequirements() {
		val context = this
		requirementsContainer.removeAllViews()

		if (blocker != TermuxBlocker.NONE) {
			requirementCard(
				title = "Termux is not ready",
				message = Requirements.message(blocker, blockerDetail),
				color = ScreenUi.ERROR,
				fixes = Requirements.fixes(blocker),
			)
			return
		}
		if (checking) {
			requirementsContainer.addView(ScreenUi.hint(context, "Checking Termux…"))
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
						"authorize it — or add ~/.ssh/" + broken.first().keyFileName + ".pub to the server yourself.",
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
			Fix.INSTALL_TERMUX -> RequirementFixes.openUrl(this, Requirements.TERMUX_FDROID)
			Fix.INSTALL_TERMUX_GITHUB -> RequirementFixes.openUrl(this, Requirements.TERMUX_GITHUB)
			// A request that did not go out has to say so: Android refuses to ask twice inside a breath, and once it has
			// remembered a refusal it answers without any dialog — either way the tap would otherwise look dead. Already
			// granted is its own case, or a stale card would be answered with a refusal message.
			Fix.GRANT_PERMISSION -> when {
				RunCommandPermission.isGranted(this) -> checkRequirements()
				!RunCommandPermission.request(this) -> permissionStalled()
			}
			Fix.OPEN_PERMISSION_SETTINGS -> RequirementFixes.openPermissionSettings(this)
			Fix.OPEN_TERMUX -> RequirementFixes.openTermux(this)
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
				checkRequirements()
			}
		}
	}

	/**
	 * Ask each saved SSH connection, in turn, whether this phone's key gets in.
	 *
	 * Sequential because Termux answers one command at a time — [TermuxUiRunner] refuses an overlapping request rather than
	 * queueing it — and background because a switched-off box spends its whole connect timeout saying so: rows repaint as
	 * answers arrive instead of the screen waiting on the slowest host.
	 *
	 * A refused command (the user started something of their own) leaves that connection unprobed and stops the chain,
	 * rather than judging every server by a collision.
	 */
	private fun probeConnections(index: Int) {
		if (!readyToChoose || !environment.ssh || working) {
			return
		}
		val pending = connections.drop(index).firstOrNull { sshHealth[it.id] == null } ?: return
		sshHealth = sshHealth + (pending.id to ConnectionHealth.CHECKING)
		renderOptions()
		runner.run(
			SshTarget.probeScript(pending, SshTarget.HEALTH_CONNECT_TIMEOUT_SECONDS),
			Requirements.SSH_PROBE_TIMEOUT_MS,
		) { output ->
			if (output.failure != null) {
				// The command never ran, which says nothing about the server: put the row back to unprobed and stop here.
				sshHealth = sshHealth - pending.id
				renderOptions()
				return@run
			}
			val accepted = output.stdout.contains(SshTarget.KEY_ACCEPTED)
			sshHealth = sshHealth + (pending.id to if (accepted) ConnectionHealth.WORKING else ConnectionHealth.BROKEN)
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
		// Termux answers one command at a time, and a health check is already using it: say so instead of reporting the
		// refusal as a failure to reach the target.
		if (probingSsh) {
			setStatus("Checking the saved SSH connections — type the folder for now, or pick another workspace.", ScreenUi.MUTED)
			return
		}
		beginWork("Asking ${label(choice)} where its home directory is…")
		runner.run(TargetCommands.homeProbe(choice)) { output ->
			endWork()
			val home = output.stdout.trim().lines().lastOrNull { it.startsWith("/") }
			if (output.ok && home != null) {
				setStatus("", ScreenUi.MUTED)
				setPrefill(if (home == "/") "/cline-workspace" else home.trimEnd('/') + "/cline-workspace")
			} else {
				setStatus(
					"Could not reach ${label(choice)} to suggest a folder. Tap the folder row to browse anyway, or type " +
						"a path: " + output.detail(),
					ScreenUi.ERROR,
				)
			}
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
		if (probingSsh) {
			setStatus("Wait for the SSH connection check to finish, then choose again.", ScreenUi.MUTED)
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
		runner.run(TargetCommands.ensureFolder(selection, root)) { output ->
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

	/** Refuse an action that needs Termux, naming the gate that is shut instead of failing silently. */
	private fun guardBlocked(): Boolean {
		if (readyToChoose) {
			return false
		}
		setStatus(
			Requirements.message(blocker, blockerDetail).ifBlank { "Checking what Termux can do — try again in a moment." },
			ScreenUi.ERROR,
		)
		return true
	}

	/**
	 * Why the currently selected row cannot be used, or null when it can.
	 *
	 * Only SSH has a per-row failure that outlives the probe — everything else is decided by the group being available at
	 * all — but this is written as a `when` so the next one (a distro whose login fails, say) lands here rather than in a
	 * second place that decides whether [confirm] may run.
	 */
	private fun selectionProblem(): String? {
		if (!readyToChoose) {
			return blockedHint()
		}
		return when (val choice = selection) {
			is WorkspaceTarget.Connection ->
				if (sshHealth[choice.connection.id] == ConnectionHealth.BROKEN) {
					"${choice.connection.destination()} does not accept this phone's key. Authorize it under \"Manage SSH " +
						"connections\", or choose another workspace."
				} else {
					null
				}
			else -> null
		}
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
	 * Explain a grant that could not be asked for, rather than repainting the card and waiting for another tap.
	 *
	 * Android answers a `RUN_COMMAND` request with no dialog once it has remembered a refusal, or when no installed app
	 * declares the permission as a runtime one. From here both look like a dead button; they have different fixes — the
	 * permission page for one, a current Termux build for the other — so [RequirementFixes.permissionStallMessage] picks
	 * from the declaration instead of guessing.
	 */
	private fun permissionStalled() {
		val message = RequirementFixes.permissionStallMessage(RunCommandPermission.declaration(this))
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


