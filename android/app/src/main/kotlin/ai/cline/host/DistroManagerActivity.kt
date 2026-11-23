package ai.cline.host

import android.content.Context
import android.graphics.Color
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.widget.addTextChangedListener

/**
 * Install and remove the Linux distros that appear in [WorkspaceSelectorActivity].
 *
 * Everything here is `proot-distro`, the same tool a user would run by hand, so nothing about this screen is a private
 * contract that can drift from the CLI. proot-distro 5.x works from OCI images: `list -q` prints one installed container
 * per line, `install <image>[:tag] [-n name]` pulls and unpacks one, and `remove <name>` deletes it without asking.
 *
 * Only the read-only listing runs through Cline. Installing and removing are handed to Termux as a copied command —
 * [Fix.COPY_COMMAND] explains why: `RUN_COMMAND` returns output only when the process exits, so a download driven from
 * here is a silent screen for minutes, while the same line pasted into Termux shows its progress and answers anything it
 * wants confirmed. Removal additionally destroys the distro's data, so it keeps a confirmation dialog before the command
 * is even copied.
 *
 * Nothing can be copied before something has been chosen. This screen used to open with `ubuntu:24.04` already in the image
 * field and a copy button under it, which meant one tap on entry handed over the largest download on the list — on a metered
 * phone connection that is a bill rather than a typo. So the choices are tiles, the fields behind them are collapsed behind
 * *Use another image*, and the command preview with its copy control appears only once a distro has been picked ([DistroInstallModel]
 * answers null until then). The preview is the same string that gets copied, because a preview of something else is decoration.
 *
 * Search covers the images no curated tile can name. `proot-distro search` is the tool's own Docker Hub lookup and it only
 * reads, so — unlike installing — it runs through Cline exactly like the distro listing does. [DistroSearchModel] builds the
 * command and parses the names; a result becomes a choice through the same [choose] as a tile does, with the same preview and
 * the same copy-and-run-in-Termux handover afterwards. Searching never installs: it only fills in what the next command names.
 */
class DistroManagerActivity : AppCompatActivity() {

	/** Assigned in `onCreate`: an Activity's base context does not exist until Android attaches it, so building the
	 * runner (which reads `applicationContext`) as a property initializer crashes before the first frame. */
	private lateinit var runner: TermuxUiRunner

	private var installed: List<String> = emptyList()

	/** Set while a command is in flight so [onResume] does not start a second one behind it. */
	private var working = false

	/**
	 * What to show after the next resume, when the reason for leaving was a copied command.
	 *
	 * The refresh that runs on resume otherwise clears the status line, which leaves someone who just ran
	 * `proot-distro install` in Termux back at "No distros installed yet." with no explanation of what they are looking at.
	 */
	private var returnNote: String? = null

	private lateinit var statusView: TextView
	private lateinit var installedList: LinearLayout

	/** The four offered images; rebuilt on selection so the chosen one carries its accent edge. */
	private lateinit var suggestionContainer: LinearLayout

	/** The Docker Hub search: the term, the control that starts it, and the tiles its answers turn into. */
	private lateinit var searchInput: EditText
	private lateinit var searchButton: Button
	private lateinit var searchResults: LinearLayout

	/** The term [searchResults] belong to. Repeating it must not spend another Termux round trip and another Hub request. */
	private var searchedQuery = ""

	/**
	 * Whether the results that are not distributions are showing.
	 *
	 * Off by default, and a control rather than a deletion. Docker Hub ranks by popularity, so "rust" answers with twenty
	 * application images and buries whatever operating system is in there — but a filter that *hides* is worse than one that
	 * files, because a misclassified image may be exactly the one someone came for. So they move below a tap, not away.
	 */
	private var showOtherImages = false

	/** The names on screen, so a repaint can rebuild the tiles without asking Docker Hub again. */
	private var images: List<String> = emptyList()

	/**
	 * The detail sheet currently open, if any.
	 *
	 * Held for the same two reasons [WorkspaceSelectorActivity] holds one: Android throws when a popup outlives its window,
	 * and rendering a new set of results removes the view a sheet is anchored to.
	 */
	private var openSheet: PopupWindow? = null

	/** The command preview and its copy control. `GONE` until a distro has actually been picked. */
	private lateinit var installPanel: LinearLayout
	private lateinit var commandView: TextView
	private lateinit var copyButton: Button

	/** The typed-image half of the form, hidden behind *Use another image*. */
	private lateinit var advancedContainer: LinearLayout
	private lateinit var advancedToggle: Button
	private lateinit var imageInput: EditText
	private lateinit var nameInput: EditText

	/** Needed to convert a panel's position when it is revealed; see [DetailSheet.revealAndEmphasize]. */
	private lateinit var scroll: ScrollView
	private lateinit var column: LinearLayout

	/** The image the list currently marks as chosen, or empty for "nothing picked yet". */
	private var selectedImage = ""

	/** Every button that starts work, so one running command can disable the rest of the screen. */
	private val actionViews = mutableListOf<View>()

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		runner = TermuxUiRunner(this)
		setContentView(buildView())
		attachAmbientGlitter()
		RunCommandPermission.request(this)
	}

	/** Re-read after coming back to this screen; a stale list here would offer to remove a distro that is already gone. */
	override fun onResume() {
		super.onResume()
		if (!working) {
			// Coming back from Termux is the moment a copied install or removal has finished. The refresh says nothing
			// about why the user was sent away, and this screen cannot see the command end — so repeat the reason once.
			val note = returnNote
			returnNote = null
			loadInstalled(statusAfter = note)
		}
	}

	/** A popup whose window goes away does not vanish quietly, it throws — the same rule the picker follows. */
	override fun onPause() {
		super.onPause()
		DetailSheet.dismiss(openSheet)
		openSheet = null
	}

	override fun onDestroy() {
		if (::runner.isInitialized) {
			runner.dispose()
		}
		super.onDestroy()
	}

	private fun buildView(): View {
		val context = this
		column = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(
				ScreenUi.dp(context, 24),
				ScreenUi.dp(context, 24),
				ScreenUi.dp(context, 24),
				ScreenUi.dp(context, 32),
			)
		}

		column.addView(ScreenUi.backButton(context) { finish() })
		column.addView(ScreenUi.heading(context, "Linux distros"))
		column.addView(
			ScreenUi.lede(
				context,
				"Distros run inside Termux through proot-distro, and each one installed here becomes a place to work.",
			),
		)

		column.addView(ScreenUi.sectionLabel(context, "Installed"))
		installedList = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(installedList)

		column.addView(ScreenUi.sectionLabel(context, "Install a distro"))
		column.addView(
			ScreenUi.body(context, "Pick one. Cline copies the command and opens Termux; you press Enter there.").apply {
				setPadding(0, 0, 0, ScreenUi.dp(context, 4))
			},
		)

		suggestionContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(suggestionContainer)
		renderSuggestions()

		/*
		 * Docker Hub search. The four tiles above cover the distros someone usually wants; this covers everything else the
		 * same `install` command accepts, which is the difference between "a Linux distro" and "the box I actually need".
		 * Searching only reads, so it runs through Cline like the listing does — what gets copied afterwards is still a
		 * command for the user to run.
		 */
		column.addView(searchHeader(context))
		searchInput = ScreenUi.field(context, "Search images — try a distro name: alpine, gentoo, archlinux").apply {
			imeOptions = EditorInfo.IME_ACTION_SEARCH
			setOnEditorActionListener { _, actionId, _ ->
				if (actionId == EditorInfo.IME_ACTION_SEARCH || actionId == EditorInfo.IME_ACTION_DONE) {
					runSearch()
					true
				} else {
					false
				}
			}
		}
		searchButton = Button(context).apply {
			text = "Search"
			isAllCaps = false
			setTextColor(ScreenUi.LINK)
			background = ScreenUi.boxedSurface(context, 12)
			setPadding(ScreenUi.dp(context, 16), 0, ScreenUi.dp(context, 16), 0)
			minHeight = ScreenUi.dp(context, 48)
			setOnClickListener { runSearch() }
		}
		actionViews.add(searchButton)
		column.addView(
			LinearLayout(context).apply {
				orientation = LinearLayout.HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
				setPadding(0, ScreenUi.dp(context, 6), 0, 0)
				addView(searchInput, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
				addView(
					searchButton,
					LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
						.apply { leftMargin = ScreenUi.dp(context, 8) },
				)
			},
		)
		searchResults = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(searchResults)

		// Hidden until something is chosen. This screen used to open with `ubuntu:24.04` already in the field and a copy
		// button under it, so the first tap on entry handed over the largest download on the list — and on a metered phone
		// connection that is a bill, not a typo.
		installPanel = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			background = ScreenUi.roundedSurface(context, 12, ScreenUi.CARD, ScreenUi.BORDER)
			setPadding(
				ScreenUi.dp(context, 14),
				ScreenUi.dp(context, 12),
				ScreenUi.dp(context, 10),
				ScreenUi.dp(context, 12),
			)
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply { topMargin = ScreenUi.dp(context, 12) }
			visibility = View.GONE
		}
		installPanel.addView(
			ScreenUi.body(context, "Run this in Termux").apply {
				setTextColor(Color.WHITE)
				setTypeface(typeface, android.graphics.Typeface.BOLD)
			},
		)
		commandView = TextView(context).apply {
			setTextColor(Color.WHITE)
			typeface = android.graphics.Typeface.MONOSPACE
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
			setTextIsSelectable(true)
			setPadding(
				ScreenUi.dp(context, 10),
				ScreenUi.dp(context, 8),
				ScreenUi.dp(context, 10),
				ScreenUi.dp(context, 8),
			)
			background = ScreenUi.roundedSurface(context, 8, ScreenUi.CODE_SURFACE, ScreenUi.BORDER)
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply { topMargin = ScreenUi.dp(context, 8) }
		}
		installPanel.addView(commandView)
		copyButton = ScreenUi.primaryButton(context, COPY_INSTALL_LABEL) { copyInstall() }
		copyButton.layoutParams = LinearLayout.LayoutParams(
			LinearLayout.LayoutParams.MATCH_PARENT,
			LinearLayout.LayoutParams.WRAP_CONTENT,
		).apply { topMargin = ScreenUi.dp(context, 10) }
		actionViews.add(copyButton)
		installPanel.addView(copyButton)
		installPanel.addView(
			ScreenUi.body(context, "The download runs there, where its progress shows. Come back and this list refreshes.").apply {
				setPadding(0, ScreenUi.dp(context, 8), 0, 0)
			},
		)
		column.addView(installPanel)

		// The escape hatch for anyone who knows the image they want: a private registry, a rootfs URL, a different tag. Kept
		// off-screen by default because two text fields above four perfectly good choices is what made this screen look like
		// work. Revealing it never takes focus, so the keyboard does not pop over the list someone is still reading.
		advancedToggle = ScreenUi.linkButton(context, "Use another image") { toggleAdvanced() }
		column.addView(advancedToggle)
		advancedContainer = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			visibility = View.GONE
		}
		imageInput = ScreenUi.field(context, "Image, e.g. ubuntu:24.04 or ghcr.io/org/image:tag")
		nameInput = ScreenUi.field(context, "Container name (optional — defaults to the image name)")
		// The preview has to move with the typing, or it is a photograph of an earlier intent rather than a preview.
		imageInput.addTextChangedListener { refreshPanel() }
		nameInput.addTextChangedListener { refreshPanel() }
		advancedContainer.addView(imageInput)
		advancedContainer.addView(nameInput)
		column.addView(advancedContainer)

		statusView = ScreenUi.body(context, "").apply { setPadding(0, ScreenUi.dp(context, 16), 0, 0) }
		column.addView(statusView)

		scroll = ScrollView(context).apply {
			addView(column)
			isVerticalScrollBarEnabled = true
			layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
		}
		return LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setBackgroundColor(ScreenUi.SURFACE)
			addView(scroll)
		}
	}

	/** Rebuild the offered images so the chosen one carries its accent edge. Four views; cheap on every selection. */
	private fun renderSuggestions() {
		val context = this
		suggestionContainer.removeAllViews()
		for (suggestion in DistroInstallModel.SUGGESTIONS) {
			suggestionContainer.addView(suggestionTile(suggestion))
		}
	}

	/** One offered image as a tile: its name, and the one qualitative line that says why to pick it. */
	private fun suggestionTile(suggestion: DistroSuggestion): View {
		val context = this
		val chosen = suggestion.image == selectedImage
		val tile = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			isClickable = true
			isFocusable = true
			background = ScreenUi.tileBackground(context, chosen)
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
			setOnClickListener { choose(suggestion.image) }
		}
		tile.addView(ScreenUi.statusIcon(context, R.drawable.ic_terminal, ScreenUi.LINK, "", sizeDp = 22))
		val text = LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(ScreenUi.dp(context, 12), 0, ScreenUi.dp(context, 6), 0)
			addView(
				ScreenUi.body(context, suggestion.label).apply {
					setTextColor(Color.WHITE)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
				},
			)
			addView(ScreenUi.body(context, suggestion.tag))
		}
		tile.addView(text, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
		tile.addView(
			ScreenUi.statusIcon(
				context,
				R.drawable.ic_chevron_right,
				if (chosen) ScreenUi.LINK else ScreenUi.MUTED,
				"",
				sizeDp = 18,
			),
		)
		tile.contentDescription = "${suggestion.label}, ${suggestion.tag}"
		return tile
	}

	/**
	 * The search group's label line, with the caveats behind an info glyph.
	 *
	 * Same shape as the picker's group headers: one white label, and the paragraph it used to need lives one tap away. Here
	 * the paragraph matters more than usual — Docker Hub answers with images for CPUs this phone may not have, and that has
	 * to be said before someone downloads 400 MB rather than after.
	 */
	private fun searchHeader(context: Context): View {
		val header = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			setPadding(0, ScreenUi.dp(context, 22), 0, ScreenUi.dp(context, 2))
		}
		header.addView(
			TextView(context).apply {
				text = "Search Docker Hub"
				setTextColor(Color.WHITE)
				setTypeface(typeface, android.graphics.Typeface.BOLD)
				setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		header.addView(
			ScreenUi.iconButton(
				context,
				R.drawable.ic_info,
				"How searching for images works",
				tint = ScreenUi.MUTED,
				glyphDp = 16,
				targetDp = 34,
			) { anchor ->
				openSheet?.takeIf { it.isShowing }?.dismiss()
				openSheet = DetailSheet.show(
					anchor = anchor,
					title = "Searching Docker Hub",
					body = SEARCH_HELP,
					tone = ScreenUi.MUTED,
					onDismiss = { openSheet = null },
				)
			},
		)
		return header
	}

	/**
	 * Ask Docker Hub for image names matching the field.
	 *
	 * Submit-driven rather than per keystroke, and that is not a shortcut: Termux answers one `RUN_COMMAND` at a time and
	 * each one costs a round trip before it does anything, so a search fired on every character would queue behind the
	 * distro listing — and behind whatever the agent is running mid-turn. The keyboard's search action and the button are
	 * the trigger, and repeating the term that is already up does not ask again at all.
	 */
	private fun runSearch() {
		val query = searchInput.text.toString().trim()
		DistroSearchModel.problem(query)?.let {
			setStatus(it, ScreenUi.MUTED)
			return
		}
		if (!runner.ready()) {
			setStatus(unavailableMessage(), ScreenUi.ERROR)
			return
		}
		if (working) {
			setStatus(ONE_AT_A_TIME, ScreenUi.MUTED)
			return
		}
		val command = DistroSearchModel.commandFor(query) ?: return
		if (query == searchedQuery && images.isNotEmpty()) {
			DetailSheet.revealAndEmphasize(scroll, column, searchResults)
			return
		}
		beginWork("Searching Docker Hub for \"$query\"…")
		runner.run(command, DistroSearchModel.SEARCH_TIMEOUT_MS) { output -> renderOutcome(query, output) }
	}

	/** Show what a search answered: tiles, an honest nothing-matched line, or the tool's own reason. */
	private fun renderOutcome(query: String, output: TermuxUiRunner.Output) {
		endWork()
		when (val outcome = DistroSearchModel.classify(query, output.stdout, output.stderr, output.exitCode, output.failure)) {
			is DistroSearchOutcome.Found -> {
				searchedQuery = query
				images = outcome.images
				showOtherImages = false
				renderSearchResults()
				val split = DistroSearchModel.split(outcome.images)
				// When nothing matched, the sentence sits under the search box next to the control it explains — repeating it
				// in the status line below made one screen say the same thing twice. The status only adds something when there
				// are tiles above it to summarise.
				setStatus(
					if (split.distributions.isEmpty()) "" else resultsSummary(query, split, outcome.atLimit),
					ScreenUi.MUTED,
				)
				DetailSheet.revealAndEmphasize(scroll, column, searchResults)
			}
			is DistroSearchOutcome.NoMatches -> {
				images = emptyList()
				renderSearchResults(
					"Docker Hub has nothing for \"${outcome.query}\". Check the spelling, or try one broader word — " +
						"\"rust\" finds more than \"rust build container\".",
				)
				setStatus("", ScreenUi.MUTED)
			}
			is DistroSearchOutcome.Failed -> {
				images = emptyList()
				renderSearchResults(outcome.message)
				setStatus("", ScreenUi.MUTED)
			}
		}
	}

	/**
	 * The one line under the results, summarising what the list contains.
	 *
	 * "20 images for rust" reads like an invitation until you notice none of them is a distro, so the count that matters is
	 * the distributions among them. Callers only reach for this when at least one matched — when none did, there are no tiles
	 * and [NONE_A_DISTRIBUTION] says it where the eye already is.
	 */
	private fun resultsSummary(query: String, split: DistroSearchModel.SearchSplit, atLimit: Boolean): String {
		val distros = split.distributions.size
		val head = if (split.others.isEmpty()) {
			"${count(distros, "image")} for \"$query\". Pick one to see the command."
		} else {
			"$distros of the ${split.total} images for \"$query\" " +
				if (distros == 1) "is a Linux distribution." else "are Linux distributions."
		}
		return if (atLimit) "$head A narrower term finds a specific one." else head
	}

	/** "1 image" / "4 images". These strings state a count out loud, so an "(s)" in one reads as a bug rather than caution. */
	private fun count(noun: Int, word: String): String = "$noun ${if (noun == 1) word else word + "s"}"

	/**
	 * Rebuild the result tiles, with [note] underneath them when there is something to say about the list — a nothing-found
	 * sentence, or the reason there is no list at all.
	 *
	 * Distributions first, then everything else behind one line of text. That ordering is the whole point of
	 * [DistroSearchModel.split]: someone searching "postgres" wants the database image and does not care, but someone
	 * searching "void" wants an operating system and was previously asked to scan twenty application images for it. The rest
	 * stay reachable — one tap, same screen — because this classification is a guess about a repository's contents made from
	 * its name, and a guess that hides things would be a bug report waiting to happen.
	 *
	 * Any open detail sheet goes first: it is anchored to one of the views about to be removed, and Android throws rather
	 * than let a popup point at a detached view.
	 */
	private fun renderSearchResults(note: String = "") {
		val context = this
		DetailSheet.dismiss(openSheet)
		openSheet = null
		searchResults.removeAllViews()
		val split = DistroSearchModel.split(images)
		for (image in split.distributions) {
			searchResults.addView(resultTile(image))
		}
		if (split.others.isNotEmpty()) {
			val others = split.others.size
			if (split.distributions.isEmpty()) {
				searchResults.addView(resultsNote(NONE_A_DISTRIBUTION))
			}
			searchResults.addView(
				ScreenUi.linkButton(
					context,
					if (showOtherImages) "Hide the images that are not distributions"
					else "Show $others more ${if (others == 1) "image" else "images"} from Docker Hub",
				) {
					showOtherImages = !showOtherImages
					renderSearchResults(note)
				},
			)
			if (showOtherImages) {
				for (image in split.others) {
					searchResults.addView(resultTile(image))
				}
			}
		}
		if (note.isNotBlank()) {
			searchResults.addView(resultsNote(note))
		}
	}

	/** A sentence underneath the tiles: why the list is empty, or what came back instead. */
	private fun resultsNote(text: String): View =
		ScreenUi.body(this, text).apply {
			setPadding(ScreenUi.dp(this.context, 4), ScreenUi.dp(this.context, 8), 0, 0)
		}

	/**
	 * One image from Docker Hub as a tile.
	 *
	 * The name is monospace because it is a repository reference and will appear verbatim in the command below; the line
	 * under it says where it came from, since "postgres" from Hub and "postgres" from a private registry are different
	 * promises. Choosing one is the same [choose] the curated tiles use — there is no second path to a command preview.
	 */
	private fun resultTile(image: String): View {
		val context = this
		val chosen = image == selectedImage
		val tile = LinearLayout(context).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			isClickable = true
			isFocusable = true
			background = ScreenUi.tileBackground(context, chosen)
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
			setOnClickListener { choose(image) }
		}
		tile.addView(
			ScreenUi.statusIcon(context, R.drawable.ic_search, if (chosen) ScreenUi.LINK else ScreenUi.MUTED, "", sizeDp = 22),
		)
		tile.addView(
			LinearLayout(context).apply {
				orientation = LinearLayout.VERTICAL
				setPadding(ScreenUi.dp(context, 12), 0, ScreenUi.dp(context, 6), 0)
				addView(
					ScreenUi.body(context, image).apply {
						setTextColor(Color.WHITE)
						typeface = android.graphics.Typeface.MONOSPACE
						setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
						maxLines = 2
						ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
					},
				)
				addView(
					ScreenUi.body(
						context,
						if (chosen) "Chosen — copy the command below and run it in Termux" else "From Docker Hub",
					),
				)
			},
			LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
		)
		tile.contentDescription =
			listOfNotNull(image, "from Docker Hub", "chosen".takeIf { chosen }).joinToString(", ")
		return tile
	}

	/**
	 * Choose an offered image: fill the field behind the scenes and reveal the line it would run.
	 *
	 * The reveal goes through [DetailSheet.revealAndEmphasize] rather than a scroll beside the visibility change, because a
	 * panel that just left `GONE` still measures at the top of its parent until layout runs — scrolling next to the change
	 * aims at zero and looks like nothing happened. That was the first cut of this screen.
	 */
	private fun choose(image: String) {
		selectedImage = image
		imageInput.setText(image)
		nameInput.setText("")
		renderSuggestions()
		// The chosen edge has to move here too, or picking a search result leaves the accent on a curated tile that is no
		// longer what was picked. Cheap: at most twenty rows.
		renderSearchResults()
		refreshPanel(emphasize = true)
	}

	/**
	 * Show or hide the typed-image fields. Neither direction takes focus, so no keyboard lands on a list being read.
	 *
	 * Opening scrolls to the *fields*, not to the command panel: someone who tapped *Use another image* came here to type,
	 * and revealing them below the fold while highlighting the preview sends them scrolling to find what they asked for.
	 * The preview still updates as they type, and [refreshPanel] reveals it then — which is when it becomes the news.
	 */
	private fun toggleAdvanced() {
		val open = advancedContainer.visibility != View.VISIBLE
		advancedContainer.visibility = if (open) View.VISIBLE else View.GONE
		advancedToggle.text = if (open) "Choose from the list" else "Use another image"
		refreshPanel()
		if (open) {
			DetailSheet.revealAndEmphasize(scroll, column, advancedContainer)
		}
	}

	/**
	 * Keep the preview honest: whatever the fields say is the line that will be copied — or the reason there is not one.
	 *
	 * Hidden while nothing has been chosen (no selection, therefore no copy control); shown with the command when the pair is
	 * valid; shown with the validation sentence in red when someone has typed something proot-distro cannot install. The last
	 * case matters: a copy button that merely refuses looks broken, and the reason belongs next to it rather than in a status
	 * line below the fold.
	 */
	private fun refreshPanel(emphasize: Boolean = false) {
		val image = imageInput.text.toString().trim()
		if (image.isEmpty()) {
			installPanel.visibility = View.GONE
			return
		}
		val name = nameInput.text.toString()
		installPanel.visibility = View.VISIBLE
		val command = DistroInstallModel.commandFor(image, name)
		if (command == null) {
			commandView.text = DistroInstallModel.problem(image, name).orEmpty()
			commandView.setTextColor(ScreenUi.ERROR)
			copyButton.isEnabled = false
		} else {
			commandView.text = command
			commandView.setTextColor(Color.WHITE)
			copyButton.isEnabled = !working
		}
		if (emphasize) {
			DetailSheet.revealAndEmphasize(scroll, column, installPanel)
		}
	}

	private fun loadInstalled(statusAfter: String? = null) {
		if (!runner.ready()) {
			installed = emptyList()
			renderInstalled(unavailableMessage())
			return
		}
		beginWork("Checking what is installed…")
		runner.run("proot-distro list -q") { output ->
			endWork()
			if (!output.ok) {
				installed = emptyList()
				renderInstalled("Could not read the distro list: " + output.detail())
				return@run
			}
			installed = parseInstalled(output.stdout)
			renderInstalled(if (installed.isEmpty()) NO_DISTROS else "")
			setStatus(statusAfter.orEmpty(), if (statusAfter == null) ScreenUi.MUTED else ScreenUi.OK)
		}
	}

	/**
	 * Put the previewed command on the clipboard and open Termux.
	 *
	 * What is copied is the exact string in the panel above: [DistroInstallModel.commandFor] is the only place that line is
	 * built, so what a person read is what they paste. Validation lives there too — a bad image reference fails on this screen
	 * where it can be corrected rather than three minutes later in a Termux scrollback — and by the time this button is
	 * reachable that reason is already on screen, which is why the status line stays short.
	 */
	private fun copyInstall() {
		val image = imageInput.text.toString()
		val name = nameInput.text.toString()
		val command = DistroInstallModel.commandFor(image, name)
		if (command == null) {
			setStatus(DistroInstallModel.problem(image, name).orEmpty(), ScreenUi.ERROR)
			refreshPanel()
			return
		}
		handOver(command, "Copied. Run it in Termux — the download shows there, not here.")
	}

	private fun confirmRemove(distro: String) {
		AlertDialog.Builder(this)
			.setTitle("Remove $distro?")
			.setMessage(
				"This deletes the container and everything inside it — installed packages, its home directory, your " +
					"project if you kept it in there. Files under Termux's own home are not touched.\n\n" +
					"Cline copies the command and opens Termux; nothing is deleted until you run it there.",
			)
			.setPositiveButton("Copy the command") { _, _ ->
				handOver(
					"proot-distro remove " + TermuxRunCommandClient.shq(distro),
					"Copied. Run it in Termux to delete $distro, then come back — this list refreshes itself.",
				)
			}
			.setNegativeButton("Keep it", null)
			.show()
	}

	/**
	 * Copy [command], open Termux, and say what happens next.
	 *
	 * The status line names the round trip — run it there, come back here — because the screen cannot see the command
	 * finish, and a user who does not know that presses nothing further and concludes the install did nothing.
	 */
	private fun handOver(command: String, message: String) {
		if (!RequirementFixes.copyAndOpenTermux(this, command)) {
			return
		}
		returnNote = "If that finished in Termux, the list above is up to date — install another or go back to work."
		setStatus(message, ScreenUi.OK)
	}

	private fun renderInstalled(note: String) {
		val context = this
		installedList.removeAllViews()
		if (installed.isEmpty()) {
			installedList.addView(ScreenUi.body(context, note.ifBlank { NO_DISTROS }))
			return
		}
		for (distro in installed) {
			val row = LinearLayout(context).apply {
				orientation = LinearLayout.HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
			}
			row.addView(
				ScreenUi.body(context, distro).apply {
					setTextColor(Color.WHITE)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
				},
				LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
			)
			val removeButton = Button(context).apply {
				text = "Remove"
				isAllCaps = false
				background = null
				setTextColor(ScreenUi.ERROR)
				setOnClickListener { confirmRemove(distro) }
			}
			actionViews.add(removeButton)
			row.addView(removeButton)
			installedList.addView(row)
		}
		if (note.isNotBlank()) {
			installedList.addView(ScreenUi.body(context, note))
		}
	}

	private fun beginWork(message: String) {
		working = true
		setActionsEnabled(false)
		setStatus(message, ScreenUi.MUTED)
	}

	private fun endWork() {
		working = false
		setActionsEnabled(true)
	}

	private fun setActionsEnabled(enabled: Boolean) {
		actionViews.forEach { it.isEnabled = enabled }
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
	}

	/** Why nothing could be listed. Naming the missing piece beats claiming "none installed" when that is not the reason. */
	private fun unavailableMessage(): String =
		"Termux cannot run commands right now, so nothing can be listed. Install Termux and open it once, grant Cline " +
			"its RUN_COMMAND permission, and set allow-external-apps=true in ~/.termux/termux.properties."

	private fun parseInstalled(stdout: String): List<String> =
		stdout.lineSequence()
			.map { it.trim() }
			.filter { DistroInstallModel.CONTAINER_NAME.matches(it) }
			.distinct()
			.toList()

	companion object {
		private const val NO_DISTROS = "No distros installed yet."

		/** The install button's label: nothing here runs on its own, so the label says where the command goes. */
		private const val COPY_INSTALL_LABEL = "Copy the install command and open Termux"

		/** A tap that arrived while another command owns Termux's one-at-a-time runner. Nothing is lost; it just waits. */
		private const val ONE_AT_A_TIME = "One command at a time in Termux — try again once the current one finishes."

		/**
		 * Shown when every result landed under "not a distribution" — e.g. searching "suse", where Hub answers with twenty
		 * personal repositories literally named `someone/suse` while openSUSE's own images sit under the `opensuse` namespace.
		 * The sentence therefore teaches the thing that actually works: search for the publisher, not the product word.
		 */
		private const val NONE_A_DISTRIBUTION =
			"None of these is a Linux distribution. Docker Hub matches repository names, so one word often finds personal " +
				"repos named after it rather than the project's own images — try the publisher's name: opensuse, archlinux " +
				"or gentoo."

		/**
		 * What the search group's info glyph says.
		 *
		 * The architecture caveat is the reason the sheet exists: a Docker Hub result does not say whether the image runs on
		 * this phone, and someone who finds that out after 400 MB has paid for the surprise twice. Prose rather than markdown
		 * — these native screens render a TextView verbatim.
		 */
		private const val SEARCH_HELP =
			"proot-distro installs any OCI image, not only the distros listed above. This box asks Docker Hub for names, " +
				"the same lookup the command line does.\n\n" +
				"A result is a repository name with no description attached — that is all Hub's search returns — and anything " +
				"on the list can be installed by reference. Searching downloads nothing: picking a row only fills in the " +
				"command below, which you still run in Termux.\n\n" +
				"Hub cannot say which of those names are operating systems: its search has no such filter, and every " +
				"container image reports itself as Linux, nginx included. So results are sorted against the distributions " +
				"proot-distro's own help recommends, and what does not match waits under \"Show more images\" rather than " +
				"disappearing — a name is a weak signal about a repository, and the image you came for must stay reachable.\n\n" +
				"Two things a result cannot tell you: which CPU architectures an image was built for, and whether it holds a " +
				"usable root filesystem. Both become clear only when the download runs, so for a distro stick to a well-known " +
				"name. Installing needs proot-distro in Termux — pkg install -y proot-distro."

		// What can be installed, what counts as a valid image or container name, and how the line is quoted all live in
		// [DistroInstallModel] — they decide what reaches a shell, and that belongs where a unit test can reach it.
	}
}

