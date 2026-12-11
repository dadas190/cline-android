package ai.cline.host

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.util.Log
import android.view.ViewGroup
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
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.util.ArrayDeque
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
		 * cap the app stops rebuilding — the WebView keeps its grey screen as the visible signal, the log says
		 * why, and the session in the host stays alive for the next launch.
		 */
		private const val MAX_RENDERER_REBUILDS = 4

		/**
		 * The phrase `javet-entry.ts` logs when the stored workspace cannot be run (a proot workspace with no distro,
		 * an SSH one with no host). Matching text across the JS/JVM boundary is fragile, but it is the only channel
		 * the host has today, and a miss here costs nothing worse than not re-opening the picker.
		 */
		private const val WORKSPACE_UNUSABLE = "the selected workspace cannot be used"

		/**
		 * Runs before the webview's own scripts. `ClineAndroid` is installed by [installBridge] — a
		 * script handler exposing exactly one method on WebViews that support it, and the reflective
		 * interface only on pre-Chrome-93 fallbacks.
		 */
		private const val DOCUMENT_START_SCRIPT = """
			(() => {
				if (window.__clineShimInstalled) { return; }
				window.__clineShimInstalled = true;
				window.standalonePostMessage = (json) => {
					try { window.ClineAndroid.postMessage(json); }
					catch (error) { console.error("Cline bridge unavailable:", error); }
				};
				window.__clineDeliverFrame = (json) => {
					let data;
					try { data = JSON.parse(json); }
					catch (error) { console.error("host sent a frame that is not JSON:", error); return; }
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
	 * Renderer deaths handled back-to-back, reset by a page that finishes loading — see
	 * [MAX_RENDERER_REBUILDS] for what the cap protects against.
	 */
	private var rendererRebuilds = 0

	/** Back handling; enabled with [pageReady], because a half-loaded page cannot answer it. */
	private var backCallback: OnBackPressedCallback? = null

	/** Outbound frames produced while the page is still loading, in order. */
	private val earlyFrames = ArrayDeque<String>()

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		val view = WebView(this)
		setContentView(view)
		view.setBackgroundColor(baseSurface)
		webView = view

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
				Log.i(TAG, "asking where to work before starting the host (${gate.reason ?: "every launch asks"})")
				openWorkspacePicker(gate.reason)
			}

			is LaunchGate.BootWorkspace -> {
				Log.i(TAG, "booting workspace ${gate.profile.id} — ${gate.reason}")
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
				// The page can answer Back now (see [installBackNavigation]).
				backCallback?.isEnabled = true
				flushEarlyFrames()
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
				rendererRebuilds++
				if (rendererRebuilds > MAX_RENDERER_REBUILDS) {
					// Loud, and deliberately still handled: killing the process here would take the session
					// with it over what is by now a page problem, not a process problem.
					Log.e(
						TAG,
						"the renderer has died $rendererRebuilds times with no page loading in between; " +
							"not rebuilding again",
					)
					return true
				}
				// Stop pushing frames into the dying document before the rebuild runs a loop-turn later:
				// `deliverFrame` queues while `pageReady` is false, which is the safe path for a view whose
				// renderer no longer exists.
				pageReady = false
				sparkleInPage = null
				// Rebuild one loop-turn later rather than inside this callback: the WebView is mid-teardown
				// here, and destroying it from this stack is unsafe on some WebView builds.
				Handler(Looper.getMainLooper()).post { rebuildWebView() }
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
		setContentView(view)
		view.setBackgroundColor(baseSurface)
		webView = view
		wireUpWebView(view)
		view.loadUrl(ENTRY_URL)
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
		webView?.setBackgroundColor(baseSurface)
		syncSparkle()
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
		put("version", versionName())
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

	/** Version from the package manager rather than BuildConfig, so no generated class is needed. */
	private fun versionName(): String = try {
		packageManager.getPackageInfo(packageName, 0).versionName ?: ""
	} catch (error: PackageManager.NameNotFoundException) {
		""
	}

	private fun deliverFrame(json: String) {
		if (!pageReady) {
			earlyFrames.add(json)
			Log.d(TAG, "frame queued (${json.length} chars), page not ready")
			return
		}
		Log.d(TAG, "frame -> webview (${json.length} chars): ${json.take(120)}")
		webView?.evaluateJavascript("window.__clineDeliverFrame(${JSONObject.quote(json)});", null)
	}

	private fun flushEarlyFrames() {
		val view = webView ?: return
		while (earlyFrames.isNotEmpty()) {
			view.evaluateJavascript(
				"window.__clineDeliverFrame(${JSONObject.quote(earlyFrames.removeFirst())});",
				null,
			)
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
