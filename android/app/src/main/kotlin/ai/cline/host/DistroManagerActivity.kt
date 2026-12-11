package ai.cline.host

import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Install and remove the Linux distros that appear in [WorkspaceSelectorActivity].
 *
 * Everything here happens inside this app, which is the whole difference from the screen this replaces. Installing used to
 * mean building a `proot-distro install` line, copying it, and handing the user to another app that would run it — and
 * because `RUN_COMMAND` reports nothing until a process exits, that handover was the only honest option: a Cline-driven
 * install was a silent screen for minutes. A rootfs is now a tarball this app downloads, digests and extracts itself, so
 * the same work has a progress line, a cancel, and a failure that names what went wrong instead of a clipboard.
 *
 * Removal still asks first, for a better reason than politeness: a distro's files are its data. Anything installed inside
 * it, any package, any project cloned into it, goes with the directory — and there is no other copy.
 *
 * The catalog is small on purpose ([DistroInstallModel]): two rootfs whose checksums this app can vouch for, offered only
 * for the architectures this phone can actually run. A search box over an image registry would be a nicer screen and a
 * worse promise — it cannot verify what it finds — so it waits for the OCI route the plan describes, which can.
 */
class DistroManagerActivity : AppCompatActivity() {

	private val store by lazy { DistroStore(this) }

	/** One worker: two installs at once would contend for the same container directories. */
	private val pool by lazy {
		Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "cline-distro-install").apply { isDaemon = true } }
	}
	private val mainHandler = Handler(Looper.getMainLooper())
	private val disposed = AtomicBoolean(false)

	private var installed: List<DistroInfo> = emptyList()
	private var working = false

	/** Set by Cancel; the download checks it between chunks, so a stop is prompt and a half-file never becomes a distro. */
	private var cancelRequested = false

	/** The open confirm sheet, if any. Held so [onPause] can close it — a popup whose window goes away throws. */
	private var openSheet: PopupWindow? = null

	/** Every control that acts on the store, disabled as a group while an install runs. */
	private val actionViews = mutableListOf<View>()

	private lateinit var installedList: LinearLayout
	private lateinit var offerList: LinearLayout
	private lateinit var statusView: TextView
	private lateinit var cancelButton: Button

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		setContentView(buildView())
		attachAmbientGlitter()
		refresh()
	}

	override fun onResume() {
		super.onResume()
		refresh()
	}

	override fun onPause() {
		super.onPause()
		DetailSheet.dismiss(openSheet)
	}

	override fun onDestroy() {
		disposed.set(true)
		pool.shutdownNow()
		super.onDestroy()
	}

	/** Re-read what is installed. Cheap, and it keeps this screen and the picker agreeing without either polling. */
	private fun refresh() {
		installed = store.installed()
		renderInstalled()
		renderOffers()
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
		column.addView(ScreenUi.heading(context, "Linux distros"))
		column.addView(
			ScreenUi.lede(
				context,
				"A distro is a small Linux system Cline downloads into its own storage and runs commands inside. Nothing " +
					"is installed on the phone outside this app.",
			),
		)

		column.addView(ScreenUi.sectionLabel(context, "Installed"))
		installedList = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(installedList)

		column.addView(ScreenUi.sectionLabel(context, "Install"))
		offerList = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
		column.addView(offerList)

		statusView = ScreenUi.body(context, "").apply {
			setPadding(0, ScreenUi.dp(context, 18), 0, 0)
			maxLines = 3
		}
		column.addView(statusView)
		// Cancel exists because the one long operation here is a download, and a progress line with no way out is an
		// instruction to force-close the app.
		cancelButton = Button(context).apply {
			text = "Cancel"
			isAllCaps = false
			background = ScreenUi.boxedSurface(context)
			setTextColor(ScreenUi.ERROR)
			visibility = View.GONE
			setPadding(ScreenUi.dp(context, 16), ScreenUi.dp(context, 8), ScreenUi.dp(context, 16), ScreenUi.dp(context, 8))
			setLayoutParams(
				LinearLayout.LayoutParams(
					LinearLayout.LayoutParams.WRAP_CONTENT,
					LinearLayout.LayoutParams.WRAP_CONTENT,
				).apply { topMargin = ScreenUi.dp(context, 8) },
			)
			setOnClickListener {
				cancelRequested = true
				setStatus("Cancelling…", ScreenUi.MUTED)
			}
		}
		column.addView(cancelButton)

		val scroll = ScrollView(context).apply {
			addView(column)
			isVerticalScrollBarEnabled = true
		}
		return LinearLayout(context).apply {
			orientation = LinearLayout.VERTICAL
			setBackgroundColor(ScreenUi.SURFACE)
			addView(scroll)
		}
	}

	private fun renderInstalled() {
		val context = this
		installedList.removeAllViews()
		if (installed.isEmpty()) {
			installedList.addView(ScreenUi.body(context, NO_DISTROS))
			return
		}
		for (info in installed) {
			val row = LinearLayout(context).apply {
				orientation = LinearLayout.HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
				background = ScreenUi.boxedSurface(context)
				setPadding(
					ScreenUi.dp(context, 14),
					ScreenUi.dp(context, 12),
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 12),
			)
				setLayoutParams(
					LinearLayout.LayoutParams(
						LinearLayout.LayoutParams.MATCH_PARENT,
						LinearLayout.LayoutParams.WRAP_CONTENT,
					).apply { topMargin = ScreenUi.dp(context, 8) },
				)
			}
			val textColumn = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
			textColumn.addView(
				ScreenUi.body(context, info.name).apply {
					setTextColor(Color.WHITE)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
				},
			)
			textColumn.addView(
				ScreenUi.body(context, installedDetail(info)).apply {
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
					maxLines = 2
					ellipsize = android.text.TextUtils.TruncateAt.END
				},
			)
			row.addView(textColumn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
			val removeButton = Button(context).apply {
				text = "Remove"
				isAllCaps = false
				background = null
				setTextColor(ScreenUi.ERROR)
				setOnClickListener { confirmRemove(info) }
			}
			actionViews.add(removeButton)
			row.addView(removeButton)
			installedList.addView(row)
		}
	}

	/** Where it came from, when it arrived, whether its checksum was verified, and how much disk it holds. */
	private fun installedDetail(info: DistroInfo): String = buildString {
		append(info.meta.source)
		append(" · ")
		append(humanDate(info.meta.installedAt))
		append(if (info.meta.sha256.isNullOrBlank()) " · no checksum recorded" else " · checksum verified")
		info.meta.arch?.let { append(" · ").append(it) }
		store.rootfs(info.name)?.let { rootfs -> append(" · ").append(humanSize(rootfsTotal(rootfs))) }
	}

	private fun renderOffers() {
		val context = this
		offerList.removeAllViews()
		val abi = ProotRuntime.deviceAbi()
		val offers = DistroInstallModel.offersFor(abi)
		if (offers.isEmpty()) {
			offerList.addView(
				ScreenUi.body(
					context,
					"This device cannot run a distro: the app carries a Linux runtime only for arm64-v8a and x86_64, and " +
						"this phone reports ${Build.SUPPORTED_ABIS.joinToString()}. A workspace over SSH still works.",
				),
			)
			return
		}
		for (offer in offers) {
			val already = installed.any { it.name == offer.name }
			val row = LinearLayout(context).apply {
				orientation = LinearLayout.HORIZONTAL
				gravity = Gravity.CENTER_VERTICAL
				background = ScreenUi.boxedSurface(context)
				setPadding(
					ScreenUi.dp(context, 14),
					ScreenUi.dp(context, 12),
					ScreenUi.dp(context, 8),
					ScreenUi.dp(context, 12),
			)
				setLayoutParams(
					LinearLayout.LayoutParams(
						LinearLayout.LayoutParams.MATCH_PARENT,
						LinearLayout.LayoutParams.WRAP_CONTENT,
					).apply { topMargin = ScreenUi.dp(context, 8) },
				)
			}
			val textColumn = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
			textColumn.addView(
				ScreenUi.body(context, offer.label).apply {
					setTextColor(Color.WHITE)
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
				},
			)
			textColumn.addView(
				ScreenUi.body(context, offer.detail).apply {
					setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
					maxLines = 2
					ellipsize = android.text.TextUtils.TruncateAt.END
				},
			)
			row.addView(textColumn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
			val installButton = Button(context).apply {
				text = if (already) "Installed" else "Install"
				isAllCaps = false
				background = null
				setTextColor(if (already) ScreenUi.MUTED else ScreenUi.LINK)
				isEnabled = !already
				setOnClickListener { install(offer) }
			}
			actionViews.add(installButton)
			row.addView(installButton)
			offerList.addView(row)
		}
		if (installed.any { DistroInstallModel.isOffered(it.name).not() }) {
			offerList.addView(
				ScreenUi.body(
					context,
					"Other containers on this list were installed by an older version of Cline. They still run; Remove " +
						"takes them away.",
				).apply { setPadding(0, ScreenUi.dp(context, 10), 0, 0) },
			)
		}
	}

	private fun confirmRemove(info: DistroInfo) {
		AlertDialog.Builder(this)
			.setTitle("Remove ${info.name}?")
			.setMessage(
				"Everything inside it goes too — the packages installed in it, the files written to it, any project cloned " +
					"into it. There is no other copy.",
			)
			.setNegativeButton("Keep", null)
			.setPositiveButton("Remove") { _, _ -> remove(info) }
			.show()
	}

	private fun remove(info: DistroInfo) {
		beginWork("Removing ${info.name}…")
		submit {
			val removed = store.delete(info.name)
			post {
				endWork()
				setStatus(
					if (removed) "Removed ${info.name}." else "${info.name} could not be removed.",
					if (removed) ScreenUi.OK else ScreenUi.ERROR,
				)
				refresh()
			}
		}
	}

	/**
	 * Download [offer] and hand it to [DistroStore.install], which verifies the checksum and extracts it.
	 *
	 * Both halves run off the main thread and the whole thing is cancellable, because this is the operation the old screen
	 * could only hand to another app: a rootfs is tens to hundreds of megabytes, and a screen that cannot be stopped while
	 * it downloads is a screen people force-close instead of waiting for.
	 */
	private fun install(offer: DistroInstallModel.DistroOffer) {
		val abi = ProotRuntime.deviceAbi()
		val artifact = DistroInstallModel.artifactFor(offer, abi)
		if (artifact == null) {
			setStatus(
				"This device cannot run ${offer.label}: there is no build for ${Build.SUPPORTED_ABIS.joinToString()}.",
				ScreenUi.ERROR,
			)
			return
		}
		DistroInstallModel.problem(offer.name)?.let { problem ->
			setStatus(problem, ScreenUi.ERROR)
			return
		}
		cancelRequested = false
		beginWork("Downloading ${offer.label}…")
		submit {
			val download = downloadTo(artifact.url, offer.name)
			if (download.problem != null) {
				post {
					endWork()
					setStatus(
						if (cancelRequested) "Download cancelled — nothing was installed." else
							"${offer.label} could not be downloaded: ${download.problem}",
						if (cancelRequested) ScreenUi.MUTED else ScreenUi.ERROR,
					)
				}
				return@submit
			}
			val outcome = store.install(
				name = offer.name,
				archive = download.file,
				source = artifact.url,
				expectedSha256 = artifact.sha256,
				arch = abi,
			)
			runCatching { download.file.delete() }
			post {
				endWork()
				when (outcome) {
					is DistroInstallOutcome.Installed -> setStatus("Installed ${offer.label}. It is ready to choose.", ScreenUi.OK)
					is DistroInstallOutcome.Failed -> setStatus(outcome.message, ScreenUi.ERROR)
				}
				refresh()
			}
		}
	}

	/** What a download produced: the file, or why there is not one. Never a partial file presented as a success. */
	private data class Download(val file: File, val bytes: Long, val problem: String?)

	private fun downloadTo(url: String, name: String): Download {
		// A `.part` name: [DistroStore.install] only ever sees a file that finished, so a cancelled or half-received
		// download cannot be mistaken for a rootfs by anything else reading this directory.
		val target = File(cacheDir, "distro-$name.tar.gz.part")
		runCatching { target.delete() }
		var connection: HttpURLConnection? = null
		return try {
			connection = (URL(url).openConnection() as HttpURLConnection).apply {
				connectTimeout = 20_000
				readTimeout = 60_000
				instanceFollowRedirects = true
				requestMethod = "GET"
			}
			val code = connection.responseCode
			if (code !in 200..299) {
				Download(target, 0, "the server answered HTTP $code")
			} else {
				val total = connection.contentLengthLong
				target.outputStream().use { out ->
					connection.inputStream.use { input ->
						val buffer = ByteArray(64 * 1024)
						var read = input.read(buffer)
						var done = 0L
						while (read >= 0 && !cancelRequested) {
							out.write(buffer, 0, read)
							done += read
							val seen = done
							post { reportProgress(name, seen, total) }
							read = input.read(buffer)
						}
					}
				}
				if (cancelRequested) {
					runCatching { target.delete() }
					Download(target, 0, "cancelled")
				} else {
					Download(target, target.length(), null)
				}
			}
		} catch (error: Exception) {
			runCatching { target.delete() }
			Download(target, 0, error.message ?: error.javaClass.simpleName)
		} finally {
			connection?.disconnect()
		}
	}

	private fun reportProgress(name: String, done: Long, total: Long) {
		if (working) {
			setStatus(
				if (total > 0) "Downloading $name… ${humanSize(done)} of ${humanSize(total)}" else
					"Downloading $name… ${humanSize(done)}",
				ScreenUi.MUTED,
			)
		}
	}

	private fun beginWork(message: String) {
		working = true
		setActionsEnabled(false)
		cancelButton.visibility = View.VISIBLE
		setStatus(message, ScreenUi.MUTED)
	}

	private fun endWork() {
		working = false
		cancelRequested = false
		setActionsEnabled(true)
		cancelButton.visibility = View.GONE
	}

	private fun setActionsEnabled(enabled: Boolean) {
		actionViews.forEach { ScreenUi.setEnabled(it, enabled) }
	}

	private fun setStatus(message: String, color: Int) {
		statusView.text = message
		statusView.setTextColor(color)
	}

	private fun submit(work: () -> Unit) {
		try {
			pool.execute { if (!disposed.get()) work() }
		} catch (error: Exception) {
			// shutdownNow raced a screen's teardown; the caller is gone either way.
		}
	}

	private fun post(answer: () -> Unit) {
		mainHandler.post { if (!disposed.get()) answer() }
	}

	/** Bytes a container occupies, so the list can say how much disk a removal frees. */
	private fun rootfsTotal(rootfs: File): Long = rootfs.walk().filter { it.isFile }.sumOf { it.length() }

	private fun humanDate(epochMs: Long): String =
		DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(epochMs))

	private fun humanSize(bytes: Long): String = when {
		bytes >= 1L shl 20 -> String.format("%.1f MB", bytes.toDouble() / (1L shl 20))
		bytes >= 1L shl 10 -> String.format("%.0f KB", bytes.toDouble() / (1L shl 10))
		else -> "$bytes B"
	}

	companion object {
		private const val NO_DISTROS = "Nothing installed yet. Pick one below."
	}
}
