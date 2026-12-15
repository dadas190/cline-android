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
import android.view.ViewParent
import android.text.Editable
import android.text.SpannableStringBuilder
import android.text.TextPaint
import android.text.TextWatcher
import android.text.method.LinkMovementMethod
import android.text.style.ClickableSpan
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.TextView
import androidx.core.view.isVisible

/**
 * The shell page: a command line for the workspace this profile points at — Termux on the phone, a proot distro, or
 * a machine over SSH — with the system keyboard and a row of special keys above it.
 *
 * **Two shells live on this page, and the workspace picks.** An SSH workspace gets a real terminal: a pty-backed
 * shell channel ([TerminalSession]), its output drawn cell by cell by [TerminalView] from the escape-sequence
 * parser in [TerminalEmulator] — `top`, `htop` and `vim` work, the caret blinks, and the chip row and keyboard feed
 * the byte sequences a terminal hand expects. Everything else — Termux's `RUN_COMMAND` and proot both hand over a
 * whole buffer and have no stdin to speak into — keeps the one-shot line this page grew up with: type a command,
 * press enter, see what it printed, walk back through history, and edit the line with the bindings a shell hand
 * already knows ([ShellReadline]). Pretending a pipe is a pty would mean drawing a fake prompt and lying about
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
	}

	private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	private var commandsRef: WorkspaceCommands? = null
	private var target: WorkspaceTarget? = null

	/** Command history: newest last, [historyIndex] one past the end while a fresh command is being typed. */
	private val history = mutableListOf<String>()
	private var historyIndex = 0
	private var draftBeforeHistory = ""

	private var ctrlSticky = false
	private var altSticky = false
	private var running = false

	/** Bumped on every run and on every rebind, so an answer from a command nobody is waiting for lands nowhere. */
	private var generation = 0

	// ——— Terminal mode: an SSH workspace's pty, the one transport that can carry a real terminal ———
	private var terminalMode = false
	private var terminalSession: TerminalSession? = null
	private var terminalConnection: SshConnection? = null
	private var terminalProfile: WorkspaceProfile? = null
	private var terminalTarget: WorkspaceTarget? = null
	private var terminalView: TerminalView? = null

	/** Guards the TextWatcher against its own clearing: feeding a keystroke to the pty must not re-enter as text. */
	private var suppressingTextWatcher = false

	// ——— The pieces ———
	private val ledeView = ScreenUi.lede(context, "Choose a workspace first…")
	private val statusView = ScreenUi.body(context, "").apply {
		setPadding(0, ScreenUi.dp(context, 8), 0, 0)
		isVisible = false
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

	/** The chip currently being dragged, or null. Its key rides along as the view's tag. */
	private var draggingChip: TextView? = null

	init {
		orientation = VERTICAL
		setBackgroundColor(ScreenUi.SURFACE)
		setPadding(
			ScreenUi.dp(context, 20),
			ScreenUi.dp(context, 18),
			ScreenUi.dp(context, 20),
			ScreenUi.dp(context, 10),
		)

		addView(ScreenUi.heading(context, "Shell"))
		addView(ledeView)
		addView(statusView)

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

		// The terminal, built once and kept dark until an SSH workspace asks for it: same page, same chip row,
		// same input field — the field just stops editing a line and starts feeding a pty instead.
		terminalView = TerminalView(context).apply {
			isVisible = false
			onResize = { cols, rows -> terminalSession?.resize(cols, rows) }
			onTap = { raiseKeyboardForTerminal() }
		}.also { view ->
			addView(view, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f))
		}

		specialScrollView.isHorizontalScrollBarEnabled = false
		// The pager's RecyclerView and this row want the same horizontal gesture, and a fast fling on the row was
		// being stolen by the pager — which then snapped back at the last page, leaving the row looking broken.
		// Claiming the touch from the moment it lands makes the row deterministic: horizontal gestures inside it
		// scroll the row, full stop. Vertical gestures elsewhere on the page still page-swipe as before.
		// The claim is re-asserted on every move because the pager's gesture gate lifts its own lock on a fast
		// sideways flick — without the re-assertion a flick starting on the row would take the row's gesture with
		// it, and "full stop" would stop being full stop.
		specialScrollView.setOnTouchListener { _, event ->
			when (event.actionMasked) {
				MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE ->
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
					suppressingTextWatcher = true
					inputField.setText("")
					inputField.setSelection(0)
					suppressingTextWatcher = false
					when {
						ctrlSticky -> {
							for (ch in typed) sendToTerminalBytes(TerminalKeys.controlBytes(ch))
							clearModifiers()
						}
						altSticky -> {
							sendToTerminalBytes(TerminalKeys.altBytes(typed))
							clearModifiers()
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
					// Terminal mode owns the key: control combos become control bytes, arrows and friends become
					// their CSI sequences, and anything unmapped falls through to the field — and then to the
					// TextWatcher, which is where typed characters go.
					val ctrlHeld = ctrlSticky || event.isCtrlPressed
					val altHeld = altSticky || event.isAltPressed
					if (keyCode in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z && (ctrlHeld || altHeld)) {
						val letter = ('A' + (keyCode - KeyEvent.KEYCODE_A)).lowercaseChar()
						val bytes = if (ctrlHeld) {
							TerminalKeys.controlBytes(letter)
						} else {
							TerminalKeys.altBytes(letter.toString())
						}
						sendToTerminalBytes(bytes)
						clearModifiers()
						return true
					}
					val sequence = TerminalKeys.keySequence(keyCode, ctrlSticky) ?: return false
					sendToTerminalBytes(sequence)
					return true
				}
				if (keyCode !in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z) return false
				val letter = ('A' + (keyCode - KeyEvent.KEYCODE_A)).lowercaseChar()
				if (ctrlSticky) {
					clearModifiers()
					return handleControlLetter(letter)
				}
				if (altSticky) {
					clearModifiers()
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
			buildInputRow(),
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
		// A rebind owns the screen: any terminal from the previous workspace goes with it, session and all.
		stopTerminal()
		commandsRef = commands
		this.target = target
		generation++
		running = false
		clearModifiers()
		updateRunningState()

		val connection = (target as? WorkspaceTarget.Connection)?.connection
		if (target != null && profile != null && connection != null) {
			startTerminalMode(connection, profile, target)
			return
		}
		// Back to the one-shot line — the same page for the transports that cannot carry a pty.
		terminalMode = false
		terminalView?.isVisible = false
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
	 * Hand the page to a real terminal: a pty-backed shell channel on the workspace's SSH connection, the far side's
	 * output drawn by [TerminalView], and this page's chips and keyboard turned into the byte sequences a terminal
	 * hand expects. The one-shot line stays where the other workspaces are — this is what an SSH transport is for.
	 */
	private fun startTerminalMode(connection: SshConnection, profile: WorkspaceProfile, target: WorkspaceTarget) {
		terminalMode = true
		terminalConnection = connection
		terminalProfile = profile
		terminalTarget = target
		outputScroll.isVisible = false
		val view = terminalView ?: return
		view.isVisible = true
		view.reset()
		runButton.contentDescription = "Send Enter"
		inputField.hint = "type…"
		inputField.isEnabled = true
		ledeView.text = "${profile.name} · ${TargetCommands.label(target)}"
		view.emulator.onDeviceReply = { reply -> sendToTerminal(reply) }
		val session = terminalSessionFor(
			context = context.applicationContext,
			connection = connection,
			onOutput = { bytes, offset, length -> view.feed(bytes, offset, length) },
			onState = { state -> handleTerminalState(state) },
		)
		terminalSession = session
		session.connect(view.emulator.cols, view.emulator.rows)
	}

	/** State changes arrive on the session's worker — every word of them goes through [post] onto the UI thread. */
	private fun handleTerminalState(state: TerminalSession.State) {
		post {
			when (state) {
				is TerminalSession.State.Connecting -> setStatus("connecting…", ScreenUi.LINK)
				is TerminalSession.State.Ready -> setStatus("", ScreenUi.MUTED)
				is TerminalSession.State.Ended -> showReconnect(state.reason)
			}
		}
	}

	/** A dead session gets one link and nothing else: the reason in the far side's own words, and the tap that
	 * starts it over. */
	private fun showReconnect(reason: String) {
		val builder = SpannableStringBuilder("$reason — ")
		val start = builder.length
		builder.append("reconnect")
		builder.setSpan(
			object : ClickableSpan() {
				override fun onClick(widget: View) = reconnectTerminal()
				override fun updateDrawState(ds: TextPaint) {
					ds.color = ScreenUi.LINK
					ds.isUnderlineText = true
				}
			},
			start, builder.length, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
		)
		statusView.text = builder
		statusView.isVisible = true
		statusView.movementMethod = LinkMovementMethod.getInstance()
	}

	private fun reconnectTerminal() {
		val connection = terminalConnection ?: return
		val profile = terminalProfile ?: return
		val target = terminalTarget ?: return
		stopTerminal()
		startTerminalMode(connection, profile, target)
	}

	/** Hang up the current session, if any. Idempotent — bind calls it before everything else. */
	private fun stopTerminal() {
		terminalSession?.close()
		terminalSession = null
		terminalConnection = null
		terminalProfile = null
		terminalTarget = null
		terminalMode = false
	}

	private fun raiseKeyboardForTerminal() {
		inputField.requestFocus()
		val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
		imm?.showSoftInput(inputField, InputMethodManager.SHOW_IMPLICIT)
	}

	private fun sendToTerminal(text: String) {
		terminalSession?.write(text.toByteArray(Charsets.UTF_8))
	}

	private fun sendToTerminalBytes(bytes: ByteArray) {
		terminalSession?.write(bytes)
	}

	/** Release the session when the host goes away — the channel would otherwise ride the cached SSH connection
	 * until the server noticed. */
	fun dispose() {
		stopTerminal()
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
					// Only while a drag is live: consumed touches otherwise would eat the chip's clicks.
					if (draggingChip === view) dragTouch(view, event) else false
				}
			}
			specialRow.addView(chip)
		}
		updateStickyChips()
	}

	/** What one tap on a chip does. Sticky modifiers colour the arrows; everything else acts on the line or the view. */
	/** What one chip does with a pty on the other end: modifiers stay sticky, everything else is a byte sequence —
	 * the symbol chips send their own label, which is the character a terminal user meant. */
	private fun handleTerminalChip(key: ShellKey) {
		if (!inputField.hasFocus()) {
			inputField.requestFocus()
		}
		when (key.id) {
			"ctrl" -> {
				ctrlSticky = !ctrlSticky
				altSticky = false
				updateStickyChips()
				return
			}
			"alt" -> {
				altSticky = !altSticky
				ctrlSticky = false
				updateStickyChips()
				return
			}
		}
		val bytes = TerminalKeys.sequence(key.id, ctrlSticky) ?: key.label.toByteArray(Charsets.UTF_8)
		sendToTerminalBytes(bytes)
	}

	private fun onChipClick(key: ShellKey) {
		if (terminalMode) {
			handleTerminalChip(key)
			clearModifiers()
			return
		}
		// The chips act on the input line, so the line should be the thing they act on — including for the
		// ctrl/alt toggles, whose combos arrive as key events on the focused field.
		if (!inputField.hasFocus()) {
			inputField.requestFocus()
		}
		when (key.id) {
			"ctrl" -> {
				ctrlSticky = !ctrlSticky
				altSticky = false
				updateStickyChips()
				return
			}
			"alt" -> {
				altSticky = !altSticky
				ctrlSticky = false
				updateStickyChips()
				return
			}
			"esc" -> {
				clearModifiers()
				inputField.setText("")
			}
			"tab" -> insertAtCursor("\t")
			"left" -> moveCursorWordBoundary(
				if (ctrlSticky || altSticky) ShellReadline.Action.MOVE_WORD_BACK else null,
				fallback = -1,
			)
			"right" -> moveCursorWordBoundary(
				if (ctrlSticky || altSticky) ShellReadline.Action.MOVE_WORD_FORWARD else null,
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
		// anything else lets the modifier go rather than leaving it armed forever.
		clearModifiers()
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
		clearModifiers()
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

	private fun updateStickyChips() {
		for (index in 0 until specialRow.childCount) {
			val chip = specialRow.getChildAt(index) as? TextView ?: continue
			val key = chip.tag as? ShellKey ?: continue
			val sticky = (key.id == "ctrl" && ctrlSticky) || (key.id == "alt" && altSticky)
			chip.setTextColor(if (sticky) ScreenUi.LINK else ScreenUi.MUTED)
			chip.scaleX = if (sticky) 1.08f else 1f
			chip.scaleY = if (sticky) 1.08f else 1f
			chip.alpha = if (sticky) 1f else 0.92f
		}
	}

	private fun clearModifiers() {
		if (ctrlSticky || altSticky) {
			ctrlSticky = false
			altSticky = false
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
		commands.run(target, command, SHELL_TIMEOUT_MS) { output ->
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