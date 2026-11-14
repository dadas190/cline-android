package ai.cline.host

import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import com.caoccao.javet.exceptions.JavetException
import com.caoccao.javet.interop.V8Host
import com.caoccao.javet.interop.V8Runtime
import java.io.File
import org.json.JSONObject

/**
 * Owns the Javet Node runtime that runs `android/host`, and the single thread allowed to touch it.
 *
 * Threading is the whole design: a Javet `V8Runtime` may only be entered from the thread that
 * created it (unless every call is wrapped in a `V8Guard`), so one `HandlerThread` owns it and
 * everything — frames in, command results in, frames out — is posted to it. Frames leaving for the
 * WebView are posted back to the main thread, which is the only thread that may call
 * `evaluateJavascript`.
 *
 * The bundle lives in `filesDir`, not in assets: Node's `require()` needs a real path, and assets
 * have none. It is re-staged whenever the size differs, so a rebuilt host cannot silently keep
 * running from a stale copy.
 */
class ClineHostEngine(private val context: Context) {
	companion object {
		private const val TAG = "ClineHost"

		/**
		 * Where commands run on the Termux side. It has to be a path *Termux* can write — this app's
		 * private directory belongs to a different uid and would be invisible to the shell.
		 */
		const val DEFAULT_WORKSPACE_ROOT = "/data/data/com.termux/files/home/cline-workspace"

		/** Only one host runtime per process; Termux results arrive with no engine reference. */
		@Volatile
		internal var active: ClineHostEngine? = null

		/** Entry point for [TermuxResultReceiver], which runs on the main thread. */
		fun routeTermuxResult(requestId: String, bundle: Bundle?) {
			active?.routeResult(requestId, bundle)
		}
	}

	private val hostThread = HandlerThread("cline-host").apply { start() }
	private val hostHandler = Handler(hostThread.looper)
	private val mainHandler = Handler(Looper.getMainLooper())

	private var runtime: V8Runtime? = null
	private var termux: TermuxRunCommandClient? = null
	private var frameSink: ((String) -> Unit)? = null

	val hasRuntime: Boolean
		get() = runtime != null

	init {
		active = this
	}

	/**
	 * Boot the host. [targetJson] is the `target` argument of `startHost`
	 * (`{ workspaceRoot, name?, kind? }`); pass null to run with no execution target, which leaves
	 * tool calls unanswered and task RPCs answering "no agent client attached".
	 */
	fun start(seedJson: String, targetJson: String?, onFrame: (String) -> Unit) {
		frameSink = onFrame
		termux = TermuxRunCommandClient(
			context = context,
			postToHostThread = { task -> hostHandler.post(task) },
			onSettle = { id, resultJson, error -> settleCommand(id, resultJson, error) },
		)
		hostHandler.post { bootstrap(seedJson, targetJson) }
	}

	private fun bootstrap(seedJson: String, targetJson: String?) {
		if (runtime != null) {
			Log.w(TAG, "bootstrap ignored: a runtime is already running")
			return
		}
		try {
			val bundlePath = stageBundle()
			val newRuntime: V8Runtime = V8Host.getNodeInstance().createV8Runtime()
			runtime = newRuntime

			val bridge = ClineNativeBridge(
				onFrame = { json -> frameSink?.let { sink -> mainHandler.post { sink(json) } } },
				onLog = { level, message -> logToLogcat(level, message) },
				onBeginCommand = { id, requestJson ->
					val client = termux
					if (client == null) {
						settleCommand(id, null, "no execution target is configured")
					} else {
						client.beginCommand(id, requestJson)
					}
				},
				onStarted = { statusJson -> Log.i(TAG, "host reported start: $statusJson") },
			)

			// bind() attaches the callbacks as properties of the object we hand to JS; closing our
			// handle afterwards is correct — globalThis keeps the object alive.
			val nativeObject = newRuntime.createV8ValueObject()
			nativeObject.bind(bridge)
			newRuntime.globalObject.set("ClineNative", nativeObject)
			nativeObject.close()

			val paths = JSONObject()
				.put("bundle", bundlePath)
				.put("targetJson", targetJson ?: JSONObject.NULL)
			evaluate(newRuntime, "globalThis.__clinePaths = $paths;")
			evaluate(newRuntime, readAsset("host/boot.js"))
			evaluate(newRuntime, "globalThis.__clineHost.start(${JSONObject.quote(seedJson)});")
		} catch (error: Exception) {
			Log.e(TAG, "host bootstrap failed", error)
			closeRuntime()
		}
	}

	/** Deliver one serialized frame from the WebView (`window.standalonePostMessage`). */
	fun receive(json: String) {
		hostHandler.post {
			val current = runtime
			if (current == null) {
				Log.w(TAG, "frame dropped: no runtime")
				return@post
			}
			try {
				evaluate(current, "globalThis.__clineHost.receive(${JSONObject.quote(json)});")
			} catch (error: Exception) {
				Log.e(TAG, "failed to deliver a frame to the host", error)
			}
		}
	}

	/** Answer a command promise. Exactly one of [resultJson] / [error] is meaningful. */
	fun settleCommand(id: String, resultJson: String?, error: String?) {
		hostHandler.post {
			val current = runtime ?: return@post
			try {
				evaluate(
					current,
					"globalThis.__clineSettleCommand(${JSONObject.quote(id)}, " +
						(resultJson?.let { JSONObject.quote(it) } ?: "null") + ", " +
						(error?.let { JSONObject.quote(it) } ?: "null") +
						");",
				)
			} catch (evaluationError: Exception) {
				Log.e(TAG, "failed to settle command $id", evaluationError)
			}
		}
	}

	private fun routeResult(requestId: String, bundle: Bundle?) {
		termux?.onResult(requestId, bundle) ?: Log.w(TAG, "result for $requestId had no client")
	}

	/** Stop the host and release the runtime. Safe to call more than once. */
	fun dispose() {
		hostHandler.post {
			try {
				runtime?.let { evaluate(it, "globalThis.__clineHost.dispose();") }
			} catch (error: Exception) {
				Log.w(TAG, "host did not shut down cleanly", error)
			}
			closeRuntime()
			if (active === this) {
				active = null
			}
			hostThread.quitSafely()
		}
	}

	private fun closeRuntime() {
		try {
			runtime?.close()
		} catch (error: JavetException) {
			Log.w(TAG, "closing the runtime raised", error)
		} finally {
			runtime = null
		}
	}

	private fun evaluate(v8Runtime: V8Runtime, code: String) {
		v8Runtime.getExecutor(code).executeVoid()
	}

	/** Node's `require()` needs a real path, so the bundle is copied out of assets on first use. */
	private fun stageBundle(): String {
		val target = File(context.filesDir, "host/cline-host.cjs")
		target.parentFile?.mkdirs()
		context.assets.open("host/cline-host.cjs").use { input ->
			val assetLength = input.available().toLong()
			if (!target.isFile || target.length() != assetLength) {
				target.outputStream().use { output -> input.copyTo(output) }
				Log.i(TAG, "staged ${target.name} (${target.length()} bytes)")
			}
		}
		return target.absolutePath
	}

	private fun readAsset(path: String): String =
		context.assets.open(path).use { stream -> stream.readBytes().toString(Charsets.UTF_8) }

	private fun logToLogcat(level: String, message: String) {
		when (level) {
			"error" -> Log.e(TAG, message)
			"warn" -> Log.w(TAG, message)
			else -> Log.i(TAG, message)
		}
	}
}
