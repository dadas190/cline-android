package ai.cline.host

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

import android.webkit.WebChromeClient

import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.RecyclerView
import androidx.viewpager2.widget.ViewPager2
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * The only Android UI Cline needs: a WebView showing the reused webview, wired to the Javet host.
 *
 * Two things here are not optional and are easy to get wrong:
 *
 *  - **The page must be served over https.** The webview build is ES modules with absolute
 *    `/assets/...` URLs; over `file://` the WebView refuses module imports on CORS grounds.
 *    `WebViewAssetLoader` maps `https://appassets.androidplatform.net/assets/webview/…` onto APK
 *    assets, which also keeps the origin stable for injected scripts.
 *  - **The document-start shim must exist before the bundle runs.** The webview reads
 *    `window.standalonePostMessage` once, at module scope (see
 *    `webview-ui/src/config/platform.config.ts`), so injecting it later means postMessage silently
 *    goes nowhere. It is installed with `addDocumentStartJavaScript`, which runs before any page
 *    script on matching origins.
 */
class MainActivity : AppCompatActivity() {
	companion object {
		private const val TAG = "ClineMainActivity"

		/**
		 * The page paints dark from the first frame (see webview-ui/src/standalone-theme.css), so a WebView left at
		 * its default white flashes through during a cold start. Read from [Glitter] rather than fixed: Sparkle mode
		 * restyles the page as well, and the surface behind it has to follow. The page decides its own colours — this
		 * only removes the white behind them.
		 */
		private val baseSurface: Int get() = Glitter.palette.surface
		/**
		 * The host `WebViewAssetLoader` serves from. Not arbitrary: the loader only intercepts
		 * requests for its own configured host (the default, `appassets.androidplatform.net`), so a
		 * made-up host such as `cline.local` falls through to the network stack and dies with
		 * ERR_NAME_NOT_RESOLVED — which is exactly how this was first discovered on an emulator.
		 */
		private const val APP_ASSETS_HOST = "appassets.androidplatform.net"
		private const val HOST_ORIGIN = "https://$APP_ASSETS_HOST"
		private const val ENTRY_URL = "$HOST_ORIGIN/assets/webview/index.html"

		/**
		 * Close Cline entirely. `finishAndRemoveTask` only takes a task down when the Activity calling it is that task's
		 * root, so [WorkspaceSelectorActivity] — which always sits on top of this one — asks here rather than trying to
		 * end the app from a screen that is not the root.
		 */
		const val EXTRA_CLOSE = "ai.cline.host.extra.CLOSE"

		/**
		 * The two frame types of the app-only request channel, see [routePageMessage].
		 *
		 * Kept here rather than spelled out at each use because the page's half
		 * (`webview-ui/src/services/android-native.ts`) has to agree with them exactly, and a typo on either
		 * side is a button that does nothing with no error anywhere.
		 */
		private const val NATIVE_REQUEST_TYPE = "cline_native_request"
		private const val NATIVE_RESPONSE_TYPE = "cline_native_response"

		/**
		 * Debug-only escape hatch for the launch gate: boot straight into the stored workspace instead of opening the
		 * picker. It exists for automation — `am start -n ai.cline.host/.MainActivity --es cline_host_probe …` cold-starts
		 * the app when it is not running, and a probe has no finger to tap the picker with. Named like the other probe
		 * extras (`cline_probe`, `cline_host_probe`) because it is typed into a shell, unlike [EXTRA_CLOSE], which only
		 * crosses between this app's own Activities. Gated on `FLAG_DEBUGGABLE`, so a release build cannot be talked out of
		 * asking where to work.
		 */
		private const val EXTRA_SKIP_WORKSPACE_PICKER = "cline_skip_workspace_picker"

		/**
		 * Whether this *process* has already booted a host for a chosen workspace.
		 *
		 * The launch gate asks for a workspace every time, and this is what keeps that from interrupting work in progress:
		 * when Android recreates the Activity for a configuration change it does not deliver in place, the session was only
		 * paused, so the same workspace boots again. It is process-scoped on purpose — after the process is killed there is
		 * no session to protect, and coming back should be a fresh launch that asks.
		 */
		private var sessionBootedHere = false

		/**
		 * Set immediately before the `recreate()` that follows a picker answer, and consumed by the `onCreate` that
		 * recreate triggers. Without it the gate would open the picker again, get the same answer, and recreate again.
		 */
		private var answeredByPicker = false

		/**
		 * Request code for the notification grant. Deliberately different from [RunCommandPermission.REQUEST_CODE], which
		 * that object owns: `onRequestPermissionsResult` hands every code to it and expects null for anything else.
		 */
		private const val NOTIFICATION_PERMISSION_REQUEST = 4713

		/**
		 * Renderer deaths handled without a page loading successfully in between before [rebuildWebView] gives
		 * up. A page that crashes its renderer on every load must not turn recovery into a reload loop; past the
		 * cap the app stops rebuilding and shows [RendererCrashOverlay] instead — the grey screen this cap used
		 * to leave on screen explained nothing, and the session in the host stays alive for the recovery screen's
		 * button to restore. [blankPageRebuilds] — pages that load but render nothing — is capped by the same
		 * number: the loop being broken is the same loop, whatever the page does wrong on the way.
		 */
		private const val MAX_RENDERER_REBUILDS = 4

		/**
		 * How long out of foreground before a resumed page gets probed (see [maybeProbeRenderer]). Short absence
		 * — a permission dialog, a glance at another app — does not probe: the renderer that survived a moment
		 * away is not worth a round trip, and a probe is only for the stretch long enough for a low-memory kill.
		 */
		private const val BACKGROUND_PROBE_MIN_AWAY_MS = 5_000L

		/**
		 * Per-round patience for the resume probe and the render health check. A live renderer answers the
		 * probe essentially instantly; one that has not answered in five seconds is either dead or so busy
		 * that the user would call the page broken — and a second round gets a say before the app concludes
		 * death.
		 */
		private const val RENDERER_PROBE_TIMEOUT_MS = 5_000L

		/**
		 * How long after a resume the render health check looks at the page (see [scheduleRenderHealthCheck]).
		 *
		 * The resume probe only runs after a long-enough absence, and it checks the renderer; this check runs
		 * after *every* resume and checks the pixels' source — whether the app has actually rendered into
		 * `#root`. Ten seconds is past what a cold page needs to hydrate even with a large conversation
		 * (the state snapshot is one RPC and a parse), so an empty root this long after a load is the page
		 * being broken, not slow.
		 */
		private const val RENDER_HEALTH_CHECK_DELAY_MS = 10_000L

		/** Patience between the two strikes of a render health check; a second look before rebuilding. */
		private const val RENDER_HEALTH_RECHECK_DELAY_MS = 5_000L

		/** Patience before asking the page whether a resume resync landed; its render may still be in flight. */
		private const val RESYNC_VERIFY_DELAY_MS = 2_500L

		/**
		 * The prefix every [ClineHostEngine] transfer-progress frame carries. [deliverFrame] peeks at it while the
		 * page is not ready to decide whether to queue or drop; the engine writes `type` first, so a prefix check
		 * is enough — and stays cheap on frames whose payload can be megabytes.
		 */
		private const val PROGRESS_FRAME_PREFIX = "{\"type\":\"cline_transfer_progress\""

		/**
		 * How large (in characters) an outbound frame may get before [deliverFrame] says so in the log. A
		 * full-transcript snapshot is legitimately this large exactly twice — when the page registers and when a
		 * long chat is opened from history — and the delta state protocol (`SnapshotEmitter` in
		 * `host-state.ts`) keeps every other frame small, so one this big is worth a line. Quoting such a
		 * frame into a single `evaluateJavascript` literal used to duplicate the string twice more in the
		 * app heap — the distance between a warning and an `OutOfMemoryError` (logcat of 12-16: 21-47 MB
		 * frames crashed the app four times in an hour; logcat of 12-25: a 26M-char frame OOM'd
		 * `deliverFrame` itself, twice in thirteen seconds; logcat of 12-26: the first chunked fix OOM'd
		 * again, holding its own list of every chunk script). [FrameDelivery] now streams the chunks one
		 * at a time, so the line is the visibility signal it always was: this frame crossed the bridge.
		 */
		private const val HUGE_FRAME_CHARS = 8_000_000

		/**
		 * The phrase `javet-entry.ts` logs when the stored workspace cannot be run (a proot workspace with no distro,
		 * an SSH one with no host). Matching text across the JS/JVM boundary is fragile, but it is the only channel
		 * the host has today, and a miss here costs nothing worse than not re-opening the picker.
		 */
		private const val WORKSPACE_UNUSABLE = "the selected workspace cannot be used"

		/**
		 * The pager's pages, in swipe order: the chat's WebView, the file manager, the changes list, the file viewer,
		 * the shell. The viewer is never swiped to on its own — it is entered from a file tap — but it still occupies
		 * a page of its own so the list behind it keeps its scroll position and Back can walk the way it came.
		 */
		private const val PAGE_CHAT = 0
		private const val PAGE_FILE_MANAGER = 1
		private const val PAGE_CHANGES = 2
		private const val PAGE_FILE_VIEWER = 3
		private const val PAGE_SHELL = 4

		/** How long the pager dots stay lit after a page change before fading back into the background. */
		private const val PAGE_DOTS_VISIBLE_MS = 1_400L

		/**
		 * Runs before the webview's own scripts. `ClineAndroid` is installed by [installBridge] — a
		 * script handler exposing exactly one method on WebViews that support it, and the reflective
		 * interface only on pre-Chrome-93 fallbacks.
		 *
		 * A `cline_frame_chunk` frame is a piece of a frame too big to cross the bridge as one string —
		 * chunked at the source (frame-chunks.ts), because a 26M-char snapshot would otherwise be a
		 * 52 MB Java String in the app's 256 MB heap (the 12-25/12-26 OOMs). Reassembly happens here —
		 * in the renderer, where the assembled document has to exist for parsing anyway — so the app
		 * process never holds it. The table is bounded: an interrupted sequence (queue eviction,
		 * document swap) is dropped when four are pending, and resume repair re-delivers the snapshot.
		 */
		private const val DOCUMENT_START_SCRIPT = """
			(() => {
				if (window.__clineShimInstalled) { return; }
				window.__clineShimInstalled = true;
				window.standalonePostMessage = (json) => {
					try { window.ClineAndroid.postMessage(json); }
					catch (error) { console.error("Cline bridge unavailable:", error); }
				};
				window.__clineReassembleChunk = (chunk) => {
					if (!chunk || !chunk.id || !(chunk.count > 0)) { return; }
					let table = window.__clineFrameChunks;
					if (!table) { table = window.__clineFrameChunks = {}; }
					let entry = table[chunk.id];
					if (!entry) {
						const ids = Object.keys(table);
						while (ids.length >= 4) { delete table[ids.shift()]; }
						entry = table[chunk.id] = { parts: new Array(chunk.count), got: 0 };
					}
					if (entry.parts[chunk.index] === undefined) {
						entry.parts[chunk.index] = chunk.data;
						entry.got++;
					}
					if (entry.got < chunk.count) { return; }
					delete table[chunk.id];
					let doc;
					try { doc = JSON.parse(entry.parts.join("")); }
					catch (error) { console.error("reassembled frame is not JSON:", error); return; }
					window.dispatchEvent(new MessageEvent("message", { data: doc }));
				};
				window.__clineDeliverFrame = (json) => {
					let data;
					try { data = JSON.parse(json); }
					catch (error) { console.error("host sent a frame that is not JSON:", error); return; }
					if (data && data.type === "cline_frame_chunk") {
						window.__clineReassembleChunk(data);
						return;
					}
					window.dispatchEvent(new MessageEvent("message", { data: data }));
				};
			})();
		"""
	}

	private var webView: WebView? = null
	private var engine: ClineHostEngine? = null

	/**
	 * Whether the picker has already been re-opened after this instance found it closed without an answer. Instance state,
	 * not process state: `recreate()` for a real choice starts clean, and within one instance two cancels in a row mean the
	 * screen genuinely cannot stay open. See the [workspacePicker] callback.
	 */
	private var pickerReasked = false

	/**
	 * The workspace picker: it runs before the engine on a first launch (nothing can execute without a target) and
	 * again whenever the host reports the stored one is unusable.
	 */
	private val workspacePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
		// The engine fixes its execution target at boot, so a new choice means rebuilding it; `recreate()` also gives
		// the webview a fresh seed with the new workspaceRoot instead of a half-updated one. `answeredByPicker` is what
		// tells the recreated Activity that this is the answer it asked for and not a launch to gate again.
		if (result.resultCode == RESULT_OK) {
			answeredByPicker = true
			recreate()
			return@registerForActivityResult
		}
		// Closed without an answer. The picker's own Back press ends the task through [EXTRA_CLOSE], so a plain cancel means
		// something else took it away — Android destroys the activities stacked above `singleTask` MainActivity whenever the
		// app is relaunched, which is what a launcher tap or an `am start` probe does while this screen is up. So ask again:
		// the alternative is a chat whose every RPC is dropped. Once only — a picker that cannot stay open must not turn into
		// a loop — and never over a running session, because backing out of the picker mid-turn still returns to that turn.
		if (engine == null && !isFinishing) {
			if (pickerReasked) {
				Log.w(TAG, "the workspace picker closed twice with no choice; finishing rather than asking again")
				finish()
			} else {
				pickerReasked = true
				Log.i(TAG, "workspace picker went away with no choice and nothing running; asking again")
				openWorkspacePicker()
			}
		}
	}

	/**
	 * The page's `+` button builds an `<input type="file">`, and a WebView only opens a sheet when the app answers
	 * `onShowFileChooser` — without that override the tap does nothing at all, which is what attaching a file looked
	 * like before this existed.
	 */
	private var pendingFileChooser: ValueCallback<Array<Uri>>? = null

	/**
	 * The system's file sheet. What comes back is the picker's own `content://` URI, which the system lets this app
	 * read for the length of the upload — no storage permission involved.
	 */
	private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
		val callback = pendingFileChooser ?: return@registerForActivityResult
		pendingFileChooser = null
		val chosen = if (result.resultCode == RESULT_OK) chosenUris(result.data) else emptyArray()
		Log.i(TAG, "file sheet returned ${chosen.size} file(s)")
		// The page must be answered either way: a callback left unset hangs its input, and the composer stops working.
		callback.onReceiveValue(chosen)
	}

	/** A multi-select sheet arrives in `clipData`; a single pick arrives in `data`. */
	private fun chosenUris(data: Intent?): Array<Uri> {
		val clip = data?.clipData
		if (clip != null && clip.itemCount > 0) {
			return Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
		}
		return data?.data?.let { arrayOf(it) } ?: emptyArray()
	}

	/** Used only when the page gave no usable intent to build; the sheet then offers anything. */
	private fun fallbackFileIntent(): Intent =
		Intent(Intent.ACTION_GET_CONTENT).apply {
			type = "*/*"
			putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
		}

	/** True once the page has its `__clineDeliverFrame`; frames before that would be dropped. */
	private var pageReady = false

	/**
	 * False while the activity is paused. A hidden page does not need incremental frames: compositing is off, so
	 * every frame that arrives is JS work and GC churn in a renderer that is one memory-pressure kill away from
	 * being taken — and the grey screen on return is what that kill looks like. Frames queue in [earlyFrames]
	 * instead and replay on resume; the page's convergent replica (full snapshots included, oldest-first eviction
	 * tolerated by design) makes the replay safe at any queue length.
	 */
	private var pageVisible = true

	/**
	 * Renderer deaths handled back-to-back, reset by a page that finishes loading — see
	 * [MAX_RENDERER_REBUILDS] for what the cap protects against, and [RendererCrashOverlay] for what the user gets
	 * when the cap is reached.
	 */
	private var rendererRebuilds = 0

	/**
	 * Rebuilds triggered by pages that loaded but rendered nothing — the grey screen a live renderer can still
	 * show when its React tree died or its hydration stalled (see [handleBlankPage]). Reset the first time a
	 * page is observed actually rendering, so only consecutive blank rebuilds count toward the cap.
	 */
	private var blankPageRebuilds = 0

	/** Back handling; enabled with [pageReady], because a half-loaded page cannot answer it. */
	private var backCallback: OnBackPressedCallback? = null

	/** Outbound frames produced while the page is still loading, in order, bounded so a dead page cannot balloon. */
	private val earlyFrames = EarlyFrameQueue()

	/** Where the resume caught-up check reads the store's row count: off the main thread, one at a time. */
	private val repairExecutor = Executors.newSingleThreadExecutor { runnable ->
		Thread(runnable, "cline-resume-verify").apply { isDaemon = true }
	}

	/** The container the WebView lives in; the recovery overlay covers the page inside it, not the window. */
	private var rootLayout: FrameLayout? = null

	/**
	 * The swipeable pages: [PAGE_CHAT] (the WebView), [PAGE_FILE_MANAGER], [PAGE_CHANGES], [PAGE_FILE_VIEWER],
	 * [PAGE_SHELL]. Built in [buildPagerHost]; null only between [onCreate] starting and that call finishing, and
	 * nothing reads it before.
	 */
	private var viewPager: ViewPager2? = null

	/**
	 * The pager's gesture gate, so the native bridge can hand it the page's word on a gesture: a card
	 * under the finger claims it, and the gate stops considering a lift for the rest of that gesture.
	 */
	private var gestureGate: PagerGestureGate? = null

	/** The three dots under the pager; index matches the page. Faded in on a page change, faded out again after a beat. */
	private var pageDots: List<View> = emptyList()

	/** Cancels a pending dot fade-out so a fast second swipe does not leave the dots dark while the finger is up. */
	private var dotsFade: Runnable? = null

	/**
	 * The workspace pages' shared machinery: one [WorkspaceCommands] (one queue against Termux's serial command runner) and
	 * one [WorkspaceFileOps] over it, built once in [buildPagerHost] and bound to a target whenever the gate settles
	 * on a workspace — the same profile the engine boots with, mapped the same way the picker maps it.
	 */
	private var workspaceCommands: WorkspaceCommands? = null
	private var fileOps: WorkspaceFileOps? = null
	private var fileManagerView: FileManagerView? = null
	private var changesView: ChangesView? = null
	private var fileViewerView: FileViewerView? = null
	private var shellView: ShellView? = null

	/** Which list the viewer was opened from — its arrow and a confirmed Back walk back to this page. */
	private var viewerOriginPage = PAGE_FILE_MANAGER

	/** The recovery screen shown once [MAX_RENDERER_REBUILDS] is exhausted; null while nothing is up. */
	private var crashOverlay: RendererCrashOverlay? = null

	/** `elapsedRealtime` of the last [onPause], for the resume renderer probe; 0 while the app was never away. */
	private var backgroundedAtRealtime = 0L

	/** Consecutive resumes where the page stayed behind the store even after a second resync. */
	private var behindRebuilds = 0

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		// A container around the WebView so [RendererCrashOverlay] can cover the page without becoming the content
		// view itself: a rebuild swaps the child, the container (and any overlay in it) stays put.
		val container = FrameLayout(this)
		val view = WebView(this)
		container.addView(view)
		rootLayout = container
		view.setBackgroundColor(baseSurface)
		webView = view

		// The chat page is the pager's first page. [buildPagerHost] also builds the file pages and returns the host
		// that becomes the content view, so the gate below can bind them as soon as it settles on a workspace.
		setContentView(buildPagerHost(container))

		installBackNavigation()
		wireUpWebView(view)

		when (val gate = launchGate(savedInstanceState)) {
			is LaunchGate.AskWorkspace -> {
				// Nothing can execute without a target, and booting anyway would leave every tool call answered "no
				// execution target" with nothing in the chat to fix it — so the host stays unbuilt until there is an answer,
				// and `recreate()` builds it once there is one. This is every launch now, not just the first: the stored
				// workspace is a choice about where commands run, and people need to see it change when the thing it depends
				// on changes (Termux uninstalled, an SSH connection forgotten).
				//
				// The picker asks for the Termux grant as it opens, so this screen deliberately does not ask alongside it: only
				// one permission request per app can be pending, and the loser comes back denied with no dialog — which is how a
				// first-run "Grant permission" button ends up looking like it does nothing.
				//
				// The workspace pages bind to nothing until there is an answer: they say so in words rather than showing a
				// stale folder, and the gate below re-binds them after `recreate()`.
				configureWorkspacePages(null)
				Log.i(TAG, "asking where to work before starting the host (${gate.reason ?: "every launch asks"})")
				openWorkspacePicker(gate.reason)
			}

			is LaunchGate.BootWorkspace -> {
				Log.i(TAG, "booting workspace ${gate.profile.id} — ${gate.reason}")
				configureWorkspacePages(gate.profile)
				bootHost(gate.profile)
				// Last, so it can never race the Run Command request inside [bootHost] for Android's one pending dialog.
				// While the picker is up instead, this waits: that screen may be holding the request itself.
				requestNotificationPermissionIfNeeded()
			}
		}

		view.loadUrl(ENTRY_URL)
		if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
			// chrome://inspect over `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`.
			WebView.setWebContentsDebuggingEnabled(true)
		}
		maybeRunDebugEval(view)
		maybeRunHostProbe()
	}

	/**
	 * Wire a freshly created [WebView] to the app: assets, bridge, clients, document-start shim.
	 *
	 * One function for the first page and every rebuilt one (see [rebuildWebView]), because the wiring is
	 * the part that is easy to get subtly wrong on a second copy — a document-start shim that misses the
	 * first script, a frame channel that never opens — and a rebuilt page that behaves differently from a
	 * first one is a bug nobody can reproduce on demand.
	 *
	 * Loads nothing: the caller decides when the page opens. [installBackNavigation] deliberately stays in
	 * [onCreate] — the Back callback is Activity-scoped and survives a rebuild (it reads [webView] when
	 * pressed), and registering it per WebView would stack one callback per rebuild.
	 */
	private fun wireUpWebView(view: WebView) {
		val assetLoader = WebViewAssetLoader.Builder()
			.addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
			.build()

		view.settings.apply {
			javaScriptEnabled = true
			domStorageEnabled = true
			// The page has no reason to touch the filesystem; assets come through the loader.
			allowFileAccess = false
			// The page never navigates to a `content://` URL, but a picked file is exactly one: the sheet hands the
			// WebView a `content://` URI and the upload streams it through here. Left off, an attachment arrives empty,
			// so this stays on for the picker's sake alone.
			allowContentAccess = true
			cacheMode = WebSettings.LOAD_DEFAULT
		}

		installBridge(view)

		view.webChromeClient = object : WebChromeClient() {
			/**
			 * Page console output into logcat. Without this a page that fails to render is silent: the
			 * first blank-screen run gave nothing but a white WebView, and the actual JS error was only
			 * recoverable from here.
			 */
			override fun onConsoleMessage(message: ConsoleMessage): Boolean {
				val text = "${message.message()} (${message.sourceId()}:${message.lineNumber()})"
				when (message.messageLevel()) {
					ConsoleMessage.MessageLevel.ERROR -> Log.e("ClineWeb", text)
					ConsoleMessage.MessageLevel.WARNING -> Log.w("ClineWeb", text)
					// The reused webview logs every postMessage at info; keep that off the default
					// logcat filter.
					else -> Log.d("ClineWeb", text)
				}
				return true
			}

			/**
			 * Hand the page's file input to the system sheet. `createIntent()` already carries what the `<input>` asked
			 * for — `multiple` and the `accept` list (see `acceptAttribute` in the webview's `deviceFiles.ts`) — so this
			 * does not interpret either; its whole job is to not drop the answer.
			 */
			override fun onShowFileChooser(
				view: WebView?,
				callback: ValueCallback<Array<Uri>>,
				params: FileChooserParams?,
			): Boolean {
				// A sheet opened while one is pending means the first was abandoned. Say "no files" to it, or that
				// input never settles and no later pick can start.
				pendingFileChooser?.onReceiveValue(null)
				pendingFileChooser = callback
				return try {
					fileChooser.launch(params?.createIntent() ?: fallbackFileIntent())
					true
				} catch (error: Exception) {
					// Nothing on the device offers a file (a stripped or headless image). The tap must not crash, and the
					// page has to hear that nothing came of it.
					Log.w(TAG, "no activity can show a file sheet: ${error.message}")
					pendingFileChooser = null
					callback.onReceiveValue(null)
					false
				}
			}
		}

		view.webViewClient = object : WebViewClientCompat() {
			override fun shouldInterceptRequest(
				view: WebView,
				request: WebResourceRequest,
			): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

			/**
			 * A link the page asks for belongs to the system browser, not to this WebView.
			 *
			 * The chat renders markdown links as plain anchors and the settings screens carry `<a target="_blank">`
			 * ones, and with no override here the WebView loads the URL *itself*: the whole app replaced by the
			 * site, bridge and session included — or, for a `_blank` target and `window.open`, nothing at all.
			 * Chromium consults this callback before any window or tab is created, so answering `true` for every
			 * off-origin URL is what keeps the page in place and hands the link to the browser instead.
			 *
			 * http(s) only, matching the guard in `ClineHostEngine.openExternalUrl`: these URLs come from model
			 * output and page content, and an arbitrary scheme (`file://`, `content://`, an embedded component
			 * intent) handed to `startActivity` is a way to reach things the app should not reach. Anything else
			 * is logged rather than swallowed, because "nothing happened" is otherwise the whole symptom a user
			 * gets.
			 */
			override fun shouldOverrideUrlLoading(
				view: WebView,
				request: WebResourceRequest,
			): Boolean {
				val url = request.url
				if (url.host == APP_ASSETS_HOST) {
					// The app's own page — the only document this WebView should ever show. Fragments and
					// reloads stay where the asset loader serves them from.
					return false
				}
				if (url.scheme == "http" || url.scheme == "https") {
					openLinkInBrowser(url.toString())
				} else {
					Log.w(TAG, "refusing to open a non-http link from the page: $url")
				}
				return true
			}

			override fun onPageFinished(view: WebView, url: String) {
				pageReady = true
				// A page that loaded is a page that stayed up: the renderer-death counter starts over.
				rendererRebuilds = 0
				// Whatever was covering the page — the recovery screen, at most — comes off with it.
				dismissCrashOverlay()
				// The page can answer Back now (see [installBackNavigation]).
				backCallback?.isEnabled = true
				flushEarlyFrames()
				// Whatever the queue shed before this page existed is superseded: the page subscribes as it
				// mounts, and a new subscriber is seeded with a whole snapshot (`state-service.ts`), deltas
				// and all the rows it is missing included. Acknowledged so the next resume does not re-sync
				// over boot-time drops that this registration already repaired.
				earlyFrames.acknowledgeDrops()
				// A fresh document has none of our styles in it, so the theme gets pushed in whether or not the last page had
				// it. `force` is what makes a reload during Sparkle mode come back pink instead of grey.
				syncSparkle(force = true)
			}

			/**
			 * The renderer process behind this WebView is gone, and this is the app's only chance to survive it.
			 * The inherited `false` is not a neutral default: per the javadoc the application "will crash if
			 * render process crashed, or be killed if render process was killed by the system" — which is what
			 * Chromium's `AwBrowserTerminator` does (it answers an unhandled death with `kill(getpid(),
			 * SIGKILL)`; verified on emulator-5554: killing the sandboxed renderer takes this process down ~50 ms
			 * later, on signal 9, with nothing in the crash buffer). The session — the Javet runtime, the
			 * transcript, the provider config — dies with the process, and the user gets a cold launch, workspace
			 * picker included, for what was supposed to be a resume.
			 *
			 * Handled here instead: the process stays up and [rebuildWebView] replaces the dead page around the
			 * running host. The javadoc also asks to clean up only the WebView passed in — there is exactly one
			 * in this app, and the identity check keeps that honest if that ever changes.
			 */
			override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
				Log.w(
					TAG,
					"the page's renderer process is gone (didCrash=${detail.didCrash()}); " +
						"rebuilding around the running host",
				)
				if (view !== webView) {
					// Not this app's current WebView; the callback is per-instance and a shared renderer can
					// notify several. Nothing here owns that one.
					return true
				}
				handleRendererDeath()
				return true
			}
		}

		// Declared before loadUrl so the shim is in place for the first script the page runs. Sparkle mode's class comes
		// along here too: a document that starts unmarked paints one frame of grey chrome before the stylesheet lands at
		// `onPageFinished`, which makes the theme flicker on every reload. The CSS itself cannot come this early — there is
		// no head to put it in yet — so this is only the marker the colour overrides hang off. The glitter does not depend on
		// the document at all: it is a native layer over the WebView, see [syncSparkle].
		WebViewCompat.addDocumentStartJavaScript(
			view,
			DOCUMENT_START_SCRIPT + Glitter.pageMarkScript(Glitter.isEnabled()),
			setOf(HOST_ORIGIN),
		)
	}

	/**
	 * Hand a link to whatever the device uses for links — for http(s), the system browser.
	 *
	 * Called from `shouldOverrideUrlLoading`, which runs on the UI thread, so the intent starts directly; a phone
	 * with nothing that can open the URL gets a toast rather than a tap that appears dead. Same posture as
	 * [ClineHostEngine.openExternalUrl] on the host's side of the bridge: the URL is logged when it cannot be
	 * opened, because a silent no-op is what makes a link look broken.
	 */
	private fun openLinkInBrowser(url: String) {
		Log.i(TAG, "opening a page link in the system browser: $url")
		try {
			startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
		} catch (error: Exception) {
			Log.w(TAG, "nothing on this device can open $url: ${error.message}")
			Toast.makeText(this, "Could not open the link: $url", Toast.LENGTH_LONG).show()
		}
	}

	/**
	 * Replace a WebView whose renderer process has died with a new one around the still-running host.
	 *
	 * The point of handling [WebViewClient.onRenderProcessGone] is that the process survives — and what
	 * survives in it is [ClineHostEngine]: the Javet runtime, the session, any in-flight turn. The renderer
	 * is the least durable part of the app (it is the part a low-memory kill takes first), so it is the part
	 * that gets rebuilt; everything above it stays up.
	 *
	 * The new page boots against the running host exactly like a cold start does — frames produced before
	 * `pageReady` queue in [earlyFrames], and the page's boot RPCs are buffered in `boot.js` until the entry
	 * point exists — so the chat comes back with its state instead of starting over. If the renderer died
	 * while the app was backgrounded, the new page is already loading by the time the user returns, which is
	 * what turns a kill-then-return from a cold launch back into a resume.
	 */
	private fun rebuildWebView() {
		if (isFinishing || isDestroyed) {
			return
		}
		val old = webView ?: return
		val container = rootLayout ?: return
		Log.i(TAG, "rebuilding the WebView; the host runtime stays up")
		// Frames queued for the dead document are stale: the new page re-subscribes on boot and the host
		// answers with fresh ones.
		earlyFrames.clear()
		pageReady = false
		sparkleInPage = null
		// The callback's javadoc is explicit that the dead WebView cannot be reused and must leave the view
		// hierarchy, and `WebView.destroy` documents detaching first. Its teardown is best-effort: a WebView
		// whose renderer is already gone has thrown here on some builds, and throwing must not cost the
		// replacement.
		(old.parent as? ViewGroup)?.removeView(old)
		runCatching { old.destroy() }
			.onFailure { Log.w(TAG, "destroying the dead WebView threw; continuing with the rebuild", it) }
		val view = WebView(this)
		// Swap the page inside the container rather than replacing the content view: the recovery overlay lives
		// in the container too (see [showCrashOverlay]), and a rebuild that orphaned it would strand it off-screen.
		container.removeAllViews()
		container.addView(view)
		view.setBackgroundColor(baseSurface)
		webView = view
		wireUpWebView(view)
		view.loadUrl(ENTRY_URL)
	}

	/**
	 * One renderer death, however it was learned about — the [WebViewClient.onRenderProcessGone] callback, or the
	 * resume probe finding a page that never answers (see [maybeProbeRenderer]).
	 *
	 * The first [MAX_RENDERER_REBUILDS] deaths rebuild around the still-running host. Past the cap, rebuilding is
	 * the problem and not the cure — each rebuild pulls the whole conversation state into a page that keeps dying,
	 * which is the loop the cap exists to break — so the app stops rebuilding and shows [RendererCrashOverlay]
	 * instead of leaving a screen that looks like a page that failed to load and says nothing about what happened.
	 */
	private fun handleRendererDeath() {
		rendererRebuilds++
		// Stop pushing frames into the dead document: `deliverFrame` queues while `pageReady` is false, which is
		// the safe path for a view whose renderer no longer exists.
		pageReady = false
		sparkleInPage = null
		if (rendererRebuilds > MAX_RENDERER_REBUILDS) {
			// Loud, and deliberately still handled: killing the process here would take the session
			// with it over what is by now a page problem, not a process problem.
			Log.e(
				TAG,
				"the renderer has died $rendererRebuilds times with no page loading in between; " +
					"showing the recovery screen instead of rebuilding again",
			)
			showCrashOverlay()
			return
		}
		// Rebuild one loop-turn later rather than inside the death callback: the WebView is mid-teardown
		// there, and destroying it from that stack is unsafe on some WebView builds.
		Handler(Looper.getMainLooper()).post { rebuildWebView() }
	}

	/** Put the recovery screen over the page. Idempotent: a later death past the cap just leaves it up. */
	private fun showCrashOverlay() {
		val overlay = crashOverlay ?: RendererCrashOverlay(this).also { created ->
			created.onReload = {
				Log.i(TAG, "recovery screen: reloading the page on the user's tap")
				// The tap is a deliberate retry, so both rebuild counters start over: the page gets a fresh
				// MAX_RENDERER_REBUILDS for dead renderers and for blank ones before the app gives up again.
				rendererRebuilds = 0
				blankPageRebuilds = 0
				dismissCrashOverlay()
				Handler(Looper.getMainLooper()).post { rebuildWebView() }
			}
			crashOverlay = created
		}
		// A page that cannot render cannot answer Back either — the handler evaluates script in it — so Back
		// leaves the app while the recovery screen is up, instead of pressing a key that appears dead.
		backCallback?.isEnabled = false
		if (overlay.parent == null) {
			rootLayout?.addView(
				overlay,
				FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT),
			)
		}
	}

	private fun dismissCrashOverlay() {
		crashOverlay?.let { overlay -> rootLayout?.removeView(overlay) }
		crashOverlay = null
	}

	/**
	 * Come back from the workspace picker in whatever theme the logo left it in.
	 *
	 * Sparkle mode is switched from the picker, which sits on top of this screen — so the window behind is still showing the
	 * theme that was current when it loaded, and nothing else would ever revisit it. Three things are re-read here rather than
	 * trusted from [onCreate]: the WebView's own background colour, the glitter layer over it, and the injected stylesheet.
	 */
	override fun onResume() {
		super.onResume()
		// Resume the renderer's compositing before anything that reads the page — a paused WebView that gets
		// probed or themed answers from a stale surface, which is its own kind of grey screen.
		webView?.onResume()
		pageVisible = true
		// The frames the hidden page was not reading go back out on resume — after the resync, see below —
		// so the transcript is current the moment the screen is. A renderer that died while hidden can throw
		// in either; the resume probe below and the rebuild around it are what sort that page out, queue and all.
		if (pageReady) {
			// Resync BEFORE the flush — and before the flush is even queued on the main thread, which
			// is the part a straight-line ordering kept missing: `resyncStateToPage` dispatches to the
			// host thread and the whole snapshot emits synchronously inside that script, so handing the
			// replay to its callback keeps the replay's runnables behind the resync frame's runnable.
			// Queued first, every hidden-period frame is newer than the page's applied version and
			// passes the reducer's gates: 300 queued frames means 300 sequential full-tree re-renders
			// of a possibly huge transcript — the multi-second main-thread backlog that left the screen
			// on a stale tail after a long minimize (device logcat 2026-12-24 13:36:51: flush .461,
			// resync frame .504) while every repair check vouched for a page that was state-current
			// but renders-behind. Queued after, every replayed frame is older than what the resync
			// applied, so `applyStateSnapshot`'s version gate and `applyMessage`'s seq gate return the
			// identical state object and React skips the render: the replay costs marshalling, not
			// re-renders. The flush still runs, because the queue also holds unary and native responses
			// the resync cannot carry.
			Log.i(TAG, "resyncing the page on resume (${earlyFrames.droppedCount} hidden-period frames were evicted)")
			// The replay once the resync frame is queued: flush, acknowledge the drops, schedule the
			// caught-up verify. A renderer that died while hidden can throw in either half; the resume
			// probe below and the rebuild around it are what sort that page out, and the flush is the
			// fallback repair when the resync could not run at all.
			val replayHiddenPeriodFrames: () -> Unit = {
				runCatching { flushEarlyFrames() }
					.onFailure { Log.w(TAG, "flushing hidden-period frames threw; the resume probe will sort the page out", it) }
				earlyFrames.acknowledgeDrops()
				// Ask the page whether it actually absorbed the resync, a couple of seconds later: a page
				// one step behind the store answers every "is it alive" check there are, and was the stale
				// transcript every recovery path on resume missed. See [verifyPageCaughtUp].
				Handler(Looper.getMainLooper()).postDelayed({ verifyPageCaughtUp(0) }, RESYNC_VERIFY_DELAY_MS)
			}
			val engineRef = engine
			if (engineRef == null) {
				replayHiddenPeriodFrames()
			} else {
				runCatching { engineRef.resyncStateToPage(replayHiddenPeriodFrames) }
					.onFailure {
						Log.w(TAG, "resyncStateToPage threw on resume; flushing the queue as the repair instead", it)
						replayHiddenPeriodFrames()
					}
			}
		}
		webView?.setBackgroundColor(baseSurface)
		syncSparkle()
		// The chat is on screen, so a heads-up about this very turn is noise the transcript has already
		// answered — including one posted by a finished turn whose keep-alive service has since stopped:
		// that service's foreground watcher went down with it, so nothing else would clear the notice.
		ClineForegroundService.dismissAttention(this)
		maybeProbeRenderer()
		// The probe only runs after a long-enough absence and only asks whether the renderer is alive; this
		// asks the other half of the question — whether the page rendered — after every resume, however short
		// the absence was. A maximized app with a big conversation coming back blank is the failure this catches.
		scheduleRenderHealthCheck()
	}

	override fun onPause() {
		// A WebView left compositing in the background is low-memory-kill bait — the renderer is exactly the
		// process a memory-pressure kill takes — and some WebView builds come back from a backgrounded stretch
		// with a stale surface: the grey screen this pairing exists to prevent. Both directions are the documented
		// contract; the timestamp is what tells [maybeProbeRenderer] the app was away long enough for the renderer
		// to have been killed underneath it. Frames stop going to the hidden page from here — see [pageVisible].
		pageVisible = false
		webView?.onPause()
		// The branch sheet, if it was open, is anchored to a window that is about to stop — close it here so
		// it cannot outlive it (the discipline every DetailSheet caller keeps).
		changesView?.dismissBranchSheet()
		backgroundedAtRealtime = SystemClock.elapsedRealtime()
		super.onPause()
	}

	/**
	 * Probe a page the app comes back to after being away.
	 *
	 * [WebViewClient.onRenderProcessGone] is the normal way to learn the renderer died — but a kill that lands while
	 * the app is frozen or torn down in the background can leave the page dead with the callback delayed past
	 * delivery, or never delivered at all, and nothing else ever asks the page whether it is alive. Coming back to a
	 * grey screen with no explanation is what that looks like from the outside, so a resume after
	 * [BACKGROUND_PROBE_MIN_AWAY_MS] asks the page a question and rebuilds when it does not answer.
	 *
	 * The question is [RendererProbe.SCRIPT], not `document.readyState` alone: a page whose renderer is alive
	 * but whose app has stopped rendering — React unmounted under memory pressure, hydration stalled — answers
	 * `readyState` just as sweetly as a healthy one, and trusting that answer is how a maximized big
	 * conversation used to stay grey forever. An answer is only healthy when the document finished loading
	 * *and* `#root` holds the app; anything else gets rounds, and a page that answers nothing at all is still
	 * treated as a dead renderer.
	 *
	 * Two rounds before acting: a renderer that is merely busy — restoring a huge transcript, say — answers
	 * late rather than never, and rebuilding a page that was about to paint is its own kind of grey screen.
	 */
	private fun maybeProbeRenderer() {
		val view = webView ?: return
		// Mid-rebuild, or already known dead and waiting on a rebuild: nothing here to probe.
		if (!pageReady) {
			return
		}
		val away = if (backgroundedAtRealtime > 0) SystemClock.elapsedRealtime() - backgroundedAtRealtime else 0L
		backgroundedAtRealtime = 0L
		if (away < BACKGROUND_PROBE_MIN_AWAY_MS) {
			return
		}
		Log.i(TAG, "back after ~${away / 1000}s away; probing the renderer before trusting the page")
		probeRenderer(view, round = 1)
	}

	private fun probeRenderer(view: WebView, round: Int) {
		if (webView !== view || isFinishing || isDestroyed || !pageReady) {
			return
		}
		val answered = arrayOfNulls<String>(1)
		try {
			view.evaluateJavascript(RendererProbe.SCRIPT) { result -> answered[0] = result }
		} catch (error: Exception) {
			// A destroyed or detached view throws here; a dead renderer usually just never calls back.
			Log.w(TAG, "renderer probe round $round threw; the page is not answering", error)
			onProbeFailed(view, round, RendererProbe.Outcome.SILENT)
			return
		}
		Handler(Looper.getMainLooper()).postDelayed({
			if (webView !== view || isFinishing || isDestroyed) {
				return@postDelayed
			}
			val outcome = RendererProbe.outcome(answered[0])
			when (outcome) {
				RendererProbe.Outcome.RENDERED -> {
					// The one answer that means the screen is what the user thinks it is. A page seen
					// rendering is a page out of the blank-rebuild ledger: whatever filled it last time,
					// this recovery worked.
					blankPageRebuilds = 0
					Log.i(TAG, "renderer probe round $round: the page is alive and rendering after backgrounding")
				}

				RendererProbe.Outcome.LOADING -> {
					Log.w(TAG, "renderer probe round $round: the page answered but has not finished loading (${answered[0]})")
					onProbeFailed(view, round, outcome)
				}

				RendererProbe.Outcome.EMPTY -> {
					Log.w(
						TAG,
						"renderer probe round $round: the page answered but is rendering nothing — " +
							"the grey screen (raw=${answered[0]})",
					)
					onProbeFailed(view, round, outcome)
				}

				RendererProbe.Outcome.SILENT -> {
					Log.w(TAG, "renderer probe round $round: no answer within ${RENDERER_PROBE_TIMEOUT_MS}ms")
					onProbeFailed(view, round, outcome)
				}
			}
		}, RENDERER_PROBE_TIMEOUT_MS)
	}

	private fun onProbeFailed(view: WebView, round: Int, outcome: RendererProbe.Outcome) {
		if (webView !== view || isFinishing || isDestroyed || !pageReady) {
			return
		}
		if (round < 2) {
			probeRenderer(view, round + 1)
			return
		}
		if (outcome == RendererProbe.Outcome.SILENT) {
			Log.w(TAG, "the page did not answer two probes; rebuilding it around the running host")
			handleRendererDeath()
		} else {
			// Alive but blank across both rounds: the renderer is not the part that is broken, the page
			// inside it is — which is the same rebuild (the host and the session survive either way),
			// accounted for in its own ledger so the cap sees consecutive blank pages for what they are.
			Log.w(TAG, "the page answered two probes without rendering anything; rebuilding it around the running host")
			handleBlankPage()
		}
	}

	/**
	 * One page that loaded but rendered nothing.
	 *
	 * The grey screen with a living renderer: the page answers script, so [onRenderProcessGone] never fires
	 * and the old `readyState`-only probe would have called it healthy. What is on screen is the WebView's
	 * own background — not the conversation, not the input, nothing — and the only way back is a fresh page
	 * against the still-running host, exactly like every other rebuild here.
	 *
	 * Bounded by the same cap as renderer deaths, counted separately: a conversation state that breaks the
	 * page on every render must not turn recovery into a reload loop, and past the cap [RendererCrashOverlay]
	 * is the honest answer — the session stays alive for its button.
	 */
	private fun handleBlankPage() {
		blankPageRebuilds++
		// Stop pushing frames into a page that is not reading them, exactly as for a dead renderer.
		pageReady = false
		sparkleInPage = null
		if (blankPageRebuilds > MAX_RENDERER_REBUILDS) {
			Log.e(
				TAG,
				"the page has rendered nothing across $blankPageRebuilds rebuilds; " +
					"showing the recovery screen instead of rebuilding again",
			)
			showCrashOverlay()
			return
		}
		// A loop-turn later, for the same reason [handleRendererDeath] posts: rebuilding from a stack that
		// just heard back from the WebView is unsafe on some builds.
		Handler(Looper.getMainLooper()).post { rebuildWebView() }
	}

	/**
	 * Look at the page's render output a little after every resume, whether or not the resume probe ran.
	 *
	 * The probe covers the long absence and the dead renderer; it deliberately skips short ones, and it
	 * cannot see a page that answers but shows nothing (see [RendererProbe]). This is the check that covers
	 * both gaps while the user is looking at the screen: ten seconds after coming back — past what a cold
	 * page needs to hydrate even with a big conversation — ask again, and if `#root` is still empty, ask
	 * once more five seconds later before rebuilding. A page that is about to paint is given its paint; a
	 * page that stays grey is rebuilt around the running host like any other failure here.
	 *
	 * Runs against the WebView it was scheduled with: a rebuild in between swaps the view, and the identity
	 * guard drops the stale check instead of judging (or rebuilding) the replacement.
	 */
	private fun scheduleRenderHealthCheck() {
		val view = webView ?: return
		Handler(Looper.getMainLooper()).postDelayed({
			renderHealthCheck(view, strike = 1)
		}, RENDER_HEALTH_CHECK_DELAY_MS)
	}

	private fun renderHealthCheck(view: WebView, strike: Int) {
		if (webView !== view || isFinishing || isDestroyed) {
			return
		}
		if (!pageReady) {
			// Mid-load or mid-rebuild: there is nothing to judge yet, and whatever finishes loading gets
			// the next resume to be checked on. Judging a page that has not arrived is a rebuild of nothing.
			Log.d(TAG, "render health check: the page is not ready yet; leaving it be")
			return
		}
		val answered = arrayOfNulls<String>(1)
		try {
			view.evaluateJavascript(RendererProbe.SCRIPT) { result -> answered[0] = result }
		} catch (error: Exception) {
			Log.w(TAG, "render health check threw; the page is not answering", error)
			onHealthCheckFailed(view, strike, RendererProbe.Outcome.SILENT)
			return
		}
		Handler(Looper.getMainLooper()).postDelayed({
			if (webView !== view || isFinishing || isDestroyed) {
				return@postDelayed
			}
			val outcome = RendererProbe.outcome(answered[0])
			if (outcome == RendererProbe.Outcome.RENDERED) {
				blankPageRebuilds = 0
				Log.d(TAG, "render health check: the page is up and rendering")
				return@postDelayed
			}
			Log.w(TAG, "render health check strike $strike: the page is not rendering (raw=${answered[0]}, $outcome)")
			onHealthCheckFailed(view, strike, outcome)
		}, RENDERER_PROBE_TIMEOUT_MS)
	}

	private fun onHealthCheckFailed(view: WebView, strike: Int, outcome: RendererProbe.Outcome) {
		if (webView !== view || isFinishing || isDestroyed || !pageReady) {
			return
		}
		if (strike < 2) {
			Handler(Looper.getMainLooper()).postDelayed({
				renderHealthCheck(view, strike + 1)
			}, RENDER_HEALTH_RECHECK_DELAY_MS)
			return
		}
		if (outcome == RendererProbe.Outcome.SILENT) {
			// Went silent between the two looks: the renderer died while being watched. Same handling as
			// the resume probe finding a dead renderer — its ledger, its cap.
			Log.w(TAG, "the page went silent during the render health check; rebuilding it around the running host")
			handleRendererDeath()
		} else {
			Log.w(TAG, "the page rendered nothing across two health checks; rebuilding it around the running host")
			handleBlankPage()
		}
	}

	/** The theme currently in the page, or null while nothing has been sent. Keeps [syncSparkle] from re-sending on every resume. */
	private var sparkleInPage: Boolean? = null

	/**
	 * Push [Glitter]'s current theme into the page, if it is not already there.
	 *
	 * Runs on a document that may still be loading — `evaluateJavascript` against a half-built page would drop the style on
	 * the floor — so it waits for [pageReady]; `onPageFinished` calls back in with `force`, which is also what catches a
	 * theme change that happened while the page was reloading.
	 */
	private fun syncSparkle(force: Boolean = false) {
		val on = Glitter.isEnabled()
		// The glitter itself is native pixels laid over the WebView rather than CSS inside it, so that the chat and the picker
		// are the same effect and not two approximations of one. [syncAmbientGlitter] also owns the status bar tint: neither the
		// layer nor the page CSS can recolour the system bars, and [Glitter.palette] answers DARK when the mode is off, which
		// puts the bar back on the surface the app was designed on.
		//
		// Deliberately ahead of the `pageReady` guard below — this layer is a child of the window and has no opinion about
		// whether a document finished loading, so a slow or failing page must not cost the theme.
		syncAmbientGlitter()
		val view = webView ?: return
		if (!pageReady) {
			return
		}
		if (!force && sparkleInPage == on) {
			return
		}
		sparkleInPage = on
		view.evaluateJavascript(Glitter.pageApplyScript(on), null)
	}

	/**
	 * Make System Back step out one level of the screen stack instead of leaving the app.
	 *
	 * The reused webview is one page whose views are React state, so there is no history entry for
	 * `WebView.goBack()` to pop: with no handler installed, Back from Settings fell straight through to finishing
	 * the activity, which reads as the app closing. So the page answers instead — see
	 * `webview-ui/src/hooks/useSystemBackNavigation.ts` — and this acts on what it says it did:
	 *
	 *  - `"handled"`: a full-screen view (Settings, History, MCP, …) closed, or a conversation returned to the base
	 *    screen that lists recent tasks. Nothing for the Activity to do.
	 *  - `"workspace"`: the base screen was already up, so the next level out is the workspace this app runs in. Show the
	 *    picker — which is also the only way into it once a workspace has been chosen.
	 *  - anything else (`"exit"`, or no handler because the bundle has not run yet): do what Back means by default.
	 *
	 * The picker ends the chain: Back there closes the task, so leaving the app takes a deliberate press on each level
	 * rather than one stray tap from inside a running task.
	 *
	 * Registered disabled and enabled from `onPageFinished`: before the bundle has run there is no
	 * `__clineHandleSystemBack`, and a Back during a slow cold start should leave the app rather than appear to do
	 * nothing.
	 */
	private fun installBackNavigation() {
		val callback = object : OnBackPressedCallback(false) {
			override fun handleOnBackPressed() {
				// A workspace page is not the chat page. Back walks the pager the way it came — the viewer asks about
				// unsaved text first (the viewer owns that dialog), the manager, the changes list and the shell slide
				// back to the chat — and the chat's own back script is never consulted while one of them is up.
				val pager = viewPager
				if (pager != null) {
					when (pager.currentItem) {
						PAGE_FILE_MANAGER -> {
							pager.setCurrentItem(PAGE_CHAT, false)
							return
						}
						PAGE_CHANGES -> {
							pager.setCurrentItem(PAGE_CHAT, false)
							return
						}
						PAGE_FILE_VIEWER -> {
							fileViewerView?.requestBack()
							return
						}
						PAGE_SHELL -> {
							pager.setCurrentItem(PAGE_CHAT, false)
							return
						}
					}
				}
				// Read the field, not a captured view: a dead renderer replaces the WebView (see
				// [rebuildWebView]), and a script must never run against a view that has been destroyed.
				// With no view at all — mid-rebuild, or after [onDestroy] — Back does what it means.
				val view = webView
				if (view == null) {
					isEnabled = false
					onBackPressedDispatcher.onBackPressed()
					isEnabled = true
					return
				}
				view.evaluateJavascript("window.__clineHandleSystemBack ? window.__clineHandleSystemBack() : 'exit'") { result ->
					// `evaluateJavascript` hands back JSON, so the page's answer arrives quoted.
					when (result?.trim('"')) {
						"handled" -> return@evaluateJavascript
						"workspace" -> {
							openWorkspacePicker()
							return@evaluateJavascript
						}
					}
					// Pass the same press on with this callback out of the way: that lands on no handler at all, so
					// the system does what Back means by default. Reaching for `finish()` directly here would skip
					// anything else in line — a dialog, an open keyboard.
					isEnabled = false
					onBackPressedDispatcher.onBackPressed()
					isEnabled = true
				}
			}
		}
		backCallback = callback
		onBackPressedDispatcher.addCallback(this, callback)
	}

	/**
	 * The content view: the chat WebView as page one, the file manager, the file viewer and the shell after it, and the
	 * page dots floating at the bottom edge.
	 *
	 * ViewPager2 rather than a hand-rolled gesture layer, for one reason above all: the first page is a WebView, and
	 * a RecyclerView-based pager is the one that settles the tug-of-war over a horizontal drag against a view that
	 * scrolls vertically — flinging a chat sideways is a gesture people reach for once they see the dots, and a
	 * pager that loses that fight to the WebView's own scrolling is worse than no pager.
	 *
	 * `offscreenPageLimit = 1` keeps the chat *attached* while the file pages are up. Detached would be worse than
	 * slow: frames from a turn in flight are delivered by `evaluateJavascript` on the WebView, and a page detached
	 * from its window can drop them — the chat would appear frozen the moment the user swiped to browse.
	 *
	 * The pager rides inside a [PagerGestureGate] rather than straight in the host: the gate is what makes the pager
	 * safe to live beside pages that scroll and pan on their own — every gesture belongs to the page under the finger
	 * until a fast sideways flick takes it back, so a scrolling thumb's drift no longer rips the gesture into a tab
	 * change, and a slow drag across a wide diff scrolls the diff instead of leaving the page.
	 */
	private fun buildPagerHost(chatPage: View): FrameLayout {
		val commands = WorkspaceCommands(this)
		val ops = WorkspaceFileOps(commands)
		workspaceCommands = commands
		fileOps = ops

		val manager = FileManagerView(this)
		val changes = ChangesView(this)
		val viewer = FileViewerView(this)
		val shell = ShellView(this)
		fileManagerView = manager
		changesView = changes
		fileViewerView = viewer
		shellView = shell

		// A tap on a file slides to the viewer with that file already loading; the viewer's arrow walks back to the
		// list it came from, which keeps its scroll position behind the page. The changes list arrives with the line
		// ranges to tint, so it records itself as the origin the same way the manager does.
		manager.onOpenFile = { path, entry ->
			viewerOriginPage = PAGE_FILE_MANAGER
			viewer.open(path, entry)
			viewPager?.setCurrentItem(PAGE_FILE_VIEWER, true)
		}
		changes.onOpenFile = { path, entry, changedLines ->
			viewerOriginPage = PAGE_CHANGES
			viewer.open(path, entry, changedLines)
			viewPager?.setCurrentItem(PAGE_FILE_VIEWER, true)
		}
		viewer.onBackToList = { viewPager?.setCurrentItem(viewerOriginPage, true) }

		val pager = ViewPager2(this)
		pager.offscreenPageLimit = 1
		pager.adapter = FilePagerAdapter(listOf(chatPage, manager, changes, viewer, shell))
		pager.registerOnPageChangeCallback(object : ViewPager2.OnPageChangeCallback() {
			override fun onPageSelected(position: Int) {
				updatePageDots(position)
				// The changes page asks the repository again on arrival: the list on screen may predate the
				// edit, the commit, or the pull that happened since the last visit, and the page has no other
				// way to hear about them. What it does about that is ChangesView's call — a commit being read
				// is left alone, and a load already in flight is not restarted.
				if (position == PAGE_CHANGES) {
					changesView?.onPageVisible()
				}
				// The shell's keyboard belongs to the shell; carrying it onto another page would cover whatever
				// the user swiped to. Every other page raises its own input on demand.
				if (position != PAGE_SHELL) {
					hideSoftKeyboard()
				}
				// The workspace pages answer Back even before the chat page has run its bundle — they do not need the
				// page to answer. Back on the chat page restores the old rule: only a ready page answers.
				backCallback?.isEnabled = pageReady || position != PAGE_CHAT
			}
		})
		viewPager = pager

		val host = FrameLayout(this)
		// The pager rides inside the gesture gate, and the gate is the host's first child: the dots are added
		// after it, so they stay on top and take their own taps without passing through the gate.
		val gate = PagerGestureGate(this)
		gestureGate = gate
		gate.addView(
			pager,
			FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
		)
		host.addView(
			gate,
			FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
		)
		val dots = buildPageDots()
		host.addView(
			dots,
			FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
				.apply { bottomMargin = ScreenUi.dp(this@MainActivity, 12) },
		)
		return host
	}

	/**
	 * Put the soft keyboard away, wherever it currently is.
	 *
	 * Called on every page change away from the shell: the keyboard the shell raised belongs to the shell's input,
	 * and carrying it onto the chat or the file list would cover the very thing the user swiped to see. Hiding an
	 * already-hidden keyboard is a no-op, so this does not need to know whose keyboard is up.
	 */
	private fun hideSoftKeyboard() {
		val manager = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager ?: return
		val focus = currentFocus ?: return
		manager.hideSoftInputFromWindow(focus.windowToken, 0)
	}

	/**
	 * The five dots under the pager. Built once, tinted on page changes, faded back out after a beat so they mark
	 * the pages without becoming a permanent row of chrome — the chat's own bottom bar lives under this overlay.
	 *
	 * Not clickable on purpose: the dots advertise the pages, the swipe moves between them, and a tappable dot over
	 * the keyboard area would eat taps meant for the chat.
	 */
	private fun buildPageDots(): LinearLayout {
		val dots = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER
			isClickable = false
		}
		for (index in 0..4) {
			val dot = View(this).apply {
				background = android.graphics.drawable.GradientDrawable().apply {
					shape = android.graphics.drawable.GradientDrawable.OVAL
					setColor(if (index == PAGE_CHAT) ScreenUi.LINK else ScreenUi.MUTED)
				}
				layoutParams = LinearLayout.LayoutParams(ScreenUi.dp(context, 7), ScreenUi.dp(context, 7)).apply {
					marginStart = ScreenUi.dp(context, 4)
					marginEnd = ScreenUi.dp(context, 4)
				}
			}
			dots.addView(dot)
		}
		pageDots = (0 until dots.childCount).map { dots.getChildAt(it) }
		return dots
	}

	/** Tint the dots for [selected], light the row, and schedule the fade that sinks it back into the page. */
	private fun updatePageDots(selected: Int) {
		val dots = pageDots
		if (dots.isEmpty()) {
			return
		}
		for ((index, dot) in dots.withIndex()) {
			(dot.background as? android.graphics.drawable.GradientDrawable)?.setColor(
				if (index == selected) ScreenUi.LINK else ScreenUi.MUTED,
			)
		}
		val host = dots[0].parent as? View ?: return
		// Cancel a pending fade first: a fast second swipe must not leave the dots dark while the finger is still up.
		dotsFade?.let { host.removeCallbacks(it) }
		host.animate().cancel()
		host.alpha = 1f
		val fade = Runnable { host.animate().alpha(0f).setDuration(400L).start() }
		dotsFade = fade
		host.postDelayed(fade, PAGE_DOTS_VISIBLE_MS)
	}

	/**
	 * Point the workspace pages at the workspace the gate settled on — the same profile the engine boots with, mapped to
	 * a target the way the picker maps one (Termux, a proot distro, an SSH connection).
	 *
	 * Unlike the picker's `choiceOf`, a profile that can no longer be mapped — an SSH connection forgotten while the
	 * app was away — maps to *nothing* rather than falling back to Termux: showing Termux's folders under a remote
	 * workspace's name would be a lie, and the pages say the workspace is unreachable instead, which is also what
	 * sends the user back to the picker to repair it.
	 */
	private fun configureWorkspacePages(profile: WorkspaceProfile?) {
		val manager = fileManagerView ?: return
		val changes = changesView ?: return
		val viewer = fileViewerView ?: return
		val shell = shellView ?: return
		val ops = fileOps ?: return
		val commands = workspaceCommands ?: return
		val sshStore = SshConnectionStore(this)
		val target: WorkspaceTarget? = when (profile?.kind) {
			WorkspaceKind.TERMUX -> WorkspaceTarget.Termux
			WorkspaceKind.PROOT -> profile?.prootDistro
				?.takeIf { TargetCommands.isDistroName(it) }
				?.let { WorkspaceTarget.Distro(it) }
			WorkspaceKind.SSH -> profile?.sshConnectionId?.let { sshStore.get(it) }?.let { WorkspaceTarget.Connection(it) }
			null -> null
		}
		manager.bind(ops, target, profile)
		changes.bind(commands, target, profile)
		viewer.bind(ops, target)
		shell.bind(commands, target, profile)
	}

	/**
	 * Five pages, each built exactly once: the chat container, the file manager, the changes list, the file viewer,
	 * the shell.
	 *
	 * [getItemViewType] is the page index, and the holder adopts its page into its own item view when created — the
	 * pages outlive the pager, so nothing may re-parent them on a later bind (a WebView torn out of its container is
	 * a page that never comes back).
	 */
	private inner class FilePagerAdapter(private val pages: List<View>) :
		RecyclerView.Adapter<RecyclerView.ViewHolder>() {
		override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
			// The item view is named before the holder so the page can be adopted into it below: `itemView` on the
			// holder is typed as a plain View, and only this reference knows it is a FrameLayout.
			//
			// match_parent from the start, because that is not a style choice but a rule: ViewPager2 inspects its
			// direct children as they attach and throws `IllegalStateException` on anything that does not fill the
			// pager — a wrap_content item view is a crash, not a layout.
			val item = FrameLayout(parent.context).apply {
				layoutParams = FrameLayout.LayoutParams(
					ViewGroup.LayoutParams.MATCH_PARENT,
					ViewGroup.LayoutParams.MATCH_PARENT,
				)
			}
			return object : RecyclerView.ViewHolder(item) {
				init {
					val page = pages[viewType]
					if (page.parent == null) {
						item.addView(
							page,
							FrameLayout.LayoutParams(
								ViewGroup.LayoutParams.MATCH_PARENT,
								ViewGroup.LayoutParams.MATCH_PARENT,
							),
						)
					}
				}
			}
		}

		override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) = Unit

		override fun getItemCount(): Int = pages.size

		override fun getItemViewType(position: Int): Int = position
	}

	/**
	 * Ask which workspace to run in; [workspacePicker] rebuilds the engine when an answer arrives.
	 *
	 * [reason] is shown on that screen when there is something to explain — a Termux that went away, an SSH connection
	 * that was forgotten — so the picker does not read as a random detour on the way into a chat the user expected.
	 */
	private fun openWorkspacePicker(reason: String? = null) {
		val request = Intent(this, WorkspaceSelectorActivity::class.java)
		if (!reason.isNullOrBlank()) {
			request.putExtra(WorkspaceSelectorActivity.EXTRA_REASON, reason)
		}
		workspacePicker.launch(request)
	}

	/**
	 * What to do now that Android has created this Activity: see [WorkspaceLaunch] for the rule and why a launch asks.
	 *
	 * The stored profile is read here rather than passed in because both branches may need it, and the readiness facts are
	 * three PackageManager / SharedPreferences reads — cheap enough to run on every create and honest enough to be worth
	 * logging, which is how "it went straight into a dead workspace" gets answered from logcat.
	 */
	private fun launchGate(savedInstanceState: Bundle?): LaunchGate {
		val stored = WorkspaceStore(this).active()
		val blocker = WorkspaceReadiness.problemFor(this, stored)
		if (stored != null && blocker == null && skipsWorkspacePicker()) {
			return LaunchGate.BootWorkspace(stored, "a debug intent asked for the picker to be skipped")
		}
		val answered = answeredByPicker
		answeredByPicker = false
		return WorkspaceLaunch.decide(
			profile = stored,
			readinessProblem = blocker,
			restored = savedInstanceState != null,
			answeredByPicker = answered,
			sessionBootedHere = sessionBootedHere,
		)
	}

	/** See [EXTRA_SKIP_WORKSPACE_PICKER]: debug builds only, so a shipped app always asks. */
	private fun skipsWorkspacePicker(): Boolean {
		if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE == 0) {
			return false
		}
		if (intent.getBooleanExtra(EXTRA_SKIP_WORKSPACE_PICKER, false)) {
			return true
		}
		// `--ez cline_skip_workspace_picker true` is the documented form; `--es … 1` is what a shell one-liner reaches for,
		// and a flag that silently does nothing because of an adb type is worse than one with two spellings.
		return when (intent.getStringExtra(EXTRA_SKIP_WORKSPACE_PICKER)?.trim()?.lowercase()) {
			"1", "true", "yes" -> true
			else -> false
		}
	}

	/** Build the host for [workspace] and wire its frames to the page. */
	private fun bootHost(workspace: WorkspaceProfile) {
		val host = engine ?: ClineHostEngine(applicationContext).also { engine = it }
		requestRunCommandPermissionIfNeeded()
		// A stored workspace can still be unrunnable in ways the launch checks cannot see — a distro removed in Termux,
		// a host that no longer resolves. The host says so at boot; rather than leave the app where every command fails,
		// take the user back to the picker with what the host actually said.
		host.onHostWarn = { message ->
			if (message.contains(WORKSPACE_UNUSABLE)) {
				Log.w(TAG, "the chosen workspace failed to start; asking for another one")
				openWorkspacePicker("${workspace.name} could not be started: ${message.take(240)}")
			}
		}
		host.start(seedJson(workspace), targetJson(workspace)) { json -> deliverFrame(json) }
		sessionBootedHere = true
	}

	/** `HostStateSeed` in android/host: what the reused webview paints its first screen from. */
	private fun seedJson(workspace: WorkspaceProfile): String = JSONObject().apply {
		// The About page's version is the extension's — the number VS Code shows too, baked from
		// apps/vscode/package.json at build time — because the webview is the reused extension UI
		// and its "Cline v…" line describes that codebase. versionName stays as the fallback for a
		// build without the staged metadata.
		put("version", buildInfo.optString("extensionVersion").ifBlank { versionName() })
		// The Android release tag at HEAD (writeBuildInfo in build.gradle.kts); empty hides the
		// line on the About page.
		put("androidBuildTag", buildInfo.optString("androidReleaseTag"))
		put("platform", "android")
		put("hostName", android.os.Build.MODEL)
		// The root the chat shows is the one *the target* sees, which for a distro or a remote host is not a path on
		// this phone — showing a local path here would send people looking in the wrong place.
		put("workspaceRoot", workspace.workspaceRoot)
		put("mode", "act")
	}.toString()

	/**
	 * The `target` argument of the host's `startHost`; see `exec/target-transport.ts` for what each kind means.
	 *
	 * An SSH workspace is re-read from [SshConnectionStore] rather than trusting the copy [WorkspaceProfile] carries.
	 * That copy is a snapshot taken when the workspace was picked: edit the connection's address or port afterwards and
	 * every tool call keeps going to the old endpoint while the screens that read the store — the picker's test, the
	 * folder browser — reach the new one, which reads as "the connection test works but the agent can do nothing".
	 *
	 * The identity file travels with it. `ssh` offers only its default identities (`~/.ssh/id_*`) unless told otherwise,
	 * and this app's key is deliberately named per connection (`cline-<id>`) so that forgetting one cannot silently
	 * orphan another; without `-i` the transport authenticates with nothing.
	 */
	private fun targetJson(workspace: WorkspaceProfile): String {
		val json = workspace.toJson()
		if (workspace.kind != WorkspaceKind.SSH) {
			return json.toString()
		}
		val saved = workspace.sshConnectionId?.let { SshConnectionStore(this).get(it) } ?: return json.toString()
		json.put(
			"ssh",
			JSONObject().apply {
				put("host", saved.host)
				if (saved.port in 1..65535) put("port", saved.port)
				if (saved.user.isNotBlank()) put("user", saved.user)
				// The app delivers this workspace itself, over its own SSH client: no Termux, no `openssh` package, and no
				// key file path to hand across — the key lives in this app's private storage and never leaves it.
				// `connectionId` is what lets [ClineHostEngine] find that key; both fields are required for the native
				// path, and without them the transport builds an `ssh` command line for Termux instead.
				put("delivery", "native")
				put("connectionId", saved.id)
			},
		)
		if (saved.host != workspace.sshHost || saved.port != workspace.sshPort || saved.user != workspace.sshUser) {
			Log.i(
				TAG,
				"workspace ${workspace.id} follows the saved connection ${saved.destination()} " +
					"(profile copy said ${workspace.sshUser}@${workspace.sshHost}:${workspace.sshPort})",
			)
		}
		return json.toString()
	}

	/**
	 * Build metadata for the About page, baked by `writeBuildInfo` in app/build.gradle.kts: the
	 * extension version (`apps/vscode/package.json` — what VS Code's About page shows) and the
	 * Android release tag at HEAD. Missing or unreadable yields empty strings, which is what makes
	 * [seedJson] fall back to versionName and the About page hide the tag line.
	 */
	private val buildInfo: JSONObject by lazy {
		try {
			JSONObject(assets.open("build-info.json").bufferedReader().use { it.readText() })
		} catch (error: Exception) {
			Log.w(TAG, "build-info.json is missing; the About page falls back to versionName", error)
			JSONObject()
		}
	}

	/** The APK's own versionName — the About page's fallback when build-info.json is missing. */
	private fun versionName(): String = try {
		packageManager.getPackageInfo(packageName, 0).versionName ?: ""
	} catch (error: PackageManager.NameNotFoundException) {
		""
	}

	private fun deliverFrame(json: String) {
		if (!pageReady || !pageVisible) {
			// Transfer progress is the one frame kind whose whole value is being current: a page that is not
			// ready cannot show it, and the transfer's own completion rides on the frames that follow. Dropping
			// beats queueing — a backlog of stale percentages is worse than none. (`ClineHostEngine` writes
			// `type` first, so the prefix check is enough and stays O(prefix) on frames of any size.)
			val why = if (pageReady) "hidden" else "not ready"
			if (json.startsWith(PROGRESS_FRAME_PREFIX)) {
				Log.d(TAG, "frame dropped (transfer progress), page $why")
				return
			}
			earlyFrames.add(json)
			Log.d(TAG, "frame queued (${json.length} chars), page $why")
			return
		}
		Log.d(TAG, "frame -> webview (${json.length} chars): ${json.take(120)}")
		if (json.length > HUGE_FRAME_CHARS) {
			// Not dropped — a state frame this large is a real transcript the page needs (registration,
			// history open) — but it is the frame shape that killed long chats on device, and the line is
			// what makes the next logcat of one say what crossed the bridge instead of just that a heap died.
			Log.w(
				TAG,
				"oversized frame (${json.length} chars): a full-transcript snapshot this size — delivered in " +
					"chunks (FrameDelivery); it should be one-shot (page registration, history open), never " +
					"per-patch; see SnapshotEmitter in host-state.ts",
			)
		}
		// Streamed chunk by chunk instead of quoted into one script: on the 26M-char frame the single
		// script was two ~108 MB allocations on top of the frame (logcat 12-25), and a list of the whole
		// frame's chunk scripts was ~100 MB of its own (logcat 12-26 — heap 255/256 MB live, 36 KB
		// freeable, a 1 MB slice refusing to allocate). [FrameDelivery.forEachScript] holds one chunk at
		// a time, so the restart that re-delivers the same registration snapshot meets a few MB, not a wall.
		val view = webView ?: return
		FrameDelivery.forEachScript(json) { script -> view.evaluateJavascript(script, null) }
	}

	private fun flushEarlyFrames() {
		val view = webView ?: return
		if (earlyFrames.droppedCount > 0) {
			// Worth a line: a queue that shed frames was holding them for a page that was not reading them,
			// which is the same memory pressure that kills renderers.
			Log.w(TAG, "flushed ${earlyFrames.size} early frames after dropping ${earlyFrames.droppedCount}")
		}
		while (!earlyFrames.isEmpty) {
			// The same streamed delivery as [deliverFrame]: a queued frame can itself be megabytes (the
			// queue's bound is 8 MiB of characters), and holding a huge one's whole script list at once
			// is what OOM'd the heap.
			FrameDelivery.forEachScript(earlyFrames.removeFirst()) { script ->
				view.evaluateJavascript(script, null)
			}
		}
	}

	/**
	 * Ask the page whether it actually absorbed the resume resync, and repair when it did not.
	 *
	 * Every check on resume asks whether the page is *alive* — the renderer probe, the render health
	 * check — and a page one step behind the store answers all of them sweetly: the stale transcript
	 * after a long minimize was a page that missed the repair, not a page that died. The page reports
	 * two numbers through [ExtensionStateContext]'s hook: what its replica holds (`__clineReplicaRows`)
	 * and the store-side row count the last snapshot carried (`__clineLastSnapshotRows`). A replica
	 * below that count means a snapshot did not land. The repair is a hard resync — the host settles
	 * the resume reseed (the store is a cache of the runtime's session file, and a slow or failed
	 * reseed read is how a page ends up behind a store this check would otherwise call "current") and
	 * raises the transcript fence, so the page replaces its replica with exactly what the store holds;
	 * that is what reopening a task does, minus the reload. A page still behind after that is rebuilt
	 * around the running host — the refresh-shaped recovery the user's own phone proved works, without
	 * costing the session. A page without the hook (an older bundle) reports no numbers and is left
	 * alone; the cap stops a genuinely broken page from rebuilding forever.
	 */
	private fun verifyPageCaughtUp(attempt: Int) {
		val view = webView ?: return
		if (!pageReady || !pageVisible || isFinishing || isDestroyed) {
			return
		}
		val script =
			"(function(){try{var r=window.__clineReplicaRows,s=window.__clineLastSnapshotRows;" +
				"return {replica:r?r():-1,snap:(typeof s===\"number\")?s:-1};}catch(e){return {replica:-2,snap:-2};}})()"
		view.evaluateJavascript(script) { result ->
			if (webView !== view || isFinishing || isDestroyed || !pageReady) {
				return@evaluateJavascript
			}
			val replica: Int
			val snap: Int
			try {
				val parsed = JSONObject(result)
				replica = parsed.optInt("replica", -2)
				snap = parsed.optInt("snap", -2)
			} catch (error: Exception) {
				Log.w(TAG, "resume repair check: the page did not answer the row-count ping", error)
				return@evaluateJavascript
			}
			if (snap < 0 || replica < 0) {
				// No hook (older bundle) or the replica is unreadable: nothing to verify against.
				return@evaluateJavascript
			}
			// The store's truth lives on the host thread and reading it costs as much as the host takes
			// to answer; do it off the main thread and hand the decision back where the escalation
			// lives. Comparing against the store rather than the page's own last-snapshot count is the
			// point: a repair frame that never reached the page leaves replica == snap, and a check
			// that trusts that equality answers "current" over a stale screen.
			val engineRef = engine
			repairExecutor.execute {
				val storeRows = engineRef?.storeTranscriptRowCount() ?: -1
				val verdict = engineRef?.lastReseedVerdict().orEmpty()
				Handler(Looper.getMainLooper()).post {
					decidePageCaughtUp(view, replica, snap, storeRows, verdict, attempt)
				}
			}
		}
	}

	/**
	 * The caught-up verdict, on the main thread, against the store's live row count when it is known.
	 * A mid-turn store legitimately runs ahead of the page by the rows in flight; the cost of a false
	 * "behind" is one extra wholesale publish, which the page merges idempotently, so this does not
	 * gate on the phase.
	 */
	private fun decidePageCaughtUp(view: WebView, replica: Int, snap: Int, storeRows: Int, verdict: String, attempt: Int) {
		if (webView !== view || isFinishing || isDestroyed || !pageReady) {
			return
		}
		val truth = if (storeRows >= 0) storeRows else snap
		if (replica >= truth) {
			behindRebuilds = 0
			Log.i(TAG, "resume repair check: the page is current (replica=$replica, store=$truth, snapshot=$snap, reseed=$verdict)")
			return
		}
		Log.w(TAG, "resume repair check: the page is behind the store (replica=$replica, store=$truth, snapshot=$snap, reseed=$verdict)")
		if (attempt < 1) {
			Handler(Looper.getMainLooper()).postDelayed({
				// The hard resync, not another merge: it settles the resume reseed (a slow or
				// failed session-file read is how the page ends up behind a store this check then
				// calls "current") and raises the transcript fence, so the page replaces its
				// replica with exactly what the store holds — the convergence of reopening the
				// task, without the reload. The rebuild below stays the true last resort.
				runCatching { engine?.hardResyncStateToPage() }
					.onFailure { Log.w(TAG, "the hard resync threw; the rebuild below is the fallback", it) }
				Handler(Looper.getMainLooper()).postDelayed({ verifyPageCaughtUp(attempt + 1) }, RESYNC_VERIFY_DELAY_MS)
			}, RESYNC_VERIFY_DELAY_MS)
			return
		}
		if (behindRebuilds < 2) {
			behindRebuilds++
			Log.e(TAG, "the page stayed behind after the hard resync; rebuilding it around the running host")
			rebuildWebView()
		} else {
			Log.e(TAG, "the page stayed behind past the rebuild cap; leaving it as it is")
		}
	}

	/**
	 * Ask for notification permission — but only when nothing else is asking.
	 *
	 * Android keeps one pending permission request per app and answers the loser with a denial and no dialog, which is the
	 * same trap that makes [requestRunCommandPermissionIfNeeded] ask first and alone. So this waits until Termux's grant is
	 * settled; while that one is outstanding, notifications are asked for on a later launch instead.
	 *
	 * A denial costs nothing structural: [ClineForegroundService] still protects a minimized turn with the notification
	 * hidden. What the user loses is the heads-up that says "Cline needs your approval", so a blocked task sits unnoticed
	 * in the shade until they open the app — which is why it is worth asking once, politely, and never nagging after.
	 */
	private fun requestNotificationPermissionIfNeeded() {
		if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
			return
		}
		if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
			PackageManager.PERMISSION_GRANTED
		) {
			return
		}
		if (!RunCommandPermission.isGranted(this)) {
			Log.i(TAG, "notification permission waits: the Termux Run Command request has not settled yet")
			return
		}
		ActivityCompat.requestPermissions(
			this,
			arrayOf(Manifest.permission.POST_NOTIFICATIONS),
			NOTIFICATION_PERMISSION_REQUEST,
		)
	}

	private fun requestRunCommandPermissionIfNeeded() {
		if (RunCommandPermission.isGranted(this)) {
			return
		}
		// Termux owns this permission: the system dialog appears, and Termux then asks the user to
		// allow this package in its own settings. Commands fail with a clear message until then.
		//
		// Only worth asking when Android can answer. With no Termux installed nothing declares `RUN_COMMAND`, so the call
		// returns an instant denial and this screen would toast about a refusal the user never saw; the workspace picker,
		// which is where that device goes anyway, says the one useful thing instead — install Termux.
		val declaration = RunCommandPermission.declaration(this)
		if (!declaration.askable) {
			Log.i(
				TAG,
				"Run Command request skipped: declared by ${declaration.definingPackage ?: "no installed app"}, " +
					"so no dialog could appear",
			)
			return
		}
		RunCommandPermission.request(this)
	}

	override fun onRequestPermissionsResult(
		requestCode: Int,
		permissions: Array<out String>,
		grantResults: IntArray,
	) {
		super.onRequestPermissionsResult(requestCode, permissions, grantResults)
		if (RunCommandPermission.resolve(this, requestCode, grantResults) ==
			RunCommandPermission.Outcome.DENIED_WITHOUT_DIALOG &&
			RunCommandPermission.declaration(this).askable
		) {
			// The chat has no room for a requirement card, and this screen cannot open the right settings page without
			// pulling the user out of a conversation mid-thought. Say what is wrong in one line and let the workspace
			// screen — Back, or the picker — carry the buttons that actually fix it. Only when a dialog was possible: an
			// unaskable permission is not a refusal, and this screen has no Termux-install advice to give.
			val message =
				"Cline can't run commands: Android refused Termux's Run Command permission without asking again. " +
					"Allow it under Settings → Apps → Cline → Permissions."
			Log.w(TAG, message)
			Toast.makeText(this, message, Toast.LENGTH_LONG).show()
		}
	}

	/**
	 * Debug-only probe: `am start -n ai.cline.host/.MainActivity --es cline_eval '<js>'` evaluates the
	 * script in the page a few seconds after launch and logs the JSON result. It exists because a
	 * WebView that renders the wrong thing is otherwise silent, and reading the DOM is the only way to
	 * tell "React never mounted" from "it mounted and painted white". Gated on FLAG_DEBUGGABLE so a
	 * release build cannot be scripted this way.
	 */
	private fun maybeRunDebugEval(view: WebView) {
		val requested = intent?.getStringExtra("cline_probe") ?: return
		if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE == 0) {
			Log.w(TAG, "cline_probe ignored: not a debuggable build")
			return
		}
		// Named probes because `adb shell am start --es ...` re-parses its arguments through the
		// device shell, which mangles any script with parentheses in it. Anything else is passed
		// through as raw JS for callers that build the Intent themselves.
		val script = when (requested) {
			"dom" ->
				"JSON.stringify({title: document.title, rootChildren: document.getElementById('root') ? document.getElementById('root').childElementCount : -1, " +
					"bodyClass: document.body.className, bg: getComputedStyle(document.body).backgroundColor, " +
					"htmlLen: document.documentElement.innerHTML.length, snippet: document.body.innerHTML.slice(0, 400)})"
			// Is the injected bridge actually visible to the page? A WebMessageListener object appears
			// as a function-valued property; if this says undefined the listener never installed.
			"bridge" ->
				"JSON.stringify({clineAndroid: typeof window.ClineAndroid, post: typeof (window.ClineAndroid && window.ClineAndroid.postMessage), " +
					"standalone: typeof window.standalonePostMessage, shim: typeof window.__clineShimInstalled, deliver: typeof window.__clineDeliverFrame})"
			// The tail of what the user would actually see. Reading rendered text is the only way to tell
			// "the agent answered" from "the host streamed frames nobody painted", so this is what a turn
			// is verified against together with the `task` host probe.
			"chat" ->
				"JSON.stringify({len: (document.body.innerText || '').length, tail: (document.body.innerText || '').slice(-1800)})"
			else -> requested
		}
		android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
			view.evaluateJavascript(script) { result -> Log.i("ClineDebug", result ?: "null") }
		}, 4000)
	}

	/** Debug-only: run a named probe inside the Javet host runtime (see [ClineHostEngine.debugProbe]). */
	private fun maybeRunHostProbe() {
		val probe = intent?.getStringExtra("cline_host_probe") ?: return
		Log.i(TAG, "host probe requested: $probe")
		if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE == 0) {
			Log.w(TAG, "cline_host_probe ignored: not a debuggable build")
			return
		}
		android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
			engine?.debugProbe(probe)
		}, 4000)
	}

	override fun onNewIntent(intent: Intent) {
		super.onNewIntent(intent)
		// A Back press in the workspace picker closes Cline through here, because this Activity is the root of the task
		// and only the root's `finishAndRemoveTask` takes the whole task with it. Checked before `setIntent` so a close
		// request can never be re-read as a probe on some later delivery.
		if (intent.getBooleanExtra(EXTRA_CLOSE, false)) {
			Log.i(TAG, "close request from the workspace picker: finishing the task")
			finishAndRemoveTask()
			return
		}
		// `singleTask` means a second `am start` lands here with the activity (and its Javet runtime, and the
		// in-flight session) intact. Set the intent so the probe extras are readable, then run whatever probe
		// this delivery carries — that is how a headless turn gets its `approve` while it is waiting on one.
		setIntent(intent)
		maybeRunHostProbe()
	}

	override fun onDestroy() {
		engine?.dispose()
		engine = null
		// The file pages' queue and any listing or thumbnail still in flight: dropping them here stops an answer
		// from landing on a view whose activity is gone. `recreate()` rebuilds the pager and with it both.
		fileOps?.dispose()
		fileOps = null
		workspaceCommands?.dispose()
		workspaceCommands = null
		// The terminal's channel would otherwise ride the cached SSH connection until the server noticed.
		shellView?.dispose()
		shellView = null
		fileManagerView = null
		changesView = null
		fileViewerView = null
		viewPager = null
		gestureGate = null
		webView?.destroy()
		webView = null
		pageReady = false
		super.onDestroy()
	}

	/**
	 * Expose `window.ClineAndroid.postMessage(json)` to the page.
	 *
	 * Prefer the script-handler API: it exposes exactly that one method and refuses messages from
	 * origins outside [HOST_ORIGIN]. `addJavascriptInterface` reflects every public method of the
	 * target into the page, which is an attack surface any time a remote page can load in the frame,
	 * so it stays only as the fallback for WebView builds older than Chrome 93 (our own page comes
	 * from APK assets on a fixed https origin, so the fallback is contained but not free).
	 */
	private fun installBridge(view: WebView) {
		if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
			WebViewCompat.addWebMessageListener(view, "ClineAndroid", setOf(HOST_ORIGIN)) { _, message, _, _, _ ->
				val data = message.data ?: return@addWebMessageListener
				routePageMessage(data)
			}
			return
		}
		Log.w(TAG, "WebView has no WEB_MESSAGE_LISTENER; falling back to addJavascriptInterface")
		view.addJavascriptInterface(ClineBridgeInterface(), "ClineAndroid")
	}

	/**
	 * One door for everything the page sends.
	 *
	 * Almost all of it is a serialized `grpc_request` frame for the host runtime, and forwarding it is the
	 * whole job. The exception is a `cline_native_request`: something only the app can do — opening the
	 * system's save sheet — which the runtime cannot ask for, having no way to reach an Activity. Those are
	 * answered here and reported back through [deliverFrame], on the same channel the host's own responses
	 * use, so the page needs one listener rather than two.
	 */
	private fun routePageMessage(json: String) {
		val type = runCatching { JSONObject(json).optString("type") }.getOrNull()
		if (type == NATIVE_REQUEST_TYPE) {
			handleNativeRequest(json)
			return
		}
		engine?.receive(json)
	}

	/** The `save_file` call waiting on the sheet's answer, so the reply can be matched back to it. */
	private var pendingSaveFile: PendingSaveFile? = null

	/** One `save_file` request: which page call to answer, and what to put in the sheet. */
	private class PendingSaveFile(val id: String, val sourcePath: String, val suggestedName: String)

	/**
	 * The system's "save as" sheet. It is a file browser by another name: the user walks to any folder the
	 * device can write to — Downloads, Documents, a drive app — and names the file. What comes back is a
	 * `content://` URI this app may write to for the length of the call, so no storage permission is
	 * involved and nothing is left behind in the app's private directory.
	 */
	private val saveFileChooser =
		registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
			val pending = pendingSaveFile
			pendingSaveFile = null
			if (pending == null) {
				Log.w(TAG, "a save sheet came back with nothing waiting for it")
				return@registerForActivityResult
			}
			val uri = result.data?.data
			if (result.resultCode != RESULT_OK || uri == null) {
				// Cancelled is an answer, not a failure. The page says so in as many words and leaves the
				// export where the host wrote it, rather than reporting an error the user did not cause.
				Log.i(TAG, "save sheet closed without a choice")
				replyToNative(pending.id, value = JSONObject().put("cancelled", true))
				return@registerForActivityResult
			}
			copyIntoDocument(pending, uri)
		}

	/**
	 * Copy the exported file into the document the user picked.
	 *
	 * The host writes the export under `<CLINE_DIR>`, which is this app's private directory and invisible to
	 * every other app, so a copy through the storage framework is the only way for it to be reachable — and
	 * that is also what lets the sheet offer anywhere the device can write. `"wt"` truncates, so exporting
	 * twice over one name replaces the first file instead of appending to it.
	 */
	private fun copyIntoDocument(pending: PendingSaveFile, uri: Uri) {
		try {
			val source = File(pending.sourcePath)
			val output = contentResolver.openOutputStream(uri, "wt")
			if (output == null) {
				throw IllegalStateException("the storage framework would not open $uri for writing")
			}
			output.use { stream -> source.inputStream().use { input -> input.copyTo(stream) } }
			val label = queryDocumentLabel(uri) ?: uri.toString()
			Log.i(TAG, "exported history copied to $label (${source.length()} bytes)")
			replyToNative(pending.id, value = JSONObject().put("savedTo", label))
		} catch (error: Exception) {
			Log.w(TAG, "copying the export into ${uri} failed", error)
			replyToNative(pending.id, error = "could not save into the chosen folder: ${error.message}")
		}
	}

	/** What the picked document is called, for the message back to the page; null when it has no name. */
	private fun queryDocumentLabel(uri: Uri): String? =
		runCatching {
			contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
				if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getString(0) else null
			}
		}
			.getOrNull()

	/**
	 * Answer one [handleNativeRequest] call.
	 *
	 * A frame like every other reply, and a distinct `type` so the page's gRPC client ignores it: that client
	 * matches on `type === "grpc_response"`, and a frame carrying neither a message nor an error would
	 * otherwise be logged as "no response or error" by whichever request happened to be in flight.
	 */
	private fun replyToNative(id: String, value: JSONObject? = null, error: String? = null) {
		if (id.isEmpty()) {
			return
		}
		val body =
			JSONObject()
				.put("id", id)
				.put("ok", error == null)
		if (value != null) {
			body.put("value", value)
		}
		if (error != null) {
			body.put("error", error)
		}
		deliverFrame(JSONObject().put("type", NATIVE_RESPONSE_TYPE).put("cline_native_response", body).toString())
	}

	private fun handleNativeRequest(json: String) {
		val request = runCatching { JSONObject(json).getJSONObject("cline_native_request") }.getOrNull()
		if (request == null) {
			Log.w(TAG, "a native request arrived that is not JSON: ${json.take(120)}")
			return
		}
		val id = request.optString("id")
		val kind = request.optString("kind")
		val payload = request.optJSONObject("payload") ?: JSONObject()
		if (kind == "claim_page_gesture") {
			// The page's touch handler has taken this gesture — a horizontally scrollable card under the
			// finger, where a reading drag and a page flick are the same motion. The gate stops considering
			// a lift for the rest of the gesture. Fire-and-forget from the page: an empty id answers with
			// silence, and [replyToNative] already treats that as a no-op.
			gestureGate?.claimForPage()
			replyToNative(id)
			return
		}
		if (kind == "release_page_claim") {
			// The page's edge handoff: a drag ran to the end of a horizontally scrollable card and gave
			// the rest of the gesture back. The gate stops treating the claim as absolute and hands the
			// still-down gesture to the pager on its next horizontal move, so the new page follows the
			// finger from the handover point instead of jumping to it. Fire-and-forget from the page, like
			// the claim: an empty id answers with silence.
			gestureGate?.releaseForPage()
			replyToNative(id)
			return
		}
		if (kind != "save_file") {
			// Loud, because a silent no-op is what makes a button look dead: the page is waiting on a reply.
			Log.w(TAG, "unknown native request kind: $kind")
			replyToNative(id, error = "this build cannot do \"$kind\"")
			return
		}

		val sourcePath = payload.optString("path")
		if (sourcePath.isEmpty()) {
			replyToNative(id, error = "save_file was given no file to save")
			return
		}
		val source = File(sourcePath)
		if (!source.isFile) {
			// The host reported writing it and it is not there: a path that moved, or a directory. Naming the
			// path is the whole of what can be said without a file browser of our own.
			replyToNative(id, error = "the export is not a readable file: $sourcePath")
			return
		}
		pendingSaveFile?.let { stale ->
			// A sheet already open means this request superseded it. Answer the older one, or its promise on
			// the page hangs until the timeout while the user is looking at a sheet.
			replyToNative(stale.id, error = "a save sheet was already open")
		}
		val suggested = payload.optString("suggestedName").ifEmpty { source.name }
		pendingSaveFile = PendingSaveFile(id, sourcePath, suggested)
		val intent =
			Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
				addCategory(Intent.CATEGORY_OPENABLE)
				type = "application/json"
				putExtra(Intent.EXTRA_TITLE, suggested)
			}
		try {
			saveFileChooser.launch(intent)
		} catch (error: Exception) {
			// Nothing on the device offers a save sheet (a stripped or headless image). The tap must not crash
			// the app, and the page has to hear that nothing came of it.
			pendingSaveFile = null
			Log.w(TAG, "no activity can show a save sheet: ${error.message}")
			replyToNative(id, error = "this device cannot show a save sheet")
		}
	}

	/**
	 * The page-facing half of the bridge for WebViews without `WEB_MESSAGE_LISTENER`. One method,
	 * string in, nothing returned: everything the webview sends is a serialized `grpc_request` frame
	 * and everything it needs back arrives as a `__clineDeliverFrame` call.
	 */
	private inner class ClineBridgeInterface {
		@JavascriptInterface
		fun postMessage(message: String) {
			routePageMessage(message)
		}
	}
}
