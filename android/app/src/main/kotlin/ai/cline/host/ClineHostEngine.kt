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

		/** The bun-built host bundle, and the optional SDK core bundle (android/host/esbuild.mjs). */
		private const val HOST_ASSET = "host/cline-host.cjs"
		private const val CORE_ASSET = "host/cline-core.cjs"

		/** Only one host runtime per process; Termux results arrive with no engine reference. */
		@Volatile
		internal var active: ClineHostEngine? = null

		/**
		 * Cadence of the timer drain (see [timerTick]). libuv never runs in this runtime, so the JS timer
		 * queue in boot.js is the only thing that makes `setTimeout` fire, and this loop is its clock.
		 */
		private const val TICK_IDLE_MS = 400L
		private const val TICK_ACTIVE_MIN_MS = 1L
		private const val TICK_ACTIVE_MAX_MS = 250L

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
	/** Timer ticks fail together (runtime closing, a throwing callback); log the first few only. */
	private var tickFailures = 0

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
			val bundlePath = stageAsset(HOST_ASSET)
			if (bundlePath == null) {
				Log.e(TAG, "$HOST_ASSET is not in assets; build it with android/host/esbuild.mjs")
				return
			}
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

			val coreBundlePath = stageAsset(CORE_ASSET)
			if (coreBundlePath == null) {
				Log.i(TAG, "no $CORE_ASSET in assets: tasks will answer 'no agent client attached'")
			}

			val paths = JSONObject()
				.put("bundle", bundlePath)
				.put("coreBundle", coreBundlePath ?: JSONObject.NULL)
				.put("targetJson", targetJson ?: JSONObject.NULL)
			evaluate(newRuntime, "globalThis.__clinePaths = $paths;")
			evaluate(newRuntime, readAsset("host/boot.js"))
			evaluate(newRuntime, "globalThis.__clineHost.start(${JSONObject.quote(seedJson)});")
		} catch (error: Exception) {
			Log.e(TAG, "host bootstrap failed", error)
			closeRuntime()
			return
		}
		hostHandler.postDelayed(timerTick, TICK_IDLE_MS)
	}

	/** How long to wait before the next drain, from boot.js's `"<pending>,<msToNextDue>"` report. */
	private fun tickDelayMs(queued: String?): Long {
		val parts = queued?.split(',') ?: return TICK_IDLE_MS
		val pending = parts.getOrNull(0)?.toLongOrNull() ?: return TICK_IDLE_MS
		if (pending <= 0) {
			return TICK_IDLE_MS
		}
		return (parts.getOrNull(1)?.toLongOrNull() ?: TICK_ACTIVE_MAX_MS)
			.coerceIn(TICK_ACTIVE_MIN_MS, TICK_ACTIVE_MAX_MS)
	}

	/**
	 * The host's clock. Javet's Node runtime on Android never runs libuv — a 50 ms `setTimeout` was still
	 * unfired a second later — so boot.js replaces the timer globals with a JS queue and this runnable is
	 * what empties it. Without it nothing that waits on a clock ever resumes: `PartialStream`'s flush
	 * timer, the adapter's refresh coalescing, retry backoff, every `await sleep()`.
	 *
	 * It shares the host thread with frame delivery, so a slow timer callback delays inbound frames; the
	 * queue caps how many callbacks run per tick for that reason. The checkpoint afterwards is not
	 * optional either — a callback that resolves a promise leaves continuations queued until drained.
	 */
	private val timerTick = object : Runnable {
		override fun run() {
			val current = runtime ?: return
			val queued = try {
				current.getExecutor("globalThis.__clineTick ? globalThis.__clineTick() : '0,-1'").executeString()
			} catch (error: Exception) {
				tickFailures += 1
				if (tickFailures <= 3) {
					Log.w(TAG, "timer tick failed", error)
				}
				null
			}
			try {
				current.performMicrotaskCheckpoint()
			} catch (error: Exception) {
				tickFailures += 1
			}
			hostHandler.postDelayed(this, tickDelayMs(queued))
		}
	}

	/** Deliver one serialized frame from the WebView (`window.standalonePostMessage`). */
	fun receive(json: String) {
		Log.d(TAG, "frame <- webview (${json.length} chars): ${json.take(120)}")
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

	/**
	 * Debug-only: poke the host runtime and log what comes back. `state` reports whether `startHost()`
	 * ever settled (if it did not, every WebView frame is still sitting in boot.js's buffer, which is
	 * exactly the blank-screen symptom); `microtask` checks that promise continuations run at all —
	 * Javet only drains them if the runtime is being pumped, and a Node runtime that never drains them
	 * looks alive while nothing async ever completes.
	 */
	fun debugProbe(name: String) {
		Log.i(TAG, "host probe '$name' queued to the host thread")
		hostHandler.post {
			Log.i(TAG, "host probe '$name' running on the host thread")
			val current = runtime ?: return@post
			try {
				when (name) {
					"host" -> {
						val state = current.getExecutor("JSON.stringify(globalThis.__clineHost.state())").executeString()
						Log.i(TAG, "probe state -> $state")
						current.getExecutor(
							"globalThis.__clineMicrotask = 'pending'; Promise.resolve().then(function () { globalThis.__clineMicrotask = 'ran'; });",
						).executeVoid()
						hostHandler.postDelayed({
							val still = runtime ?: return@postDelayed
							val outcome = still.getExecutor("String(globalThis.__clineMicrotask)").executeString()
							Log.i(TAG, "probe microtask -> $outcome")
						}, 1000)
					}
					// Exercise the JS timer queue that stands in for libuv: a one-shot, an interval that
					// cancels itself, a promise resolved from a timer (the `await sleep()` shape), and
					// process.nextTick, which is loop-driven too and so needs the same treatment.
					"timers" -> {
						current.getExecutor(
							"""
							globalThis.__clineProbe = { timeout: 'pending', interval: 0, sleep: 'pending', nextTick: 'pending', immediate: 'pending' };
							setTimeout(function () { globalThis.__clineProbe.timeout = 'ran'; }, 50);
							var handle = setInterval(function () { globalThis.__clineProbe.interval += 1; }, 60);
							setTimeout(function () { clearInterval(handle); }, 400);
							(async function () { await new Promise(function (r) { setTimeout(r, 80); }); globalThis.__clineProbe.sleep = 'ran'; })();
							process.nextTick(function () { globalThis.__clineProbe.nextTick = 'ran'; });
							setImmediate(function () { globalThis.__clineProbe.immediate = 'ran'; });
							""".trimIndent(),
						).executeVoid()
						hostHandler.postDelayed({
							val still = runtime ?: return@postDelayed
							val outcome = still.getExecutor("JSON.stringify(globalThis.__clineProbe)").executeString()
							Log.i(TAG, "probe timers -> $outcome")
						}, 1000)
					}
					// What the runtime can and cannot parse/execute. Javet's Node build may ship without full
					// ICU, which does not merely degrade formatting — it makes `/[\p{L}\p{N}]/gu` a *parse*
					// error, so any module containing one (the `ai` package does) cannot be required at all.
					// This reports the whole picture in one line instead of one crash per rebuild.
					"runtime" -> {
						val report = current.getExecutor(
							"""
							(function () {
								var check = function (fn) { try { return String(fn()); } catch (e) { return "ERR: " + e.message; } };
								return JSON.stringify({
									node: process.versions.node,
									v8: process.versions.v8,
									icu: process.versions.icu || "none",
									unicodePropertyRegex: check(function () { return new RegExp("\\p{L}", "u").test("a"); }),
									greekBlock: check(function () { return new RegExp("\\p{Script=Greek}", "u").test(String.fromCharCode(945)); }),
									intlNumberFormat: check(function () { return new Intl.NumberFormat("de-DE").format(1.5); }),
									normalize: check(function () { return String.fromCharCode(233).normalize("NFC").length; }),
									fetch: check(function () { return typeof fetch; }),
									websocket: check(function () { return typeof WebSocket; }),
									cryptoRandomUUID: check(function () { return typeof crypto.randomUUID; }),
									structuredClone: check(function () { return typeof structuredClone; }),
									sqliteBuiltin: check(function () { require("node:sqlite"); return "present"; }),
									fs: check(function () { return typeof require("node:fs").readFileSync; }),
									childProcess: check(function () { return typeof require("node:child_process").spawn; })
								});
							})();
							""".trimIndent(),
						).executeString()
						Log.i(TAG, "probe runtime -> $report")
					}
					else -> Log.i(TAG, "probe $name -> ${current.getExecutor(name).executeString()}")
				}
			} catch (error: Exception) {
				Log.e(TAG, "host probe '$name' failed", error)
			}
		}
	}

	private fun routeResult(requestId: String, bundle: Bundle?) {
		termux?.onResult(requestId, bundle) ?: Log.w(TAG, "result for $requestId had no client")
	}

	/** Stop the host and release the runtime. Safe to call more than once. */
	fun dispose() {
		hostHandler.post {
			hostHandler.removeCallbacks(timerTick)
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
		// Drain the microtask queue ourselves. Javet's Node runtime refuses `setMicrotasksPolicy`
		// ("Setting the microtasks policy in the Node.js mode is not supported"), so anything the script
		// above queued — promise continuations, async function resumptions — only runs when a checkpoint
		// is requested. Without it `startHost()` never settles, boot.js keeps buffering every WebView
		// frame, and the UI stays blank next to a runtime that looks perfectly healthy in logcat.
		v8Runtime.performMicrotaskCheckpoint()
	}

	/**
	 * Copy a bun-built bundle out of assets into `filesDir` — Node's `require()` needs a real path and
	 * assets have none — and return it, or null when the APK does not carry it. Re-staged whenever the size
	 * differs, so a rebuilt bundle cannot silently keep running from a stale copy.
	 */
	private fun stageAsset(assetPath: String): String? {
		val name = assetPath.substringAfterLast('/')
		val present = try {
			context.assets.list("host")?.contains(name) == true
		} catch (error: Exception) {
			Log.w(TAG, "could not list the host assets directory", error)
			false
		}
		if (!present) {
			return null
		}
		val target = File(context.filesDir, "host/$name")
		target.parentFile?.mkdirs()
		context.assets.open(assetPath).use { input ->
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
