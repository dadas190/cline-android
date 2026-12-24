package ai.cline.host

import android.app.AlertDialog
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Typeface
import android.util.TypedValue
import android.util.LruCache
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * The project's files, one screen swipe away from the chat — and, bound for picking, the workspace selector's folder
 * browser.
 *
 * One browser, two bindings: [bind] points it at a workspace to *browse* (the pager's page — walk the tree to see and
 * open what is there), [bindForPicking] points it at a folder to *choose* (the picker's browser — walk the tree to
 * pick a place to work). Both run the same [WorkspaceCommands] transport over the same [FileCommands]-shaped scripts,
 * so a workspace on Termux, inside a distro, or on a remote machine lists identically in either. Rows are built
 * programmatically, on the shared surface, no layout XML, with three things added because this screen is looked at
 * rather than glanced at on the way past:
 *
 *  - an icon per kind, so a folder of mixed files reads at a glance;
 *  - sizes, because "which of these is the big one" is half of why a file manager exists;
 *  - thumbnails for image files, fetched one at a time after the rows are already on screen — a folder of photos must
 *    never hold the listing hostage to ten transfers, and a thumbnail that fails simply leaves the icon.
 *
 * Tapping a file does not open it here: [onOpenFile] hands the path to the host, which slides the [FileViewerView] in
 * over the same pager. Navigation state ([currentPath], [showHidden]) survives page switches because the view does —
 * it is only rebuilt when the workspace itself changes.
 *
 * Picking mode is the same screen with the chrome swapped: folders only, a walk up to the nearest folder that exists
 * when the requested one does not yet, and a *Choose this folder* footer whose button hands the path on screen back
 * through [onChooseFolder] — see [bindForPicking].
 */
class FileManagerView(context: Context) : LinearLayout(context) {

	/** Set by the host: a row tap on a file, with the path the viewer should open. */
	var onOpenFile: ((path: String, entry: FileCommands.FileEntry) -> Unit)? = null

	/** Set by the host in picking mode: the footer's *Choose this folder* was pressed, with the folder on screen. */
	var onChooseFolder: ((path: String) -> Unit)? = null

	private var ops: WorkspaceFileOps? = null
	private var target: WorkspaceTarget? = null

	/** True when bound with [bindForPicking]: folders only, walk-up resolution, and the choose footer. */
	private var picking = false

	/**
	 * The path a picking session was asked to open that is not a directory yet. The listing walks up from it one
	 * parent at a time until something exists to list, and the note naming the request is shown when it lands.
	 */
	private var unresolvedRequest: String? = null

	/** The directory on screen. Starts at the workspace root and walks from there. */
	private var currentPath: String = "/"
	private var showHidden = false
	private var loading = false

	/** Bumped on every listing; a thumbnail answer carrying an older number is dropped unread. */
	private var generation = 0

	/** Thumbnails by path, so swiping back into a folder does not refetch what was already decoded. */
	private val thumbCache = LruCache<String, Bitmap>(32)

	/** The image rows of the current listing, in order, with the tile each would fill — what [fetchThumbnails] walks. */
	private val thumbSlots = mutableListOf<Pair<ImageView, String>>()

	private lateinit var headingView: TextView
	private lateinit var ledeView: TextView
	private lateinit var pathView: TextView
	private lateinit var statusView: TextView
	private lateinit var upButton: ImageView
	private lateinit var listContainer: LinearLayout
	private lateinit var hiddenToggle: CheckBox

	/**
	 * The picking-mode footer — the hairline and the *Choose this folder* button — GONE unless this view was bound
	 * with [bindForPicking]. It lives in the view rather than in the Activity that hosts it because its enabled
	 * state is the listing's own: a folder that is still loading cannot be chosen, and the view is the one that
	 * knows.
	 */
	private lateinit var footer: LinearLayout
	private lateinit var chooseButton: Button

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
		buildFooter(context)
	}

	private fun buildHeader(context: Context) {
		headingView = ScreenUi.heading(context, "Files")
		addView(headingView)
		ledeView = ScreenUi.lede(context, "The workspace you picked, as its own file system sees it.").apply {
			setTextColor(ScreenUi.MUTED)
		}
		addView(ledeView)

		// The toolbar — one inline row: up, the path, then the folder's own controls. This was two stacked bars
		// once, and the split read as unrelated chrome on a phone: the back button stranded above the path it
		// belongs to, and the hidden-files checkbox floating wherever the leftover width happened to put it. One
		// row, everything vertically centred, and the path is the only part that gives — it ellipsizes at its
		// *start* because the interesting end of `/home/cline/projects/app/src` is the right of it.
		val toolbar = LinearLayout(context).apply {
			orientation = HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
				topMargin = ScreenUi.dp(context, 16)
			}
		}
		upButton = ScreenUi.iconButton(context, R.drawable.ic_arrow_back, "Up one folder", targetDp = 40) {
			goToParent()
		}
		toolbar.addView(upButton)
		pathView = TextView(context).apply {
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
			setTextColor(ScreenUi.MUTED)
			maxLines = 1
			ellipsize = android.text.TextUtils.TruncateAt.START
			layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply {
				marginStart = ScreenUi.dp(context, 8)
				marginEnd = ScreenUi.dp(context, 4)
			}
		}
		toolbar.addView(pathView)
		toolbar.addView(
			ScreenUi.iconButton(context, R.drawable.ic_add, "New folder", targetDp = 40) { promptForNewFolder() },
		)
		toolbar.addView(
			ScreenUi.iconButton(context, R.drawable.ic_refresh, "Reload this folder", targetDp = 40) {
				load(currentPath)
			},
		)

		// The hidden-files switch stays a checkbox — a toggle the user sets once per session reads worse than the
		// checkbox they can see the state of — but it wraps to its content now, so it sits hard against the right
		// edge of the row instead of drifting into the middle of it.
		hiddenToggle = CheckBox(context).apply {
			text = "Hidden"
			textSize = 12.5f
			setTextColor(ScreenUi.MUTED)
			buttonTintList = android.content.res.ColorStateList.valueOf(ScreenUi.LINK)
			isSingleLine = true
			layoutParams = LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
				marginStart = ScreenUi.dp(context, 2)
			}
			setOnCheckedChangeListener { _, checked ->
				if (checked != showHidden) {
					showHidden = checked
					load(currentPath)
				}
			}
		}
		toolbar.addView(hiddenToggle)
		addView(toolbar)

		statusView = ScreenUi.body(context, "").apply {
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
			setPadding(0, ScreenUi.dp(context, 8), 0, 0)
		}
		addView(statusView)
		addView(ScreenUi.hairline(context).apply {
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, ScreenUi.dp(context, 1)).apply {
				topMargin = ScreenUi.dp(context, 10)
				bottomMargin = ScreenUi.dp(context, 4)
			}
		})

		val scroll = ScrollView(context).apply {
			isFillViewport = true
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f)
		}
		listContainer = LinearLayout(context).apply { orientation = VERTICAL }
		scroll.addView(listContainer)
		addView(scroll)
	}

	/**
	 * The picking-mode footer: a hairline, then the one filled button [ScreenUi.primaryButton] is for — the action
	 * that ends the screen. Hidden for the pager's page; [bindForPicking] shows it.
	 */
	private fun buildFooter(context: Context) {
		footer = LinearLayout(context).apply {
			orientation = VERTICAL
			visibility = GONE
			layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
		}
		footer.addView(ScreenUi.hairline(context))
		chooseButton = ScreenUi.primaryButton(context, "Choose this folder") { choose() }
		// primaryButton brings its own MATCH_PARENT/WRAP_CONTENT layout params, which hold in this column; the
		// margin is what keeps the button off the hairline.
		(chooseButton.layoutParams as? LayoutParams)?.topMargin = ScreenUi.dp(context, 12)
		footer.addView(chooseButton)
		addView(footer)
	}

	/**
	 * Point this screen at a workspace. Called once per host instance, from the Activity's create path — a null target
	 * (no workspace chosen, or one whose connection was forgotten) is a state to explain, not a crash to risk: the
	 * listing simply has nothing to stand on and says so. The root it opens at is the workspace's own, because that
	 * is the folder the agent works in and the one worth starting from.
	 */
	fun bind(ops: WorkspaceFileOps, target: WorkspaceTarget?, profile: WorkspaceProfile?) {
		this.ops = ops
		this.target = target
		picking = false
		unresolvedRequest = null
		footer.visibility = GONE
		thumbCache.evictAll()
		if (target == null || profile == null) {
			currentPath = "/"
			ledeView.text = "No workspace is connected right now."
			pathView.text = "/"
			// Two different dead ends, and the words have to tell them apart: never having chosen one is a first
			// run, while a profile whose SSH connection was forgotten is a repair the picker can finish.
			setStatus(
				if (profile != null) {
					"The workspace \"${profile.name}\" cannot be reached right now — its connection may have been " +
						"forgotten. Choose it again from the workspace picker."
				} else {
					"Choose a workspace first — the file manager opens the folder it works in."
				},
				ScreenUi.MUTED,
			)
			renderListing(emptyList())
			return
		}
		ledeView.text = "${profile.name} · ${TargetCommands.label(target)}"
		currentPath = profile.workspaceRoot.trimEnd('/').ifEmpty { "/" }
		load(currentPath)
	}

	/**
	 * Point this screen at a folder to *pick* rather than a workspace to browse — this is the workspace selector's
	 * folder browser. Same transport, same rows, same toolbar; three things differ:
	 *
	 *  - only folders are listed. This chooses where work happens, not which file to open, and a file row that does
	 *    nothing when tapped is worse than no row. The far side agrees: the listing script drops its file branches
	 *    entirely ([FileCommands.listScript]'s `directoriesOnly`), so no size is ever computed for a row nobody shows.
	 *  - a requested path that is not a directory walks up to the nearest folder that is, and says so — the picker
	 *    suggests `<home>/cline-workspace` before it has been created, and "that folder does not exist" is a dead end
	 *    in a browser whose whole job is to find one.
	 *  - the footer's *Choose this folder* button hands [currentPath] back through [onChooseFolder], disabled while a
	 *    listing is in flight.
	 *
	 * A null target is the browser's other dead end — the workspace it was opened for is no longer configured — and
	 * says so instead of listing anything.
	 */
	fun bindForPicking(ops: WorkspaceFileOps, target: WorkspaceTarget?, initialPath: String) {
		this.ops = ops
		this.target = target
		picking = true
		thumbCache.evictAll()
		headingView.text = "Choose a folder"
		ledeView.text =
			if (target != null) {
				"Navigating ${TargetCommands.label(target)}. Tap a folder to open it, then choose the one you want to work in."
			} else {
				""
			}
		footer.visibility = VISIBLE
		if (target == null) {
			currentPath = "/"
			pathView.text = "/"
			upButton.isEnabled = false
			upButton.alpha = 0.4f
			chooseButton.isEnabled = false
			// No listing to stand on, and nothing to draw in its place: the sentence above is the whole screen.
			setStatus("The workspace this browser was opened for is no longer configured.", ScreenUi.ERROR)
			return
		}
		unresolvedRequest = initialPath.takeIf { it.startsWith("/") }
		load(unresolvedRequest ?: "/")
	}

	/** The footer's button: hand the folder on screen back to whoever bound this view for picking. */
	private fun choose() {
		if (loading) {
			setStatus("Wait for the folder to finish loading.", ScreenUi.MUTED)
			return
		}
		onChooseFolder?.invoke(currentPath)
	}

	/**
	 * Read [path] on the target and redraw the rows around whatever comes back. In picking mode a path that is not a
	 * directory walks up to its parent instead of dead-ending, and the walk's first success says where it landed.
	 */
	private fun load(path: String) {
		val workspace = target
		val operations = ops
		currentPath = path
		pathView.text = path
		upButton.isEnabled = path != "/"
		upButton.alpha = if (path == "/") 0.4f else 1f
		if (workspace == null || operations == null) {
			setStatus("Files are not available on this screen yet.", ScreenUi.MUTED)
			renderListing(emptyList())
			return
		}
		loading = true
		chooseButton.isEnabled = false
		generation++
		val myGeneration = generation
		listContainer.removeAllViews()
		listContainer.addView(
			ScreenUi.body(context, "Reading $path…").apply {
				setPadding(0, ScreenUi.dp(context, 14), 0, 0)
			},
		)
		setStatus("", ScreenUi.MUTED)
		operations.list(workspace, path, showHidden, picking) { listing ->
			if (myGeneration != generation) {
				// A newer listing started while this one was in flight; its rows will say the truth.
				return@list
			}
			loading = false
			chooseButton.isEnabled = true
			when (listing) {
				is FileCommands.Listing.Failed -> {
					unresolvedRequest = null
					setStatus(listing.message, ScreenUi.ERROR)
					renderListing(emptyList())
				}
				FileCommands.Listing.NotADirectory -> {
					val parent = TargetCommands.parentPath(path)
					if (picking && unresolvedRequest != null && parent != path) {
						// Keep walking up; the note naming the request is shown when a listing finally lands.
						load(parent)
					} else {
						unresolvedRequest = null
						setStatus("There is no folder at $path any more.", ScreenUi.ERROR)
						renderListing(emptyList())
					}
				}
				is FileCommands.Listing.Entries -> {
					val request = unresolvedRequest
					unresolvedRequest = null
					setStatus(
						if (picking && request != null && request != path) {
							"$request does not exist yet — showing $path."
						} else {
							""
						},
						ScreenUi.MUTED,
					)
					renderListing(listing.entries)
				}
			}
		}
	}

	/**
	 * Redraw the rows. Folders first, hidden last, everything alphabetical — the order a folder listing is read in.
	 * Picking mode keeps only the folders: an empty one says "No folders here." rather than "This folder is empty.",
	 * because files may well be in it — they are just not somewhere this screen can choose between.
	 */
	private fun renderListing(entries: List<FileCommands.FileEntry>) {
		listContainer.removeAllViews()
		generation++
		val myGeneration = generation
		thumbSlots.clear()
		if (currentPath != "/") {
			listContainer.addView(parentRow())
		}
		val sorted = entries
			.filter { it.name != "." && it.name != ".." && !it.name.contains('/') && (!picking || it.isDirectory) }
			.sortedWith(
				compareBy(
					{ if (it.isDirectory) 0 else 1 },
					{ it.name.startsWith(".") },
					{ it.name.lowercase() },
				),
			)
		if (sorted.isEmpty()) {
			listContainer.addView(
				ScreenUi.body(context, if (picking) "No folders here." else "This folder is empty.").apply {
					setPadding(0, ScreenUi.dp(context, 14), 0, 0)
				},
			)
			return
		}
		for (entry in sorted) {
			listContainer.addView(row(entry))
		}
		fetchThumbnails(myGeneration)
	}

	private fun parentRow(): View =
		fileRow(
			FileCommands.FileEntry("..", 'D', 0),
			overrideName = "↑ Parent folder",
			overrideTint = ScreenUi.LINK,
		) { load(TargetCommands.parentPath(currentPath)) }

	/** One row: icon tile, name, size, chevron. Directories navigate; files hand themselves to [onOpenFile]. */
	private fun row(entry: FileCommands.FileEntry): View {
		val path = TargetCommands.joinPath(currentPath, entry.name)
		val view =
			if (entry.isDirectory) {
				fileRow(entry) { if (!loading) load(path) }
			} else {
				fileRow(entry) {
					if (!loading) {
						onOpenFile?.invoke(path, entry)
					}
				}
			}
		// Image rows queue a thumbnail slot; the tile is the row's tag, set by [fileRow].
		if (!entry.isDirectory && entry.kind == FileCommands.FileKind.IMAGE && view.tag is ImageView) {
			thumbSlots += (view.tag as ImageView) to path
		}
		return view
	}

	private fun fileRow(
		entry: FileCommands.FileEntry,
		overrideName: String? = null,
		overrideTint: Int? = null,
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
		// The icon tile: a rounded CARD square with the kind's glyph in it. Thumbnails replace the glyph in place
		// once their fetch lands, so the row never changes shape when one arrives.
		val icon = ImageView(context).apply {
			scaleType = ImageView.ScaleType.CENTER_INSIDE
			setPadding(ScreenUi.dp(context, 8), ScreenUi.dp(context, 8), ScreenUi.dp(context, 8), ScreenUi.dp(context, 8))
			setImageResource(iconFor(entry))
			imageTintList = android.content.res.ColorStateList.valueOf(overrideTint ?: tintFor(entry))
			background = ScreenUi.roundedSurface(context, 10, ScreenUi.CARD, 0x00000000)
			layoutParams = LayoutParams(ScreenUi.dp(context, 38), ScreenUi.dp(context, 38))
		}
		row.addView(icon)
		val column = LinearLayout(context).apply {
			orientation = VERTICAL
			layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply {
				marginStart = ScreenUi.dp(context, 12)
			}
		}
		val hidden = entry.name.startsWith(".")
		column.addView(
			TextView(context).apply {
				text = overrideName ?: entry.name
				setTextColor(if (hidden && overrideTint == null) ScreenUi.MUTED else android.graphics.Color.WHITE)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
				maxLines = 1
				ellipsize = android.text.TextUtils.TruncateAt.END
				typeface = if (entry.isDirectory) Typeface.create(Typeface.DEFAULT, Typeface.BOLD) else Typeface.DEFAULT
			},
		)
		if (entry.isFile && entry.sizeBytes > 0) {
			column.addView(
				TextView(context).apply {
					text = FileCommands.formatSize(entry.sizeBytes)
					setTextColor(ScreenUi.MUTED)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
				},
			)
		}
		row.addView(column)
		row.addView(
			ScreenUi.statusIcon(context, R.drawable.ic_chevron_right, ScreenUi.MUTED, "", sizeDp = 18),
		)
		// TalkBack reads the row as what it is: "src, folder" rather than a name and a silence.
		row.contentDescription =
			(overrideName ?: entry.name) + if (entry.isDirectory) ", folder" else ", file"
		row.tag = icon
		return row
	}

	/**
	 * Fill the image tiles of the current listing, one fetch at a time, after the rows are already on screen.
	 *
	 * Sequential on purpose: [TermuxUiRunner] refuses overlapping commands, and an SSH target would otherwise get ten
	 * near-simultaneous transfers for one folder. A slot already in the cache paints without a fetch; a fetch that
	 * fails — a too-big photo, a file that is not really an image — simply leaves the kind's icon, which is why no
	 * error is shown for one. [MAX_THUMBS_PER_LISTING] bounds the worst case: a folder of a hundred photos costs
	 * twelve transfers, not a hundred.
	 */
	private fun fetchThumbnails(myGeneration: Int) {
		val workspace = target
		val operations = ops
		if (workspace == null || operations == null) {
			return
		}
		val slots = thumbSlots.take(FileCommands.MAX_THUMBS_PER_LISTING)
		fun step(index: Int) {
			if (index >= slots.size) {
				return
			}
			val (tile, path) = slots[index]
			val cached = thumbCache.get(path)
			if (cached != null) {
				if (myGeneration == generation) {
					tile.setImageBitmap(cached)
					tile.imageTintList = null
				}
				step(index + 1)
				return
			}
			operations.thumbnail(workspace, path) { bitmap ->
				if (myGeneration != generation) {
					return@thumbnail
				}
				if (bitmap != null) {
					thumbCache.put(path, bitmap)
					tile.setImageBitmap(bitmap)
					// The tint was for the glyph; a photograph wants none of it.
					tile.imageTintList = null
				}
				step(index + 1)
			}
		}
		step(0)
	}

	/** The glyph a row wears before (or instead of) a thumbnail. */
	private fun iconFor(entry: FileCommands.FileEntry): Int =
		when (entry.kind) {
			FileCommands.FileKind.DIRECTORY -> R.drawable.ic_folder
			FileCommands.FileKind.IMAGE -> R.drawable.ic_image
			FileCommands.FileKind.CODE -> R.drawable.ic_code
			FileCommands.FileKind.TEXT -> R.drawable.ic_text
			FileCommands.FileKind.BINARY -> R.drawable.ic_file
		}

	/**
	 * The tile's colour. Folders take the accent — they are the rows that go somewhere — images a green that reads as
	 * "a picture" against both palettes, and everything else stays quiet so a long list does not become a rainbow.
	 */
	private fun tintFor(entry: FileCommands.FileEntry): Int =
		when (entry.kind) {
			FileCommands.FileKind.DIRECTORY -> ScreenUi.LINK
			FileCommands.FileKind.IMAGE -> 0xFF7BC98A.toInt()
			FileCommands.FileKind.CODE -> ScreenUi.LINK
			FileCommands.FileKind.TEXT -> ScreenUi.MUTED
			FileCommands.FileKind.BINARY -> ScreenUi.MUTED
		}

	private fun goToParent() {
		if (currentPath != "/") {
			load(TargetCommands.parentPath(currentPath))
		}
	}

	/**
	 * The picker's new-folder dialog, same rules: a plain name, no slashes, and the listing reloads into the folder
	 * that was just made — the user asked for a place to put things, and landing inside it answers the question.
	 */
	private fun promptForNewFolder() {
		val workspace = target
		val operations = ops
		if (workspace == null || operations == null || loading) {
			return
		}
		val input = ScreenUi.field(context, "folder name")
		val dialog = AlertDialog.Builder(context)
			.setTitle("New folder in $currentPath")
			.setView(input)
			.setNegativeButton("Cancel", null)
			.setPositiveButton("Create") { _, _ -> }
			.create()
		dialog.show()
		// Re-bound after show, for the same reason the picker's is: the default positive button would dismiss on an
		// invalid name and the user would only see the folder fail to appear.
		dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
			val name = input.text.toString().trim()
			if (name.isBlank() || name.contains('/') || name == "." || name == "..") {
				input.error = "Use a plain folder name with no slashes"
				return@setOnClickListener
			}
			dialog.dismiss()
			setStatus("Creating ${TargetCommands.joinPath(currentPath, name)}…", ScreenUi.MUTED)
			operations.createFolder(workspace, currentPath, name) { ok, message ->
				if (!ok) {
					setStatus(message ?: "The folder could not be created.", ScreenUi.ERROR)
					return@createFolder
				}
				load(TargetCommands.joinPath(currentPath, name))
			}
		}
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
		statusView.visibility = if (message.isEmpty()) View.GONE else View.VISIBLE
	}
}