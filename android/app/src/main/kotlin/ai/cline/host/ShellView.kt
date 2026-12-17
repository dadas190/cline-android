package ai.cline.host

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewParent
import android.text.Editable
import android.text.TextUtils
import android.text.TextWatcher
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.TextView
import androidx.core.view.isVisible
import kotlin.math.abs

/**
 * The shell page: a command line for the workspace this profile points at — Termux on the phone, a proot distro, or
 * a machine over SSH — with the system keyboard and a row of special keys above it.
 *
 * **Two shells live on this page, and the workspace picks.** An SSH workspace gets a real terminal: a pty-backed
 * shell channel ([TerminalSession]), its output drawn cell by cell by [TerminalView] from the escape-sequence
 * parser in [TerminalEmulator] — `top`, `htop` and `vim` work, the caret blinks, and the chip row and keyboard feed
 * the byte sequences a terminal hand expects. The terminal is opened by hand, never on arrival: a Connect button
 * opens the first shell, "+ new" opens more, and numbered tabs switch between them — each shell on a session of
 * its own, so the agent's connection churn (a command that finds its session dead, an engine restart, a forgotten
 * connection) cannot take an open shell down with it. Everything else — Termux's `RUN_COMMAND` and proot both hand
 * over a whole buffer and have no stdin to speak into — keeps the one-shot line this page grew up with: type a
 * command, press enter, see what it printed, walk back through history, and edit the line with the bindings a shell
 * hand already knows ([ShellReadline]). Pretending a pipe is a pty would mean drawing a fake prompt and lying about
 * interactivity, so the page says what each transport can do and does exactly that.
 *
 * The special-key row is where the phone keyboard's weaknesses actually are. Arrows, PgUp/PgDn and friends are one
 * tap away instead of two, ctrl/alt go sticky so ctrl-A or alt-D reach the line, and the characters every shell needs
 * but no keyboard surfaces (`/ - | > & ; ' " $ ~ .`) sit on chips. Hold any chip and drag to rearrange the row — the
 * order is remembered per phone, not per command.
 *
 * While a command is in flight the input stays usable but runs are refused one at a time: the transports behind this
 * are serial, and a shell that fires two commands into one queue would interleave their output. Ctrl-C abandons the
 * running command's *output* — the far side finishes or times out on its own, and saying so is more honest than a
 * cancel button that cannot cancel.
 */
class ShellView(context: Context) : LinearLayout(context) {

	private companion object {
		const val PREFS_NAME = "cline_shell"
		const val KEY_ORDER = "special_keys"

		/** Longer than the file operations' budget: a shell is where `apt install` and friends happen. */
		const val SHELL_TIMEOUT_MS = 60_000L

		/** History and scrollback are both capped — a shell left open all day should not own the heap. */
		const val HISTORY_LIMIT = 100
		const val MAX_BLOCKS = 400

		/** How much of one command's stdout the scrollback renders; the transport's caps shape what arrives. */
		const val MAX_OUTPUT_DISPLAY = 64_000

		/** A cap on open shells: each one is a session, a screen and a watcher thread, and closing them at
		 *  will is the escape hatch — not a reason to hold the phone's memory for a forgotten tab. */
		const val MAX_SHELLS = 8

		/** The diagnostic line's one switch. It earned its place during the typing-does-nothing hunt — the
		 *  counters were the page's own evidence when every code path checked out on paper — and that bug is
		 *  fixed, so the line is hidden by default. Flip this when the next mystery needs the evidence back;
		 *  the counters keep collecting either way, they just are not rendered. */
		const val SHELL_DIAG = false
	}

	private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	private var commandsRef: WorkspaceCommands? = null
	private var target: WorkspaceTarget? = null

	/** Command history: newest last, [historyIndex] one past the end while a fresh command is being typed. */
	private val history = mutableListOf<String>()
	private var historyIndex = 0
	private var draftBeforeHistory = ""

	/** The sticky ctrl and alt chips: off, armed for the next key, or locked until tapped again. */
	private var ctrlState = StickyModifier.State.OFF
	private var altState = StickyModifier.State.OFF

	private val ctrlActive: Boolean get() = StickyModifier.combinesKey(ctrlState)
	private val altActive: Boolean get() = StickyModifier.combinesKey(altState)
	private var running = false

	/** Bumped on every run and on every rebind, so an answer from a command nobody is waiting for lands nowhere. */
	private var generation = 0

	// ——— Terminal mode: the grid page every workspace with a profile gets ———
	// Opened by hand, never on arrival: a shell that connects itself eats a session before anyone asked for
	// one, and the shells that result are the user's to number, switch between, and close. An SSH workspace
	// carries a pty; a Termux-backed workspace carries the loopback socket shell (SocketShell) — a live
	// shell without a pty, which is the honest most the far side can be given without installing anything
	// there.
	private var terminalMode = false
	private var terminalTarget: WorkspaceTarget? = null

	/** One open shell: its screen, its session, and the state the status line reads. */
	private class ShellTab(val number: Int, val view: TerminalView) {
		lateinit var session: TerminalSession
		var state: TerminalSession.State = TerminalSession.State.Connecting
		// ——— Diagnostics: the counters renderDiag reads. Volatile because the recv counter is written from
		// JSch's reader thread; a stale read would be a wrong number on a diagnostic line, nothing more.
		@Volatile var diagKeys = 0
		@Volatile var diagSent = 0L
		@Volatile var diagRecv = 0L
		@Volatile var diagWriteErr: String? = null
		var diagGrid = "–"
	}
	private val shells = mutableListOf<ShellTab>()
	private var activeShell = -1
	private var nextShellNumber = 1

	/**
	 * The connect state's one job is to answer what the bare [connectButton] leaves open: *connect where,
	 * and open what?* The picker's own server glyph and the connection's name, the address underneath, and
	 * one sentence that makes the button unambiguous. It exists only before the first shell — once a shell
	 * is on screen the grid is the page and the toolbar's pinned label carries the address — so it never
	 * costs the terminal a row.
	 */
	private val sshIntroTitle = TextView(context).apply {
		setTextColor(Color.WHITE)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
		typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
		maxLines = 1
		ellipsize = TextUtils.TruncateAt.END
	}
	private val sshIntroDest = TextView(context).apply {
		setTextColor(ScreenUi.MUTED)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
		typeface = Typeface.MONOSPACE
		maxLines = 2
		ellipsize = TextUtils.TruncateAt.END
	}
	private val sshIntroHint = ScreenUi.body(context, "Connect opens a shell on that machine.")
	private val sshIntro = LinearLayout(context).apply {
		orientation = VERTICAL
		isVisible = false
		val headerRow = LinearLayout(context).apply {
			orientation = HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			addView(ScreenUi.statusIcon(context, R.drawable.ic_server, ScreenUi.LINK, "", sizeDp = 22))
			addView(
				sshIntroTitle,
				LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply {
					marginStart = ScreenUi.dp(context, 10)
				},
			)
		}
		addView(headerRow)
		addView(
			sshIntroDest,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 4)
			},
		)
		addView(
			sshIntroHint,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 8)
			},
		)
	}

	private val connectButton = ScreenUi.primaryButton(context, "Connect") { openShell() }
	private val tabScrollView = HorizontalScrollView(context)
	private val tabRow = LinearLayout(context)
	private val terminalHost = FrameLayout(context)

	/** The page title — one of the two lines the terminal mode retires: the grid is the page, and the
	 *  toolbar below says everything the title and the lede used to stack. */
	private val headingView = ScreenUi.heading(context, "Shell")

	/** Where you are, pinned to the toolbar's right end: user@host:port, small and muted, ellipsized only
	 *  when the host itself is longer than the strip allows. The thing you never want to scroll out of
	 *  sight does not scroll — the tabs give it room by giving up their own. */
	private val connLabel = TextView(context).apply {
		setTextColor(ScreenUi.MUTED)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
		maxLines = 1
		ellipsize = TextUtils.TruncateAt.END
		gravity = Gravity.END
		isFocusable = false
		maxWidth = ScreenUi.dp(context, 168)
		setPadding(ScreenUi.dp(context, 10), 0, 0, 0)
	}

	/** The page's whole top chrome in one row: the scrollable tabs on the left, where-you-are pinned right.
	 *  Terminal mode shows this and hides the title and the lede; the command mode keeps its title and
	 *  never shows the toolbar — there are no shells there to tab between. */
	private val toolbarRow = LinearLayout(context).apply {
		orientation = HORIZONTAL
		gravity = Gravity.CENTER_VERTICAL
		isVisible = false
		addView(
			tabScrollView,
			LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f),
		)
		addView(connLabel, LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
	}

	/** The loud face of a dead shell: a scrim over the grid, which shell it is, the reason in the far side's
	 *  own words, and the one tap that starts it over. The auto-reconnect that used to chase a dying link is
	 *  gone — a shell the user has to look at is a shell the user owns. */
	private val overlayWarning = TextView(context).apply {
		text = "⚠"
		setTextColor(ScreenUi.ERROR)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 40f)
		gravity = Gravity.CENTER
	}
	private val overlayTitle = TextView(context).apply {
		text = "Connection closed"
		setTextColor(Color.WHITE)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
		typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
		gravity = Gravity.CENTER
		setPadding(0, ScreenUi.dp(context, 10), 0, 0)
	}
	private val overlayTarget = TextView(context).apply {
		setTextColor(ScreenUi.MUTED)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
		gravity = Gravity.CENTER
		setPadding(0, ScreenUi.dp(context, 6), 0, 0)
	}
	private val overlayReason = TextView(context).apply {
		setTextColor(ScreenUi.MUTED)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
		gravity = Gravity.CENTER
		setPadding(0, ScreenUi.dp(context, 4), 0, 0)
		maxLines = 5
		ellipsize = TextUtils.TruncateAt.END
	}
	private val overlayReconnect = ScreenUi.primaryButton(context, "Reconnect") {
		// The overlay only ever shows for the shell on screen — the tap belongs to whichever tab that is now.
		shells.getOrNull(activeShell)?.let { tab ->
			if (tab.state is TerminalSession.State.Ended) reconnectShell(tab)
		}
	}
	private val connOverlay = LinearLayout(context).apply {
		orientation = VERTICAL
		gravity = Gravity.CENTER
		// A scrim, not a replacement: the dead grid stays faintly visible underneath — the thing that died is
		// still the thing being talked about. Clickable, so a tap lands here and not on the grid underneath.
		setBackgroundColor((ScreenUi.SURFACE and 0x00FFFFFF) or (0xEA shl 24))
		setPadding(
			ScreenUi.dp(context, 24),
			ScreenUi.dp(context, 24),
			ScreenUi.dp(context, 24),
			ScreenUi.dp(context, 24),
		)
		isClickable = true
		isVisible = false
		addView(overlayWarning)
		addView(overlayTitle)
		addView(overlayTarget)
		addView(overlayReason)
		addView(
			overlayReconnect,
			LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 20)
			},
		)
	}

	/** Guards the TextWatcher against its own clearing: feeding a keystroke to the pty must not re-enter as text. */
	private var suppressingTextWatcher = false

	// ——— The pieces ———
	private val ledeView = ScreenUi.lede(context, "Choose a workspace first…")
	private val statusView = ScreenUi.body(context, "").apply {
		setPadding(0, ScreenUi.dp(context, 8), 0, 0)
		isVisible = false
	}
	/** Live counters for the open shell — what the keyboard committed, what left for the far side, what came
	 *  back, the grid's shape, and the state — the page's own evidence when a keystroke seems to vanish.
	 *  The line they feed is hidden unless [SHELL_DIAG] is on; the counters keep collecting regardless. */
	private val diagView = TextView(context).apply {
		setTextColor(ScreenUi.MUTED)
		setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
		isVisible = false
	}
	private var diagTicking = false
	private val diagTicker = object : Runnable {
		override fun run() {
			renderDiag()
			postDelayed(this, 500)
		}
	}
	private val outputScroll = ScrollView(context)
	private val outputContainer = LinearLayout(context)
	private val specialScrollView = HorizontalScrollView(context)
	private val specialRow = LinearLayout(context)
	private val inputField = ScreenUi.field(context, "command…")
	private val runButton = ScreenUi.iconButton(context, R.drawable.ic_chevron_right, "Run") {
		// Enter, in both modes: run the line, or send CR down the pty.
		if (terminalMode) sendToTerminal("\r") else runCommand(inputField.text.toString())
	}
	private val inputRow = buildInputRow()

	/** The chip currently being dragged, or null. Its key rides along as the view's tag. */
	private var draggingChip: TextView? = null

	/**
	 * The row-scroll proxy's state: a horizontal drag that starts on a chip pans the chip row itself,
	 * because a chip is clickable and would otherwise swallow the gesture whole. [chipScrollDownX/Y] is
	 * where the finger landed, [chipScrollLastX] the previous move (the pan is a delta), and
	 * [chipScrollActive] says the gesture has crossed the slop bar horizontally and is a row scroll now.
	 */
	private var chipScrollDownX = 0f
	private var chipScrollDownY = 0f
	private var chipScrollLastX = 0f
	private var chipScrollActive = false
	private val chipScrollSlop = ViewConfiguration.get(context).scaledTouchSlop

	init {
		orientation = VERTICAL
		setBackgroundColor(ScreenUi.SURFACE)
		setPadding(
			ScreenUi.dp(context, 20),
			ScreenUi.dp(context, 18),
			ScreenUi.dp(context, 20),
			ScreenUi.dp(context, 10),
		)

		addView(headingView)
		addView(ledeView)
		addView(statusView)
		addView(
			diagView,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 4)
			},
		)

		// The connect state's context block: shown by [enterConnectState], hidden the moment a shell is on
		// screen ([activateShell]) or the page leaves terminal mode ([bind]).
		addView(
			sshIntro,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 4)
			},
		)

		// The manual door: nothing opens itself on an SSH workspace — this button is the difference between a
		// shell the user opened and a shell that opened itself.
		connectButton.isVisible = false
		addView(
			connectButton,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 12)
			},
		)
		// The tab row: one numbered chip per open shell, then "+ new" and "close" — the controls that are never
		// a shell. Same pager conflict as the special-key row, same claim: horizontal gestures here stay here.
		tabScrollView.isHorizontalScrollBarEnabled = false
		tabScrollView.isVisible = false
		tabScrollView.setOnTouchListener { _, event ->
			when (event.actionMasked) {
				MotionEvent.ACTION_DOWN -> {
					gestureGateAbove()?.claimForPage()
					tabScrollView.parent?.requestDisallowInterceptTouchEvent(true)
				}
				MotionEvent.ACTION_MOVE ->
					tabScrollView.parent?.requestDisallowInterceptTouchEvent(true)
				MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL ->
					tabScrollView.parent?.requestDisallowInterceptTouchEvent(false)
			}
			false
		}
		tabScrollView.addView(
			tabRow,
			FrameLayout.LayoutParams(
				FrameLayout.LayoutParams.WRAP_CONTENT,
				FrameLayout.LayoutParams.WRAP_CONTENT,
			),
		)
		addView(
			toolbarRow,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 8)
			},
		)

		outputContainer.orientation = VERTICAL
		outputScroll.addView(
			outputContainer,
			FrameLayout.LayoutParams(
				FrameLayout.LayoutParams.MATCH_PARENT,
				FrameLayout.LayoutParams.WRAP_CONTENT,
			),
		)
		outputScroll.isFillViewport = true
		addView(outputScroll, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f))

		// The terminal bodies: one view per open shell, stacked in a host with the active one showing. Built
		// on demand — the Connect button opens the first, "+ new" opens the rest.
		addView(terminalHost, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f))

		specialScrollView.isHorizontalScrollBarEnabled = false
		// The pager's RecyclerView and this row want the same horizontal gesture, and a fast fling on the row
		// was being stolen by the pager — which then snapped back at the last page, leaving the row looking
		// broken. Two locks, because one is not enough: the row's own disallow-intercept (re-asserted on
		// every move), and the gate's page claim from the moment the finger lands. The claim is the one that
		// holds — a fling on the row is a fast sideways gesture, exactly what the gate lifts, and the gate
		// decides to lift above the pager's RecyclerView, before the event ever reaches this listener, so the
		// row's own re-assertion always arrives one event too late. A claimed gesture is never lifted,
		// whatever the finger's speed: horizontal gestures inside the row scroll the row, full stop.
		specialScrollView.setOnTouchListener { _, event ->
			when (event.actionMasked) {
				MotionEvent.ACTION_DOWN -> {
					gestureGateAbove()?.claimForPage()
					specialScrollView.parent?.requestDisallowInterceptTouchEvent(true)
				}
				MotionEvent.ACTION_MOVE ->
					specialScrollView.parent?.requestDisallowInterceptTouchEvent(true)
				MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL ->
					specialScrollView.parent?.requestDisallowInterceptTouchEvent(false)
			}
			false
		}
		specialScrollView.addView(
			specialRow,
			FrameLayout.LayoutParams(
				FrameLayout.LayoutParams.WRAP_CONTENT,
				FrameLayout.LayoutParams.WRAP_CONTENT,
			),
		)
		addView(
			specialScrollView,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 10)
			},
		)
		buildSpecialRow()

		inputField.apply {
			typeface = Typeface.MONOSPACE
			setImeOptions(EditorInfo.IME_ACTION_DONE)
			background = null
			setOnEditorActionListener { _, _, _ ->
				if (terminalMode) sendToTerminal("\r") else runCommand(inputField.text.toString())
				true
			}
			// Terminal mode: the field is a keyboard capture, not an editor. Whatever the IME commits is stdin —
			// sent, then cleared, so the far side's own echo is the only thing on screen. (A composing IME that
			// edits text in place — CJK pinyin and the like — fights this; typing does not.)
			addTextChangedListener(object : TextWatcher {
				override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
				override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
				override fun afterTextChanged(text: Editable?) {
					if (!terminalMode || suppressingTextWatcher) return
					val typed = text?.toString().orEmpty()
					if (typed.isEmpty()) return
					shells.getOrNull(activeShell)?.let { it.diagKeys++ }
					suppressingTextWatcher = true
					inputField.setText("")
					inputField.setSelection(0)
					suppressingTextWatcher = false
					when {
						ctrlActive -> {
							for (ch in typed) sendToTerminalBytes(TerminalKeys.controlBytes(ch))
							consumeModifiers()
						}
						altActive -> {
							sendToTerminalBytes(TerminalKeys.altBytes(typed))
							consumeModifiers()
						}
						else -> sendToTerminal(typed)
					}
				}
			})
		}
		// Ctrl/alt combos reach the line through key events. Soft keyboards that commit text instead of sending key
		// events (most of them, for letters) simply type the character — the sticky modifier waits, and tapping it
		// again lets go. Hardware keyboards get the full set.
		inputField.setOnKeyListener(object : View.OnKeyListener {
			override fun onKey(v: View, keyCode: Int, event: KeyEvent): Boolean {
				if (terminalMode) {
					// One act per press: the listener sees the key's release as well, and every branch
					// below acts on whatever event arrives — so a single PgUp walked two pages and a
					// single Enter sent two CRs (measured on device: eleven bytes sent for nine
					// characters and one Enter). Consuming the release keeps one press equal to one act.
					if (event.action != KeyEvent.ACTION_DOWN) return true
					// Terminal mode owns the key: control combos become control bytes, arrows and friends become
					// their CSI sequences, and anything unmapped falls through to the field — and then to the
					// TextWatcher, which is where typed characters go.
					val ctrlHeld = ctrlActive || event.isCtrlPressed
					val altHeld = altActive || event.isAltPressed
					if (keyCode in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z && (ctrlHeld || altHeld)) {
						val letter = ('A' + (keyCode - KeyEvent.KEYCODE_A)).lowercaseChar()
						val bytes = if (ctrlHeld) {
							TerminalKeys.controlBytes(letter)
						} else {
							TerminalKeys.altBytes(letter.toString())
						}
						sendToTerminalBytes(bytes)
						consumeModifiers()
						return true
					}
					// PgUp/PgDn walk the view's history when there is any — the same rule the chip row
					// follows — and only then become the paging sequences a full-screen program expects.
					if (keyCode == KeyEvent.KEYCODE_PAGE_UP || keyCode == KeyEvent.KEYCODE_PAGE_DOWN) {
						if (scrollTerminalHistory(back = keyCode == KeyEvent.KEYCODE_PAGE_UP)) {
							consumeModifiers()
							return true
						}
					}
					val sequence = TerminalKeys.keySequence(keyCode, ctrlActive) ?: return false
					sendToTerminalBytes(sequence)
					consumeModifiers()
					return true
				}
				if (keyCode !in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z) return false
				val letter = ('A' + (keyCode - KeyEvent.KEYCODE_A)).lowercaseChar()
				if (ctrlActive) {
					consumeModifiers()
					return handleControlLetter(letter)
				}
				if (altActive) {
					consumeModifiers()
					ShellReadline.altActionFor(letter)?.let { action ->
						applyEdit(ShellReadline.apply(currentEdit(), action))
					}
					return true
				}
				return false
			}
			// onKeyMultiple and onKeyLongPress keep the platform's defaults — this listener only cares about
			// single key presses, and the defaults (API 29+) already answer false for everything else.
		})

		addView(
			inputRow,
			LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 4)
			},
		)
	}

	private fun buildInputRow(): View =
		LinearLayout(context).apply {
			orientation = HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			addView(inputField, LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
			addView(runButton)
		}

	/**
	 * Point this page at a workspace, or at nothing. Mirrors [FileManagerView.bind]: a null target is a state to
	 * explain, not a crash to risk — and the two dead ends (never chose one vs. forgot the SSH connection) get
	 * different words, because only one of them is a repair the picker can finish.
	 *
	 * Rebinding abandons any in-flight command's output: the late answer would be noise dressed up as a result.
	 */
	fun bind(commands: WorkspaceCommands, target: WorkspaceTarget?, profile: WorkspaceProfile?) {
		// A rebind owns the screen: every open shell from the previous workspace goes with it, session and all.
		closeAllShells()
		commandsRef = commands
		this.target = target
		generation++
		running = false
		clearModifiers()
		updateRunningState()

		if (target != null && profile != null) {
			// A workspace with a profile arms the terminal page — and waits. The shell opens when the user
			// says so: SSH's pty over jsch for a remote machine, and the loopback socket shell for a
			// Termux-backed workspace, where the shell lives on this phone.
			armTerminalMode(target)
			return
		}
		// Back to the one-shot line — the page a workspace whose profile is gone falls back to.
		terminalMode = false
		applyTerminalInputAnchor(false)
		headingView.isVisible = true
		ledeView.isVisible = true
		toolbarRow.isVisible = false
		terminalHost.isVisible = false
		connectButton.isVisible = false
		tabScrollView.isVisible = false
		sshIntro.isVisible = false
		setPageControls(true)
		outputScroll.isVisible = true
		runButton.contentDescription = "Run"
		inputField.hint = "command…"

		if (target == null || profile == null) {
			ledeView.text = "No workspace is connected right now."
			setStatus(
				if (profile != null) {
					"The workspace \"${profile.name}\" cannot be reached right now — its connection may have been " +
						"forgotten. Choose it again from the workspace picker."
				} else {
					"Choose a workspace first — the shell runs commands where that workspace lives."
				},
				ScreenUi.MUTED,
			)
			inputField.isEnabled = false
			updateRunningState()
			return
		}
		inputField.isEnabled = true
		updateRunningState()
		ledeView.text = "${profile.name} · ${TargetCommands.label(target)}"
		setStatus("", ScreenUi.MUTED)
	}

	// ——— Terminal mode ———

	/**
	 * Point the page at a workspace without opening anything: the shell is the user's to start. The old
	 * behaviour — a channel the moment the page bound — ate a session before anyone asked for one, and died
	 * with every connection churn the agent causes. The Connect button is the difference between a shell the
	 * user opened and a shell that opened itself.
	 */
	private fun armTerminalMode(target: WorkspaceTarget) {
		terminalMode = true
		terminalTarget = target
		applyTerminalInputAnchor()
		// The title and the lede that used to stack above the page are retired here — the grid is the page.
		// Until the first shell opens, the intro above the Connect button carries the address; once one is
		// open, the toolbar's pinned label takes over and the intro hides.
		headingView.isVisible = false
		ledeView.isVisible = false
		val connection = (target as? WorkspaceTarget.Connection)?.connection
		sshIntroTitle.text = if (connection != null) "SSH · ${connection.name}" else "Shell · ${TargetCommands.label(target)}"
		sshIntroDest.text = when (target) {
			is WorkspaceTarget.Termux -> "a live bash on this phone"
			is WorkspaceTarget.Distro -> "a live shell inside the ${target.name} guest"
			is WorkspaceTarget.Connection -> target.connection.destination()
		}
		sshIntroHint.text =
			if (connection != null) "Connect opens a shell on that machine."
			else "Connect opens a live shell — commands, cd and history stick between them."
		connLabel.text = TargetCommands.label(target)
		outputScroll.isVisible = false
		terminalHost.isVisible = false
		enterConnectState()
	}

	/** The nothing-open state: the intro that says what the button opens and to where, and nothing that
	 *  looks like a shell until there is one. The toolbar goes with the tabs — no shells to tab between,
	 *  and the intro already carries the address. */
	private fun enterConnectState() {
		connectButton.isVisible = true
		sshIntro.isVisible = true
		toolbarRow.isVisible = false
		tabScrollView.isVisible = false
		setPageControls(false)
		inputField.isEnabled = false
		inputField.hint = "type…"
		runButton.contentDescription = "Send Enter"
		setStatus("", ScreenUi.MUTED)
		hideConnectionOverlay()
		stopDiagTicker()
	}

	/** Open one more shell on the workspace's connection: a screen, a session of its own, and a tab to call it. */
	private fun openShell() {
		val target = terminalTarget ?: return
		if (shells.size >= MAX_SHELLS) {
			setStatus("$MAX_SHELLS shells is the cap — close one first.", ScreenUi.MUTED)
			return
		}
		val view = TerminalView(context)
		val tab = ShellTab(nextShellNumber++, view)
		tab.diagGrid = "${view.emulator.cols}×${view.emulator.rows}"
		val onOutput: (ByteArray, Int, Int) -> Unit = { bytes, offset, length ->
			tab.diagRecv += length
			tab.view.feed(bytes, offset, length)
		}
		val onState: (TerminalSession.State) -> Unit = { state -> handleShellState(tab, state) }
		val connection = (target as? WorkspaceTarget.Connection)?.connection
		tab.session = if (connection != null) {
			terminalSessionFor(
				context = context.applicationContext,
				connection = connection,
				onOutput = onOutput,
				onState = onState,
			)
		} else {
			// A Termux-backed workspace: the shell is a process on this phone that dials a loopback socket
			// back, launched through the workspace's own Termux command channel (SocketShell).
			socketShellSessionFor(
				target = target,
				launch = { commandsRef?.launchOnTermux(it) ?: false },
				onOutput = onOutput,
				onState = onState,
			)
		}
		view.onResize = { cols, rows ->
			tab.diagGrid = "${cols}×${rows}"
			tab.session.resize(cols, rows)
		}
		view.onTap = { raiseKeyboardForTerminal() }
		// A program waiting on a device reply is answered by the shell that asked — not by whichever tab the
		// user has since switched to.
		view.emulator.onDeviceReply = { reply -> tab.session.write(reply.toByteArray(Charsets.UTF_8)) }
		shells.add(tab)
		terminalHost.addView(
			view,
			FrameLayout.LayoutParams(
				FrameLayout.LayoutParams.MATCH_PARENT,
				FrameLayout.LayoutParams.MATCH_PARENT,
			),
		)
		activateShell(shells.lastIndex)
		tab.session.connect(view.emulator.cols, view.emulator.rows)
	}

	/** Show one shell and hide the rest: the screen, the status line, and everything that feeds the pty. */
	private fun activateShell(index: Int) {
		if (index !in shells.indices) return
		activeShell = index
		for ((position, tab) in shells.withIndex()) {
			tab.view.isVisible = position == index
		}
		terminalHost.isVisible = true
		connectButton.isVisible = false
		// The grid is the page now: the intro gives way to the toolbar, whose pinned label carries the address.
		sshIntro.isVisible = false
		toolbarRow.isVisible = true
		setPageControls(true)
		inputField.isEnabled = true
		rebuildTabRow()
		renderShellStatus()
		updateConnectionOverlay()
		startDiagTicker()
	}

	/** Hang up the shell on screen. The last one closed returns the page to its Connect button. */
	private fun closeActiveShell() {
		val tab = shells.getOrNull(activeShell) ?: return
		tab.session.shutdown()
		terminalHost.removeView(tab.view)
		shells.removeAt(activeShell)
		activeShell = if (shells.isEmpty()) -1 else activeShell.coerceAtMost(shells.lastIndex)
		if (shells.isEmpty()) {
			terminalHost.isVisible = false
			enterConnectState()
		} else {
			activateShell(activeShell)
		}
	}

	/** Hang up every open shell — a rebind or a [dispose]: the screens go with their workspace, and the
	 *  numbering starts fresh, because the tabs that carried the old numbers are gone. */
	private fun closeAllShells() {
		for (tab in shells) {
			tab.session.shutdown()
		}
		shells.clear()
		terminalHost.removeAllViews()
		hideConnectionOverlay()
		activeShell = -1
		nextShellNumber = 1
		tabScrollView.isVisible = false
		stopDiagTicker()
	}

	/** The tab row: one numbered chip per shell, then the two controls that are never a shell — "+ new" and "close". */
	private fun rebuildTabRow() {
		tabRow.removeAllViews()
		for ((index, tab) in shells.withIndex()) {
			val selected = index == activeShell
			val suffix = if (selected) ", open" else ""
			tabRow.addView(
				shellChip(
					label = tab.number.toString(),
					description = "Shell ${tab.number}$suffix",
					selected = selected,
				) { activateShell(index) },
			)
		}
		if (shells.isNotEmpty()) {
			tabRow.addView(shellChip("+ new", "Open another shell") { openShell() })
			tabRow.addView(shellChip("close", "Close this shell") { closeActiveShell() })
		}
		tabScrollView.isVisible = shells.isNotEmpty()
	}

	/** One chip in the tab row — the special row's chip, sized for a number. */
	private fun shellChip(label: String, description: String, selected: Boolean = false, onClick: () -> Unit): TextView =
		TextView(context).apply {
			text = label
			contentDescription = description
			setTextColor(if (selected) ScreenUi.LINK else ScreenUi.MUTED)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
			gravity = Gravity.CENTER
			val padX = ScreenUi.dp(context, 12)
			val padY = ScreenUi.dp(context, 7)
			setPadding(padX, padY, padX, padY)
			minWidth = ScreenUi.dp(context, 44)
			background = ScreenUi.roundedSurface(context, 999, ScreenUi.CARD, ScreenUi.BORDER)
			isFocusable = false
			alpha = if (selected) 1f else 0.92f
			layoutParams = LinearLayout.LayoutParams(
				LayoutParams.WRAP_CONTENT,
				LayoutParams.WRAP_CONTENT,
			).apply { marginEnd = ScreenUi.dp(context, 6) }
			setOnClickListener {
				performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
				onClick()
			}
		}

	/** The chip row and the input line: things that act on a shell. With no shell open there is nothing for
	 *  them to act on, and the Connect button is the only control the state has. */
	private fun setPageControls(visible: Boolean) {
		specialScrollView.isVisible = visible
		inputRow.isVisible = visible
	}

	/** State changes arrive on the session's worker — every word of them goes through [post] onto the UI thread,
	 *  and a shell closed while it was connecting reports to nobody. */
	private fun handleShellState(tab: ShellTab, state: TerminalSession.State) {
		post {
			if (!shells.contains(tab)) return@post
			tab.state = state
			when (state) {
				// It stayed up: the last write-fail trace belongs to the shell that just died.
				is TerminalSession.State.Ready -> tab.diagWriteErr = null
				is TerminalSession.State.Ended -> Unit
				is TerminalSession.State.Connecting -> Unit
			}
			if (shells.getOrNull(activeShell) === tab) {
				renderShellStatus()
				updateConnectionOverlay()
			}
			renderDiag()
		}
	}

	/** The status line is the shell on screen's state: connecting, quiet while it works. A dead shell's words
	 *  belong to the overlay — the status line does not repeat them. */
	private fun renderShellStatus() {
		val tab = shells.getOrNull(activeShell) ?: return setStatus("", ScreenUi.MUTED)
		when (val state = tab.state) {
			is TerminalSession.State.Connecting -> setStatus("connecting…", ScreenUi.LINK)
			is TerminalSession.State.Ready -> setStatus("", ScreenUi.MUTED)
			is TerminalSession.State.Ended -> setStatus("", ScreenUi.MUTED)
		}
	}

	/** The loud face of a dead shell: a scrim over the grid, which shell it is, the reason in the far side's
	 *  own words, and the one tap that starts it over — in the same tab, so the number stays the number.
	 *  Attaches on demand: closing every shell empties the host, and the overlay rides with it. */
	private fun showConnectionOverlay(tab: ShellTab, reason: String) {
		overlayTarget.text = "Shell ${tab.number}"
		overlayReason.text = reason
		if (connOverlay.parent == null) {
			terminalHost.addView(
				connOverlay,
				FrameLayout.LayoutParams(
					FrameLayout.LayoutParams.MATCH_PARENT,
					FrameLayout.LayoutParams.MATCH_PARENT,
				),
			)
		}
		connOverlay.bringToFront()
		connOverlay.isVisible = true
	}

	private fun hideConnectionOverlay() {
		connOverlay.isVisible = false
	}

	/** The overlay follows the shell on screen: a dead one gets its loud face, anything else is quiet. */
	private fun updateConnectionOverlay() {
		val tab = shells.getOrNull(activeShell)
		val ended = tab?.state as? TerminalSession.State.Ended
		if (tab != null && ended != null) showConnectionOverlay(tab, ended.reason) else hideConnectionOverlay()
	}

	private fun reconnectShell(tab: ShellTab) {
		tab.state = TerminalSession.State.Connecting
		tab.view.reset()
		renderShellStatus()
		updateConnectionOverlay()
		tab.session.connect(tab.view.emulator.cols, tab.view.emulator.rows)
	}

	/** The diagnostic line: the active shell's counters, refreshed by [diagTicker] while a shell is open.
	 *  Hidden unless [SHELL_DIAG] — the counters still collect, the line just is not rendered. */
	private fun renderDiag() {
		if (!SHELL_DIAG) {
			diagView.isVisible = false
			return
		}
		val tab = shells.getOrNull(activeShell)
		if (tab == null || !terminalMode) {
			diagView.isVisible = false
			return
		}
		val state = when (val s = tab.state) {
			is TerminalSession.State.Connecting -> "connecting"
			is TerminalSession.State.Ready -> "ready"
			is TerminalSession.State.Ended -> "ended"
		}
		val focus = if (inputField.hasFocus()) "focus" else "NOFOCUS"
		val err = tab.diagWriteErr?.let { " · write-fail: $it" }.orEmpty()
		diagView.text =
			"diag · keys ${tab.diagKeys} ($focus) · sent ${formatBytes(tab.diagSent)} · recv ${formatBytes(tab.diagRecv)}" +
				" · ${tab.diagGrid} · scroll ${tab.view.scrolledLines}/${tab.view.historyLines} · $state$err"
		diagView.isVisible = true
	}

	private fun formatBytes(n: Long): String =
		if (n < 1000) "$n B" else String.format(java.util.Locale.US, "%.1f KB", n / 1024.0)

	private fun startDiagTicker() {
		// No line to feed — do not tick for a view nobody sees.
		if (!SHELL_DIAG || diagTicking) return
		diagTicking = true
		postDelayed(diagTicker, 500)
	}

	private fun stopDiagTicker() {
		if (!diagTicking) return
		diagTicking = false
		removeCallbacks(diagTicker)
		diagView.isVisible = false
	}

	private fun raiseKeyboardForTerminal() {
		inputField.requestFocus()
		val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
		imm?.showSoftInput(inputField, InputMethodManager.SHOW_IMPLICIT)
	}

	/**
	 * The terminal page has no input line of its own: the terminal is the surface — a tap on it raises the
	 * keyboard ([TerminalView.onTap] → [raiseKeyboardForTerminal]), and Enter rides the keyboard's action key
	 * down the pty as CR ([setOnEditorActionListener] above, and the hardware key via [TerminalKeys]).
	 *
	 * The field stays in the hierarchy as the keyboard's anchor, one pixel tall: focus and `showSoftInput`
	 * need a visible view to attach to, and a view with no pixels is a view nobody sees — while the TextWatcher
	 * still gets every commit and the far side's own echo stays the only thing on screen. The send button goes
	 * with the line it sat beside; command mode ([applyTerminalInputAnchor] with `false`) gets both back at
	 * full size.
	 */
	private fun applyTerminalInputAnchor(terminal: Boolean = terminalMode) {
		(inputField.layoutParams as? LinearLayout.LayoutParams)?.let { params ->
			// One raw pixel, not zero: a measured, visible view keeps focus and the IME anchor; at this size
			// there is nothing left to see.
			params.height = if (terminal) 1 else LayoutParams.WRAP_CONTENT
			inputField.layoutParams = params
		}
		runButton.isVisible = !terminal
		// The row's breathing room goes with the line — a stray 10dp of nothing above an invisible anchor is
		// just the terminal sitting slightly high for no reason.
		(inputRow.layoutParams as? LinearLayout.LayoutParams)?.let { params ->
			params.topMargin = if (terminal) 0 else ScreenUi.dp(context, 10)
			inputRow.layoutParams = params
		}
	}

	private fun sendToTerminal(text: String) = sendToTerminalBytes(text.toByteArray(Charsets.UTF_8))

	private fun sendToTerminalBytes(bytes: ByteArray) {
		val tab = shells.getOrNull(activeShell) ?: return
		tab.diagSent += bytes.size
		// The reason a write did not go out is recorded, not discarded — a keystroke that vanishes should leave
		// a trace on the diagnostic line, not evaporate.
		val result = tab.session.write(bytes)
		if (result.isNotEmpty()) tab.diagWriteErr = result
		renderDiag()
	}

	/** Release every open shell when the host goes away — a session of its own would otherwise ride until the
	 * server noticed. */
	fun dispose() {
		closeAllShells()
		commandsRef = null
		target = null
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
		statusView.isVisible = message.isNotEmpty()
	}

	/**
	 * The chip row, in the order this phone last chose. A stored order that lost or gained keys since the last save
	 * is repaired by [ShellKey.decodeOrder] rather than rejected — the row should survive app updates, not reset by
	 * them.
	 */
	private fun buildSpecialRow() {
		specialRow.removeAllViews()
		for (key in ShellKey.decodeOrder(prefs.getString(KEY_ORDER, null))) {
			val chip = TextView(context).apply {
				tag = key
				text = key.label
				contentDescription = key.description
				setTextColor(ScreenUi.MUTED)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
				gravity = Gravity.CENTER
				val padX = ScreenUi.dp(context, 12)
				val padY = ScreenUi.dp(context, 7)
				setPadding(padX, padY, padX, padY)
				minWidth = ScreenUi.dp(context, 44)
				background = ScreenUi.roundedSurface(context, 999, ScreenUi.CARD, ScreenUi.BORDER)
				isFocusable = false
				alpha = 0.92f
				layoutParams = LinearLayout.LayoutParams(
					LayoutParams.WRAP_CONTENT,
					LayoutParams.WRAP_CONTENT,
				).apply { marginEnd = ScreenUi.dp(context, 6) }
				setOnClickListener { onChipClick(key) }
				setOnLongClickListener {
					beginDrag(this)
					true
				}
				setOnTouchListener { view, event ->
					// A held chip is a reorder drag; every other touch is a possible tap — or the start of
					// a horizontal drag that should pan the row (see [proxyChipScroll]). Without the proxy
					// the row only ever scrolls from the slivers of background between chips.
					if (draggingChip === view) dragTouch(view, event) else proxyChipScroll(event)
				}
			}
			specialRow.addView(chip)
		}
		updateStickyChips()
	}

	/** What one tap on a chip does with a pty on the other end: modifiers stay sticky, everything else is a byte sequence —
	 * the symbol chips send their own label, which is the character a terminal user meant. PgUp/PgDn are the
	 * exception: they walk the view's scrollback first, and only a screen the view cannot walk sends its key. */
	private fun handleTerminalChip(key: ShellKey) {
		if (!inputField.hasFocus()) {
			inputField.requestFocus()
		}
		if (key.id == "ctrl" || key.id == "alt") {
			tapModifier(key)
			return
		}
		if ((key.id == "pgup" || key.id == "pgdn") && scrollTerminalHistory(back = key.id == "pgup")) {
			consumeModifiers()
			return
		}
		val bytes = TerminalKeys.sequence(key.id, ctrlActive) ?: key.label.toByteArray(Charsets.UTF_8)
		sendToTerminalBytes(bytes)
		// The chip is the key the armed modifier was waiting for: an armed one lets go afterwards, a locked
		// one stays locked for the next.
		consumeModifiers()
	}

	/**
	 * What PgUp/PgDn do on the terminal page: walk the view's scrollback when there is any to walk — the
	 * chips' own promise ("scroll the output back a screen"), and the reason sending the terminal's paging
	 * sequences down the wire never worked: a shell prompt on the far side swallows `CSI 5~` without a word.
	 * True means the view spent the key. False hands it back for the caller to send as the real sequence —
	 * a program on the alternate screen (vim, top, less) still gets its page turns, and a fresh shell with
	 * nothing above the grid loses nothing by the sequence going out.
	 */
	private fun scrollTerminalHistory(back: Boolean): Boolean {
		val tab = shells.getOrNull(activeShell) ?: return false
		if (!tab.view.canScrollHistory()) return false
		val step = tab.view.pageLines()
		return tab.view.scrollByLines(if (back) step else -step)
	}

	/** What one tap on a chip does. Sticky modifiers colour the arrows; everything else acts on the line or the view. */
	private fun onChipClick(key: ShellKey) {
		if (terminalMode) {
			handleTerminalChip(key)
			return
		}
		// The chips act on the input line, so the line should be the thing they act on — including for the
		// ctrl/alt toggles, whose combos arrive as key events on the focused field.
		if (!inputField.hasFocus()) {
			inputField.requestFocus()
		}
		when (key.id) {
			"ctrl", "alt" -> {
				tapModifier(key)
				return
			}
			"esc" -> {
				consumeModifiers()
				inputField.setText("")
			}
			"tab" -> insertAtCursor("\t")
			"left" -> moveCursorWordBoundary(
				if (ctrlActive || altActive) ShellReadline.Action.MOVE_WORD_BACK else null,
				fallback = -1,
			)
			"right" -> moveCursorWordBoundary(
				if (ctrlActive || altActive) ShellReadline.Action.MOVE_WORD_FORWARD else null,
				fallback = 1,
			)
			"up" -> historyUp()
			"down" -> historyDown()
			"pgup" -> outputScroll.scrollBy(0, -scrollStep())
			"pgdn" -> outputScroll.scrollBy(0, scrollStep())
			"home" -> applyEdit(ShellReadline.apply(currentEdit(), ShellReadline.Action.LINE_START))
			"end" -> applyEdit(ShellReadline.apply(currentEdit(), ShellReadline.Action.LINE_END))
			"del" -> deleteForward()
			"clear" -> outputContainer.removeAllViews()
			else -> insertAtCursor(key.label)
		}
		// A chip tap is not part of a ctrl/alt combo unless it is an arrow (which used the modifier above), so
		// anything else lets an armed modifier go rather than leaving it armed forever; a locked one stays.
		consumeModifiers()
	}

	private fun scrollStep(): Int =
		(outputScroll.height * 85 / 100).coerceAtLeast(ScreenUi.dp(context, 40))

	/** Move the cursor by [fallback] characters, or a word when [action] says so. */
	private fun moveCursorWordBoundary(action: ShellReadline.Action?, fallback: Int) {
		val edit = currentEdit()
		applyEdit(
			if (action != null) {
				ShellReadline.apply(edit, action)
			} else {
				edit.copy(cursor = (edit.cursor + fallback).coerceIn(0, edit.text.length))
			},
		)
	}

	/** ctrl+<letter>: the view's two commands (clear the screen, give up on the run) first, then the line edits. */
	private fun handleControlLetter(letter: Char): Boolean =
		when (letter) {
			'l' -> {
				outputContainer.removeAllViews()
				true
			}
			'c' -> {
				cancelOrClearInput()
				true
			}
			else -> {
				ShellReadline.controlActionFor(letter)?.let { action ->
					applyEdit(ShellReadline.apply(currentEdit(), action))
				}
				true
			}
		}

	/** A tap on a modifier chip: off → armed for the next key → locked until tapped again — the way a phone
	 *  terminal user expects ctrl+C to work without having to land two taps inside one keystroke. The other
	 *  modifier lets go: two armed modifiers at once would arm nothing. */
	private fun tapModifier(key: ShellKey) {
		when (key.id) {
			"ctrl" -> {
				ctrlState = StickyModifier.nextTap(ctrlState)
				altState = StickyModifier.State.OFF
			}
			"alt" -> {
				altState = StickyModifier.nextTap(altState)
				ctrlState = StickyModifier.State.OFF
			}
		}
		updateStickyChips()
	}

	/** The armed modifiers were waiting for this key: an armed one is spent, a locked one stays locked. */
	private fun consumeModifiers() {
		val nextCtrl = StickyModifier.afterKey(ctrlState)
		val nextAlt = StickyModifier.afterKey(altState)
		if (nextCtrl != ctrlState || nextAlt != altState) {
			ctrlState = nextCtrl
			altState = nextAlt
			updateStickyChips()
		}
	}

	private fun updateStickyChips() {
		for (index in 0 until specialRow.childCount) {
			val chip = specialRow.getChildAt(index) as? TextView ?: continue
			val key = chip.tag as? ShellKey ?: continue
			val state = when (key.id) {
				"ctrl" -> ctrlState
				"alt" -> altState
				else -> StickyModifier.State.OFF
			}
			val armed = StickyModifier.combinesKey(state)
			chip.setTextColor(if (armed) ScreenUi.LINK else ScreenUi.MUTED)
			chip.alpha = if (armed) 1f else 0.92f
			// A locked chip is scaled as well as coloured; armed is coloured only — one is about to spend
			// itself on the next key, the other is not going anywhere until tapped again.
			val locked = state == StickyModifier.State.LOCKED
			chip.scaleX = if (locked) 1.08f else 1f
			chip.scaleY = if (locked) 1.08f else 1f
		}
	}

	private fun clearModifiers() {
		if (ctrlState != StickyModifier.State.OFF || altState != StickyModifier.State.OFF) {
			ctrlState = StickyModifier.State.OFF
			altState = StickyModifier.State.OFF
			updateStickyChips()
		}
	}

	// ——— Reordering the row ———

	/**
	 * Pick a chip up: haptic click, a visible lift, and every scrollable ancestor told to keep its hands off the
	 * gesture — the horizontal row would otherwise pan under the finger, and the pager would otherwise treat the drag
	 * as a page swipe. Both are the same conflict from two directions, and both go away with the same call.
	 */
	private fun beginDrag(chip: TextView) {
		draggingChip = chip
		chip.scaleX = 1.15f
		chip.scaleY = 1.15f
		chip.elevation = ScreenUi.dp(context, 6).toFloat()
		chip.alpha = 1f
		chip.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
		setAncestorIntercept(true)
	}

	/**
	 * Move the held chip to whichever slot the finger is over. The row reflows live — the dragged chip is lifted out
	 * and re-inserted at the slot, and the LinearLayout settles the others around it — so what the finger sees is the
	 * arrangement it is building, not a preview of it.
	 */
	private fun dragTouch(chip: TextView, event: MotionEvent): Boolean {
		when (event.actionMasked) {
			MotionEvent.ACTION_MOVE -> {
				// Re-asserted on every move: the pager's gesture gate lifts its lock on a fast sideways flick,
				// and a reorder dragged quickly must not be stolen mid-gesture.
				setAncestorIntercept(true)
				val rowLocation = IntArray(2)
				specialRow.getLocationOnScreen(rowLocation)
				val slot = insertionSlotFor(event.rawX - rowLocation[0])
				val current = specialRow.indexOfChild(chip)
				if (slot != current && slot in 0..specialRow.childCount) {
					specialRow.removeView(chip)
					specialRow.addView(chip, slot)
					chip.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
				}
			}
			MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> endDrag(chip)
		}
		return true
	}

	/** Where the dragged chip should land: one past every chip whose midpoint the finger has crossed. */
	private fun insertionSlotFor(fingerX: Float): Int {
		var slot = 0
		for (index in 0 until specialRow.childCount) {
			val child = specialRow.getChildAt(index)
			if (child === draggingChip) continue
			if (fingerX >= child.left + child.width / 2) slot++
		}
		return slot
	}

	private fun endDrag(chip: TextView) {
		draggingChip = null
		chip.scaleX = 1f
		chip.scaleY = 1f
		chip.elevation = 0f
		setAncestorIntercept(false)
		persistOrder()
	}

	private fun setAncestorIntercept(disallow: Boolean) {
		var ancestor: ViewParent? = specialScrollView.parent
		while (ancestor != null) {
			ancestor.requestDisallowInterceptTouchEvent(disallow)
			ancestor = ancestor.parent
		}
	}

	/**
	 * The pager's gesture gate, somewhere above this page in the view tree — the same gate the chat page's
	 * horizontally scrollable cards claim through the native bridge, reached by walking up instead of through
	 * a bridge because this page is native. A claimed gesture is never lifted by the gate, whatever the
	 * finger's speed, which is what keeps a fling on one of the two chip rows scrolling the row instead of
	 * switching pages.
	 */
	private fun gestureGateAbove(): PagerGestureGate? =
		generateSequence<View>(this) { it.parent as? View }
			.firstOrNull { it is PagerGestureGate } as? PagerGestureGate

	/**
	 * A horizontal drag that starts on a chip pans the chip row. The chips are clickable — a tap is a key
	 * press and a long press starts a reorder — so a plain touch on one never reaches the row's own scroll
	 * handling, and the row is mostly chips: without this proxy the bar only pans from the slivers of
	 * background between chips, which reads as "the bar will not move", and a fast drag starting on a chip
	 * used to be lifted by the pager's gate into a page switch instead.
	 *
	 * The gesture is claimed for the page on the way down — before the gate can weigh its first move — so
	 * a claimed gesture is never lifted, however fast the flick. Panning starts once travel is clearly
	 * horizontal and past slop; a tap (no slop crossing) falls through to the chip's click untouched, and
	 * a long press wins outright because a live reorder drag is checked before this proxy ever runs.
	 */
	private fun proxyChipScroll(event: MotionEvent): Boolean {
		when (event.actionMasked) {
			MotionEvent.ACTION_DOWN -> {
				chipScrollDownX = event.x
				chipScrollDownY = event.y
				chipScrollLastX = event.x
				chipScrollActive = false
				gestureGateAbove()?.claimForPage()
			}
			MotionEvent.ACTION_MOVE -> {
				val dx = event.x - chipScrollDownX
				val dy = event.y - chipScrollDownY
				if (!chipScrollActive) {
					// Still a possible tap or vertical drag: leave it to the chip until travel is
					// clearly horizontal and past slop.
					if (abs(dx) < chipScrollSlop || abs(dx) <= abs(dy)) return false
					chipScrollActive = true
				}
				// Finger left = content moves left = scrollX grows; 1:1 with the finger.
				specialScrollView.scrollBy((chipScrollLastX - event.x).toInt(), 0)
				chipScrollLastX = event.x
				return true
			}
			MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
				val wasScrolling = chipScrollActive
				chipScrollActive = false
				// Consumed when it panned: the end of a scroll must not read as a tap on the chip.
				return wasScrolling
			}
		}
		return false
	}

	/** Save whatever order the row is in now, as ids — the only part of it that survives a rebuild. */
	private fun persistOrder() {
		val keys = (0 until specialRow.childCount).mapNotNull { specialRow.getChildAt(it).tag as? ShellKey }
		if (keys.isEmpty()) return
		prefs.edit().putString(KEY_ORDER, ShellKey.encodeOrder(keys)).apply()
	}

	// ——— History ———

	private fun pushHistory(command: String) {
		history.add(command)
		while (history.size > HISTORY_LIMIT) {
			history.removeAt(0)
		}
		historyIndex = history.size
		draftBeforeHistory = ""
	}

	private fun historyUp() {
		if (history.isEmpty()) return
		if (historyIndex == history.size) {
			draftBeforeHistory = inputField.text.toString()
		}
		if (historyIndex == 0) return
		historyIndex--
		setInputKeepingCaretAtEnd(history[historyIndex])
	}

	private fun historyDown() {
		if (history.isEmpty() || historyIndex >= history.size) return
		historyIndex++
		val text = if (historyIndex == history.size) draftBeforeHistory else history[historyIndex]
		setInputKeepingCaretAtEnd(text)
	}

	private fun setInputKeepingCaretAtEnd(text: String) {
		inputField.setText(text)
		inputField.setSelection(inputField.text?.length ?: 0)
	}

	// ——— Running commands ———

	private fun runCommand(raw: String) {
		val command = raw.trim()
		if (command.isEmpty()) return
		val target = this.target
		val commands = commandsRef
		if (target == null || commands == null) {
			setStatus("Choose a workspace first — the shell runs commands where that workspace lives.", ScreenUi.MUTED)
			return
		}
		if (running) {
			setStatus("One command at a time — the current one is still running. Ctrl-C ignores its output.", ScreenUi.MUTED)
			return
		}
		appendBlock("\$ $command", ScreenUi.MUTED)
		pushHistory(command)
		inputField.setText("")
		running = true
		updateRunningState()
		generation++
		val myGeneration = generation
		// The line is wrapped for its target before it leaves the page — the same contract every other screen
		// keeps through [TargetCommands.wrap]. A bare `ls` sent to a proot-distro workspace would run in Termux's
		// own shell instead of inside the guest: it lists the wrong tree, or an empty one, and reads as a shell
		// that does nothing at all. The echoed line above still shows what the user typed — the wrapper is
		// transport, not the command.
		commands.run(target, TargetCommands.wrap(target, command), SHELL_TIMEOUT_MS) { output ->
			if (myGeneration != generation) {
				// This command was abandoned (ctrl-C) or the page was rebound; a newer state owns the screen.
				return@run
			}
			running = false
			// The running notice is transient: the answer below is the news now, and a status that outlives the
			// command it described reads as a second command still in flight.
			setStatus("", ScreenUi.MUTED)
			updateRunningState()
			appendOutput(output)
			scrollOutputToEnd()
		}
	}

	/**
	 * What a finished command printed. The display cap is about the *widget*, not the transport — the far side's own
	 * limits (Termux's Binder clip, SSH's output cap) already shaped what arrived, and a `cat` of a large file should
	 * still show its head rather than a spinner that never ends.
	 */
	private fun appendOutput(output: TermuxUiRunner.Output) {
		val stdout = output.stdout
		when {
			stdout.length > MAX_OUTPUT_DISPLAY -> appendBlock(
				stdout.take(MAX_OUTPUT_DISPLAY) +
					"\n… (display truncated — the command printed more than ${MAX_OUTPUT_DISPLAY / 1000}k characters)",
				ScreenUi.MUTED,
			)
			stdout.isNotBlank() -> appendBlock(stdout.trimEnd('\n'), Color.WHITE)
		}
		if (!output.ok) {
			val detail = output.detail().ifBlank { "the command failed" }
			appendBlock("exit ${output.exitCode ?: "?"}: $detail", ScreenUi.ERROR)
		}
	}

	/** Ctrl-C: give up on the running command's *answer*. The far side cannot be told to stop, and pretending otherwise is the lie this page avoids. */
	private fun cancelOrClearInput() {
		if (running) {
			generation++
			running = false
			setStatus("", ScreenUi.MUTED)
			updateRunningState()
			appendBlock("^C — the command keeps running on the far side; its output is ignored.", ScreenUi.MUTED)
		} else {
			inputField.setText("")
		}
	}

	private fun updateRunningState() {
		val canRun = !running && target != null && commandsRef != null
		runButton.isEnabled = canRun
		// The same dimming the file manager's Up button uses: a control that cannot be used should not look like one
		// that can.
		runButton.alpha = if (canRun) 1f else 0.4f
		if (running) {
			setStatus("Running… Ctrl-C ignores the output; the far side finishes on its own.", ScreenUi.LINK)
		}
	}

	private fun appendBlock(text: String, color: Int) {
		val block = TextView(context).apply {
			setTextColor(color)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
			typeface = Typeface.MONOSPACE
			setTextIsSelectable(true)
			setPadding(0, ScreenUi.dp(context, 2), 0, ScreenUi.dp(context, 2))
			this.text = text
		}
		outputContainer.addView(block)
		while (outputContainer.childCount > MAX_BLOCKS) {
			outputContainer.removeViewAt(0)
		}
	}

	private fun scrollOutputToEnd() {
		outputScroll.post { outputScroll.fullScroll(View.FOCUS_DOWN) }
	}

	// ——— The line itself ———

	private fun currentEdit(): ShellReadline.Edit =
		ShellReadline.Edit(inputField.text?.toString().orEmpty(), inputField.selectionEnd).clamped()

	private fun applyEdit(edit: ShellReadline.Edit) {
		val safe = edit.clamped()
		inputField.setText(safe.text)
		inputField.setSelection(safe.cursor)
	}

	private fun insertAtCursor(insert: String) {
		val edit = inputField.text ?: return
		val start = minOf(inputField.selectionStart, inputField.selectionEnd).coerceIn(0, edit.length)
		val end = maxOf(inputField.selectionStart, inputField.selectionEnd).coerceIn(0, edit.length)
		edit.replace(start, end, insert)
		inputField.setSelection((start + insert.length).coerceIn(0, edit.length))
	}

	private fun deleteForward() {
		val edit = currentEdit()
		if (edit.cursor < edit.text.length) {
			applyEdit(ShellReadline.Edit(edit.text.removeRange(edit.cursor, edit.cursor + 1), edit.cursor))
		}
	}
}