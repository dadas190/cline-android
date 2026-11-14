package ai.cline.host

import android.annotation.JavascriptInterface
import android.content.pm.PackageManager
import android.os.Bundle
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import java.util.ArrayDeque
import org.json.JSONObject

/**
 * The only Android UI Cline needs: a WebView showing the reused webview, wired to the Javet host.
 *
 * Two things here are not optional and are easy to get wrong:
 *
 *  - **The page must be served over https.** The webview build is ES modules with absolute
 *    `/assets/...` URLs; over `file://` the WebView refuses module imports on CORS grounds.
 *    `WebViewAssetLoader` maps `https://cline.local/assets/webview/…` onto APK assets, which also
 *    keeps the origin stable for injected scripts.
 *  - **The document-start shim must exist before the bundle runs.** The webview reads
 *    `window.standalonePostMessage` once, at module scope (see
 *    `webview-ui/src/config/platform.config.ts`), so injecting it later means postMessage silently
 *    goes nowhere. It is installed with `addDocumentStartJavaScript`, which runs before any page
 *    script on matching origins.
 */
class MainActivity : AppCompatActivity() {
	companion object {
		private const val TAG = "ClineMainActivity"
		private const val HOST_ORIGIN = "https://cline.local"
		private const val ENTRY_URL = "$HOST_ORIGIN/assets/webview/index.html"
		private const val RUN_COMMAND_REQUEST = 4711

		/**
		 * Runs before the webview's own scripts. `ClineAndroid` is a script-handler object: unlike a
		 * plain `addJavascriptInterface` target it exposes exactly one method and cannot be walked
		 * reflectively from page JS.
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

	/** True once the page has its `__clineDeliverFrame`; frames before that would be dropped. */
	private var pageReady = false

	/** Outbound frames produced while the page is still loading, in order. */
	private val earlyFrames = ArrayDeque<String>()

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		val view = WebView(this)
		setContentView(view)
		webView = view

		val assetLoader = WebViewAssetLoader.Builder()
			.addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
			.build()

		view.settings.apply {
			javaScriptEnabled = true
			domStorageEnabled = true
			// The page has no reason to touch the filesystem; assets come through the loader.
			allowFileAccess = false
			allowContentAccess = false
			cacheMode = WebSettings.LOAD_DEFAULT
		}

		view.addJavascriptInterface(ClineBridgeInterface(), "ClineAndroid")

		view.webViewClient = object : WebViewClientCompat() {
			override fun shouldInterceptRequest(
				view: WebView,
				request: WebResourceRequest,
			): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

			override fun onPageFinished(view: WebView, url: String) {
				pageReady = true
				flushEarlyFrames()
			}
		}

		// Declared before loadUrl so the shim is in place for the first script the page runs.
		androidx.webkit.WebViewCompat.addDocumentStartJavaScript(
			view,
			DOCUMENT_START_SCRIPT,
			setOf(HOST_ORIGIN),
		)

		requestRunCommandPermissionIfNeeded()

		val host = ClineHostEngine(applicationContext)
		engine = host
		host.start(seedJson(), targetJson()) { json -> deliverFrame(json) }

		view.loadUrl(ENTRY_URL)
	}

	/** `HostStateSeed` in android/host: what the reused webview paints its first screen from. */
	private fun seedJson(): String = JSONObject().apply {
		put("version", versionName())
		put("platform", "android")
		put("hostName", android.os.Build.MODEL)
		put("workspaceRoot", ClineHostEngine.DEFAULT_WORKSPACE_ROOT)
		put("mode", "act")
	}.toString()

	private fun targetJson(): String = JSONObject().apply {
		put("id", "termux-default")
		put("name", "Termux")
		put("kind", "termux")
		put("workspaceRoot", ClineHostEngine.DEFAULT_WORKSPACE_ROOT)
	}.toString()

	/** Version from the package manager rather than BuildConfig, so no generated class is needed. */
	private fun versionName(): String = try {
		packageManager.getPackageInfo(packageName, 0).versionName ?: ""
	} catch (error: PackageManager.NameNotFoundException) {
		""
	}

	private fun deliverFrame(json: String) {
		if (!pageReady) {
			earlyFrames.add(json)
			return
		}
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

	private fun requestRunCommandPermissionIfNeeded() {
		if (ContextCompat.checkSelfPermission(this, TermuxRunCommandClient.PERMISSION_RUN_COMMAND) ==
			PackageManager.PERMISSION_GRANTED
		) {
			return
		}
		// Termux owns this permission: the system dialog appears, and Termux then asks the user to
		// allow this package in its own settings. Commands fail with a clear message until then.
		ActivityCompat.requestPermissions(
			this,
			arrayOf(TermuxRunCommandClient.PERMISSION_RUN_COMMAND),
			RUN_COMMAND_REQUEST,
		)
	}

	override fun onRequestPermissionsResult(
		requestCode: Int,
		permissions: Array<out String>,
		grantResults: IntArray,
	) {
		super.onRequestPermissionsResult(requestCode, permissions, grantResults)
		if (requestCode == RUN_COMMAND_REQUEST && grantResults.none { it == PackageManager.PERMISSION_GRANTED }) {
			Log.w(TAG, "RUN_COMMAND not granted; tool calls will report a permission error")
		}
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
	 * The page-facing half of the bridge. One method, string in, nothing returned: everything the
	 * webview sends is a serialized `grpc_request` frame and everything it needs back arrives as a
	 * `__clineDeliverFrame` call.
	 */
	private inner class ClineBridgeInterface {
		@JavascriptInterface
		fun postMessage(message: String) {
			engine?.receive(message)
		}
	}
}
