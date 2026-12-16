package ai.cline.host

import android.app.AlertDialog
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.text.Editable
import android.text.Spannable
import android.text.SpannableStringBuilder
import android.text.TextWatcher
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * The third page of the pager: one file, open — text you can fix, a picture you can look at, anything else honestly
 * labelled as such. Text arrives coloured: [SyntaxHighlighter] scans it by the file's own name (shebang included),
 * and the colours are the palette's, so Sparkle mode recolours the code too.
 *
 * The host slides here from a [FileManagerView] or [ChangesView] tap, so this view owns no navigation of its own; it
 * owns the file. What it carries over is a path, the row's [FileCommands.FileEntry], and — from the changes page —
 * the line ranges to tint as changed; what it spends on the far side is [WorkspaceFileOps.read] — whole file up to
 * the kind's ceiling, chunks and all — which is why opening a file shows a percentage rather than a spinner that
 * cannot tell ten seconds from ten minutes over SSH.
 *
 * Editing rules, because a phone editor that lies is worse than none:
 *
 *  - the Save button exists only while there is something unsaved, and says so with its alpha;
 *  - a file the far side refused to send whole (over the text ceiling) opens *read-only* — the screen never offers
 *    to write back a fragment of a file it has only seen part of;
 *  - leaving with unsaved changes asks: Save and close, Discard, or Keep editing. A swipe away is the pager's own
 *    gesture and does not ask — the Back button and the header arrow do.
 */
class FileViewerView(context: Context) : LinearLayout(context) {

	/** Set by the host: the header arrow and a confirmed Back both land on the list the file was opened from —
	 * the file manager or the changes list. */
	var onBackToList: (() -> Unit)? = null

	private var ops: WorkspaceFileOps? = null
	private var target: WorkspaceTarget? = null
	private var currentPath: String? = null
	private var currentEntry: FileCommands.FileEntry? = null

	/** True while a read or a save is in flight; taps and gestures that assume a settled file are held off. */
	private var busy = false

	/** Bumped on every open; an answer carrying an older number belongs to a file no longer on screen. */
	private var generation = 0

	/** Whether the editor accepts typing — false for read-only previews. */
	private var editable = false

	/**
	 * The 1-based inclusive line ranges to tint once a text file is on screen — the changes page's answer to "which
	 * lines are new". Empty for every open that did not come from there, and clamped to the file as read: a diff
	 * computed seconds ago can still name a line this file no longer has.
	 */
	private var pendingHighlights: List<IntRange> = emptyList()

	/** Whether the text on screen differs from what was loaded or saved. */
	private var dirty = false

	/** True while [setText] runs, so the watcher does not read our own edit as the user's. */
	private var settingText = false

	/** What the user has unsaved, for the discard dialog to name. */
	val unsavedChanges: Boolean get() = dirty

	private lateinit var nameView: TextView
	private lateinit var pathView: TextView
	private lateinit var statusView: TextView
	private lateinit var saveButton: ImageView
	private lateinit var editText: EditText
	private lateinit var imageTile: ImageView
	private lateinit var contentFrame: FrameLayout
	private lateinit var messageBox: LinearLayout
	private lateinit var messageIcon: ImageView
	private lateinit var messageText: TextView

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
		showMessage(R.drawable.ic_file, "No file open", "Open one from the Files screen — tap any file and it lands here.")
	}

	private fun buildHeader(context: Context) {
		val header = LinearLayout(context).apply {
			orientation = HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
		}
		header.addView(
			ScreenUi.iconButton(context, R.drawable.ic_arrow_back, "Back to the list") { requestBack() },
		)
		val titleColumn = LinearLayout(context).apply {
			orientation = VERTICAL
			layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply {
				marginStart = ScreenUi.dp(context, 10)
			}
		}
		nameView = TextView(context).apply {
			text = "File viewer"
			setTextColor(Color.WHITE)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
			typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
			maxLines = 1
			ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
		}
		titleColumn.addView(nameView)
		pathView = TextView(context).apply {
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
			setTextColor(ScreenUi.MUTED)
			maxLines = 1
			ellipsize = android.text.TextUtils.TruncateAt.START
			visibility = View.GONE
		}
		titleColumn.addView(pathView)
		header.addView(titleColumn)
		saveButton = ScreenUi.iconButton(context, R.drawable.ic_save, "Save this file") { save(null) }
		ScreenUi.setEnabled(saveButton, false)
		header.addView(saveButton)
		addView(header)

		statusView = ScreenUi.body(context, "").apply {
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
			setPadding(0, ScreenUi.dp(context, 8), 0, 0)
			visibility = View.GONE
		}
		addView(statusView)
		addView(ScreenUi.hairline(context).apply {
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, ScreenUi.dp(context, 1)).apply {
				topMargin = ScreenUi.dp(context, 10)
				bottomMargin = ScreenUi.dp(context, 10)
			}
		})

		contentFrame = FrameLayout(context).apply {
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f)
		}

		// The text editor: monospace on the code surface, the same shade the detail sheets use for command blocks.
		val textScroll = ScrollView(context).apply {
			id = VIEW_TEXT
			isFillViewport = true
		}
		editText = EditText(context).apply {
			setTypeface(Typeface.MONOSPACE, Typeface.NORMAL)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
			setTextColor(Color.WHITE)
			setHint("This file is empty.")
			setHintTextColor(ScreenUi.MUTED)
			gravity = Gravity.TOP or Gravity.START
			setPadding(ScreenUi.dp(context, 14), ScreenUi.dp(context, 12), ScreenUi.dp(context, 14), ScreenUi.dp(context, 12))
			inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE
			background = ScreenUi.roundedSurface(context, 12, ScreenUi.CODE_SURFACE, 0x00000000)
			addTextChangedListener(object : TextWatcher {
				override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
				override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
				override fun afterTextChanged(s: Editable?) {
					if (!settingText && editable && !dirty) {
						dirty = true
						updateSaveButton()
					}
				}
			})
		}
		textScroll.addView(editText)
		contentFrame.addView(textScroll)

		// The image: fit to the pane on the code surface, so a photo keeps its shape and the letterbox reads as
		// part of the viewer rather than a gap in the layout.
		imageTile = ImageView(context).apply {
			id = VIEW_IMAGE
			scaleType = ImageView.ScaleType.FIT_CENTER
			visibility = View.GONE
			setPadding(ScreenUi.dp(context, 8), ScreenUi.dp(context, 8), ScreenUi.dp(context, 8), ScreenUi.dp(context, 8))
		}
		contentFrame.addView(imageTile)

		// The catch-all: what the file is, why there is nothing to show, in one centered card.
		messageBox = LinearLayout(context).apply {
			id = VIEW_MESSAGE
			orientation = VERTICAL
			gravity = Gravity.CENTER
			setPadding(ScreenUi.dp(context, 24), 0, ScreenUi.dp(context, 24), 0)
		}
		messageIcon = ImageView(context).apply {
			scaleType = ImageView.ScaleType.CENTER_INSIDE
			layoutParams = LinearLayout.LayoutParams(ScreenUi.dp(context, 44), ScreenUi.dp(context, 44))
		}
		messageBox.addView(messageIcon)
		messageText = TextView(context).apply {
			gravity = Gravity.CENTER
			setTextColor(ScreenUi.MUTED)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
			layoutParams = LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 14)
			}
		}
		messageBox.addView(messageText)
		contentFrame.addView(messageBox)

		addView(contentFrame)
	}

	/** Point this screen at a workspace. The file itself arrives later, from a [FileManagerView] tap. */
	fun bind(ops: WorkspaceFileOps, target: WorkspaceTarget?) {
		this.ops = ops
		this.target = target
	}

	/** Open [path] — the manager's or the changes list's tap, and this screen's whole job in one call. */
	fun open(path: String, entry: FileCommands.FileEntry, changedLines: List<IntRange> = emptyList()) {
		val workspace = target
		val operations = ops
		currentPath = path
		currentEntry = entry
		generation++
		val myGeneration = generation
		dirty = false
		editable = false
		pendingHighlights = changedLines
		updateSaveButton()
		nameView.text = entry.name
		pathView.text = path
		pathView.visibility = View.VISIBLE
		if (workspace == null || operations == null) {
			showMessage(R.drawable.ic_alert, "Files are not available", "This screen needs a workspace to read from.")
			return
		}
		busy = true
		showMessage(
			iconFor(entry),
			"Reading ${entry.name}…",
			if (entry.kind == FileCommands.FileKind.IMAGE) "Fetching the image from ${TargetCommands.label(workspace)}." else "Fetching the file from ${TargetCommands.label(workspace)}.",
		)
		val cap =
			if (entry.kind == FileCommands.FileKind.IMAGE) {
				FileCommands.IMAGE_READ_CAP_BYTES
			} else {
				FileCommands.TEXT_READ_CAP_BYTES
			}
		operations.read(
			workspace,
			path,
			cap,
			onProgress = { done, total ->
				if (myGeneration == generation && total > 0) {
					setStatus("Reading… ${done * 100 / total}%", ScreenUi.MUTED)
				}
			},
			onDone = { outcome ->
				if (myGeneration != generation) {
					return@read
				}
				busy = false
				setStatus("", ScreenUi.MUTED)
				when (outcome) {
					is WorkspaceFileOps.ReadOutcome.Contents -> deliver(myGeneration, outcome.bytes, entry, cap)
					is WorkspaceFileOps.ReadOutcome.TooBig -> showTooBig(outcome.sizeBytes, entry)
					WorkspaceFileOps.ReadOutcome.NotAFile ->
						showMessage(R.drawable.ic_alert, "It is not there", "$path could not be read as a file — it may have moved or been deleted.")
					is WorkspaceFileOps.ReadOutcome.Failed ->
						showMessage(R.drawable.ic_alert, "Could not open the file", outcome.message)
				}
			},
		)
	}

	/** What to do with bytes that arrived whole: a picture, text, or the honest "no preview". */
	private fun deliver(myGeneration: Int, bytes: ByteArray, entry: FileCommands.FileEntry, cap: Long) {
		if (entry.kind == FileCommands.FileKind.IMAGE) {
			// Decode off the main thread: an eight-megabyte photo is 32 MB of pixels, and painting that inline is
			// how a viewer freezes at the exact moment the picture appears.
			ops?.decodeForViewer(bytes, VIEWER_MAX_DIM) { bitmap ->
				if (myGeneration != generation) {
					return@decodeForViewer
				}
				if (bitmap == null) {
					showMessage(R.drawable.ic_image, "Cannot display this image", "${entry.name} is not an image this device can decode.")
				} else {
					showImage(bitmap)
				}
			}
			return
		}
		if (looksBinary(bytes)) {
			showMessage(
				R.drawable.ic_file,
				"No preview for this file",
				"${entry.name} is ${FileCommands.formatSize(bytes.size.toLong())} of binary data. It is not text this screen can show — the agent in the chat can still work on it.",
			)
			return
		}
		showText(bytes, whole = bytes.size.toLong() < cap)
	}

	private fun showText(bytes: ByteArray, whole: Boolean) {
		editable = whole
		val text = String(bytes, Charsets.UTF_8)
		settingText = true
		editText.setText(colouredText(text))
		settingText = false
		dirty = false
		updateSaveButton()
		contentFrame.visibility = View.VISIBLE
		messageBox.visibility = View.GONE
		imageTile.visibility = View.GONE
		(findViewById<View>(VIEW_TEXT) as ScrollView).visibility = View.VISIBLE
		// A file over the text ceiling is a preview, not an editor: reading it is fine, writing a fragment of it
		// back would destroy the part nobody has seen.
		if (!whole) {
			setStatus(
				"Showing the first ${FileCommands.formatSize(bytes.size.toLong())} — the file is larger, so it stays read-only.",
				ScreenUi.MUTED,
			)
		} else {
			// The save icon sits at the disabled alpha until there is something to save — invisible, in practice,
			// to anyone who does not know it is there. Say what it does while the file is fresh.
			setStatus("Editable — tap the save icon at the top right to write your edits back.", ScreenUi.MUTED)
		}
		// Read-only means no caret and no keyboard, but the text still selects and scrolls.
		editText.isFocusable = whole
		editText.isFocusableInTouchMode = whole
		editText.isCursorVisible = whole
		editText.setTextIsSelectable(!whole)
		// The changed lines go on last: spans over the final text, then the scroll to the first of them. Only a
		// whole file gets them — a truncated preview would tint lines the far side never sent.
		if (whole && pendingHighlights.isNotEmpty()) {
			applyChangeHighlights(text)
		}
	}

	/**
	 * The file's text with the highlighter's colours applied. The scanning is [SyntaxHighlighter]'s — the pure half,
	 * tested without a window; what lives here is the handful of lines that cannot be: spans onto an [EditText].
	 *
	 * Same span contract [applyChangeHighlights] keeps — sorted, non-overlapping, inside the text — plus one of its
	 * own: a heading carries a bold [StyleSpan] beside its colour, the one kind whose emphasis is not colour. The
	 * colours are read from [ScreenUi] at build time, so a Sparkle flip repaints them on the next read — this view
	 * is built per file, and `recreate()` rebuilds it.
	 *
	 * Detection rides the loaded file's own path, so a `.kt` file colours as Kotlin even when its first line says
	 * nothing; the shebang fallback covers the extension-less scripts. A file whose extension says nothing
	 * ([SyntaxLanguage.NONE]) stays plain — the honest answer, not a guess.
	 */
	private fun colouredText(text: String): SpannableStringBuilder {
		val builder = SpannableStringBuilder(text)
		if (text.isEmpty()) {
			return builder
		}
		val path = currentPath.orEmpty()
		if (path.isEmpty()) {
			return builder
		}
		for (span in SyntaxHighlighter.highlight(text, path)) {
			val colour = when (span.kind) {
				SyntaxKind.KEYWORD, SyntaxKind.HEADING -> ScreenUi.SYNTAX_KEYWORD
				SyntaxKind.STRING -> ScreenUi.SYNTAX_STRING
				SyntaxKind.COMMENT -> ScreenUi.SYNTAX_COMMENT
				SyntaxKind.NUMBER -> ScreenUi.SYNTAX_NUMBER
				SyntaxKind.ANNOTATION -> ScreenUi.SYNTAX_ANNOTATION
			}
			builder.setSpan(ForegroundColorSpan(colour), span.start, span.end, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
			if (span.kind == SyntaxKind.HEADING) {
				builder.setSpan(StyleSpan(Typeface.BOLD), span.start, span.end, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
			}
		}
		return builder
	}

	/**
	 * Tint the lines the changes page said differ, and scroll to the first one.
	 *
	 * The spans go on a copy of the text and replace it in one set, under the [settingText] guard like any other
	 * programmatic change — the watcher must not read our own annotation as the user's typing. Editing afterwards
	 * keeps the spans (a [SpannableStringBuilder] moves them with the text), and saving writes the text, never the
	 * tint: the highlight is a comment about the diff, not a part of the file.
	 */
	private fun applyChangeHighlights(text: String) {
		val spans = ChangesCommands.highlightOffsets(text, pendingHighlights)
		if (spans.isEmpty()) {
			return
		}
		val builder = SpannableStringBuilder(editText.text)
		for ((from, to) in spans) {
			builder.setSpan(BackgroundColorSpan(highlightFill), from, to, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
		}
		settingText = true
		editText.setText(builder)
		settingText = false
		setStatus("Highlighted lines are the ones that changed.", ScreenUi.MUTED)
		// Scroll to the first changed line once the text has been laid out; a view that has not measured yet keeps
		// its current position rather than guessing at an offset.
		val firstLine = pendingHighlights.minOf { it.first }.coerceAtLeast(1)
		editText.post {
			val layout = editText.layout ?: return@post
			val index = (firstLine - 1).coerceIn(0, (layout.lineCount - 1).coerceAtLeast(0))
			(findViewById<View>(VIEW_TEXT) as? ScrollView)?.scrollTo(0, layout.getLineTop(index).coerceAtLeast(0))
		}
	}

	private fun showImage(bitmap: android.graphics.Bitmap) {
		contentFrame.visibility = View.VISIBLE
		messageBox.visibility = View.GONE
		(findViewById<View>(VIEW_TEXT) as ScrollView).visibility = View.GONE
		imageTile.visibility = View.VISIBLE
		imageTile.setImageBitmap(bitmap)
		val entry = currentEntry
		if (entry != null) {
			setStatus(
				"${bitmap.width} × ${bitmap.height} px · ${FileCommands.formatSize(entry.sizeBytes)}",
				ScreenUi.MUTED,
			)
		}
	}

	/** The far side refused the whole file: say what it is and why nothing arrived, rather than a spinner forever. */
	private fun showTooBig(sizeBytes: Long, entry: FileCommands.FileEntry) {
		val limit =
			if (entry.kind == FileCommands.FileKind.IMAGE) {
				FileCommands.IMAGE_READ_CAP_BYTES
			} else {
				FileCommands.TEXT_READ_CAP_BYTES
			}
		showMessage(
			iconFor(entry),
			"${entry.name} is too large to preview",
			"It is ${FileCommands.formatSize(sizeBytes)}; this screen previews up to ${FileCommands.formatSize(limit)}. " +
				"The agent in the chat can still read and edit it where it lives.",
		)
	}

	private fun showMessage(icon: Int, title: String, detail: String) {
		contentFrame.visibility = View.VISIBLE
		(findViewById<View>(VIEW_TEXT) as ScrollView).visibility = View.GONE
		imageTile.visibility = View.GONE
		messageBox.visibility = View.VISIBLE
		messageIcon.setImageResource(icon)
		messageIcon.imageTintList = android.content.res.ColorStateList.valueOf(ScreenUi.MUTED)
		messageText.text = "$title\n\n$detail"
	}

	/**
	 * Write the editor's text back through [WorkspaceFileOps.write] — chunked, verified, and announced.
	 *
	 * [afterSave] is what "Save and close" rides on: the dialog must not close the file before the far side has
	 * confirmed the size, or a failed save would look like a successful exit.
	 */
	private fun save(afterSave: (() -> Unit)?) {
		val workspace = target
		val operations = ops
		val path = currentPath
		if (workspace == null || operations == null || path == null || busy || !editable) {
			return
		}
		busy = true
		// The generation the save belongs to. A save that outlives its file — the user swiped to the manager and
		// opened another one while the bytes were still in flight — must not touch the screen: the read now in
		// progress owns `busy`, and "Saved." over its "Reading…" (or a close riding `afterSave`) would be a lie
		// about the file on screen. The write itself still lands; only the callback is stale.
		val myGeneration = generation
		val text = editText.text.toString()
		setStatus("Saving…", ScreenUi.MUTED)
		operations.write(
			workspace,
			path,
			text.toByteArray(Charsets.UTF_8),
			onProgress = { done, total ->
				if (myGeneration == generation) {
					setStatus("Saving… $done of $total", ScreenUi.MUTED)
				}
			},
			onDone = { outcome ->
				if (myGeneration != generation) {
					return@write
				}
				busy = false
				when (outcome) {
					WorkspaceFileOps.WriteOutcome.Saved -> {
						dirty = false
						updateSaveButton()
						setStatus("Saved.", ScreenUi.OK)
						afterSave?.invoke()
					}
					is WorkspaceFileOps.WriteOutcome.Failed ->
						setStatus("Could not save: ${outcome.message}", ScreenUi.ERROR)
				}
			},
		)
	}

	/**
	 * The header arrow and the Back button's path out: ask before throwing away typing, then let the host slide back
	 * to the list. A file with nothing unsaved never sees a dialog — asking on every visit trains people to dismiss.
	 */
	fun requestBack() {
		if (!dirty) {
			onBackToList?.invoke()
			return
		}
		val name = currentEntry?.name ?: "this file"
		AlertDialog.Builder(context)
			.setTitle("Discard unsaved changes?")
			.setMessage("$name has changes that have not been written back to the workspace.")
			.setNegativeButton("Keep editing", null)
			.setNeutralButton("Discard") { _, _ ->
				dirty = false
				updateSaveButton()
				onBackToList?.invoke()
			}
			.setPositiveButton("Save and close") { _, _ -> save(afterSave = { onBackToList?.invoke() }) }
			.show()
	}

	private fun updateSaveButton() {
		ScreenUi.setEnabled(saveButton, editable && dirty && !busy)
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
		statusView.visibility = if (message.isEmpty()) View.GONE else View.VISIBLE
	}

	private fun iconFor(entry: FileCommands.FileEntry): Int =
		when (entry.kind) {
			FileCommands.FileKind.DIRECTORY -> R.drawable.ic_folder
			FileCommands.FileKind.IMAGE -> R.drawable.ic_image
			FileCommands.FileKind.CODE -> R.drawable.ic_code
			FileCommands.FileKind.TEXT -> R.drawable.ic_text
			FileCommands.FileKind.BINARY -> R.drawable.ic_file
		}

	companion object {
		/** The three content panes, switched by visibility rather than rebuilt — a file re-opened keeps its scroll. */
		private const val VIEW_TEXT = 0x0A1E_01
		private const val VIEW_IMAGE = 0x0A1E_02
		private const val VIEW_MESSAGE = 0x0A1E_03

		/** A preview decoded beyond this is sharper than any phone screen shows and costs twice the memory. */
		private const val VIEWER_MAX_DIM = 2048

		/**
		 * The tint for changed lines: the theme's own green at a quarter opacity — enough to read as "here" on the
		 * code surface without swallowing the text under it, and following Sparkle mode's palette like everything
		 * else here.
		 */
		private val highlightFill: Int get() = (ScreenUi.OK and 0x00FFFFFF) or 0x45000000
	}
}