package ai.cline.host

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import com.caoccao.javet.exceptions.JavetException
import com.caoccao.javet.interop.V8Host
import com.caoccao.javet.interop.V8Runtime
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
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
 * have none. It is re-staged on a content hash of the asset, so a rebuilt host cannot silently keep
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

		/** Prompt for the `task` probe: short, and answerable without editing anything. */
		private const val DEFAULT_PROBE_TASK =
			"List the files in the current directory, then say in one sentence what kind of workspace this is."

		/**
		 * When to dump frames after a probe-injected task. Spread wide because a local or remote model on a
		 * phone can take well over a minute for a first turn, and the dump is the only readable evidence.
		 */
		private val PROBE_FRAME_DUMPS_MS = longArrayOf(3_000, 10_000, 25_000, 60_000, 120_000)

		/**
		 * When to report the network check. Wide apart because the interesting answer is "still pending after
		 * a minute", which means the request needs an event loop this runtime does not pump rather than a slow
		 * server.
		 */
		private val PROBE_NET_DUMPS_MS = longArrayOf(1_000, 5_000, 20_000, 60_000)
		/** A large write is a round trip per chunk plus a read back, so its report lands later than a network probe's. */
		private val PROBE_WRITE_DUMPS_MS = longArrayOf(2_000, 5_000, 10_000, 30_000)

		/**
		 * Ceiling on a synchronous command (`ClineNative.runCommandSync`). Deliberately far below the async watchdog:
		 * a caller that cannot await also cannot afford to have the host thread parked for 15+ seconds while Termux
		 * is gone. `boot.js` treats the timeout as "not there" and lets the original fs error stand.
		 */
		private const val SYNC_COMMAND_WAIT_MS = 6_000L

		/** Past this, a sync read gets a warning line: it held up the thread that carries every webview frame. */
		private const val SYNC_COMMAND_SLOW_MS = 1_500L

		/**
		 * HTTP bridge limits. The read timeout is long because a streamed completion can sit silent between
		 * chunks while the model thinks; the chunk size keeps each callback into JS small enough that the host
		 * thread still drains frames and timers between them.
		 */
		// Ten seconds to open a socket. Everything riding this bridge — the auth poll, the model catalog, provider turns —
		// is better off failing and being retried than holding a screen that is staring at a spinner; the read timeout stays
		// long because a live streaming completion can go quiet between chunks.
		private const val HTTP_CONNECT_TIMEOUT_MS = 10_000
		private const val HTTP_READ_TIMEOUT_MS = 180_000
		private const val HTTP_CHUNK_BYTES = 16 * 1024
		/** How often a paused read loop re-checks its flags — resume latency only, never load. */
		private const val HTTP_PAUSE_POLL_MS = 25L
		/**
		 * How many long-lived responses (`"stream": true`, i.e. an MCP SSE session) may be open at once. Each one holds a
		 * thread that is parked in `read()` with no timeout, so an unbounded count is a slow thread leak — and a phone
		 * talking to more than four MCP servers at once is not the case we are optimizing for. Over the limit fails fast
		 * with a message JS can show, rather than queueing a request nobody can cancel.
		 */
		private const val HTTP_MAX_STREAMS = 4

		/** Entry point for [TermuxResultReceiver], which runs on the main thread. */
		fun routeTermuxResult(requestId: String, bundle: Bundle?) {
			active?.routeResult(requestId, bundle)
			// Screens run their own commands before an engine exists (the workspace picker has to, or nothing can boot),
			// so a reply that is not the engine's still has to reach whoever asked for it.
			TermuxRunCommandClient.routeToScreenClients(requestId, bundle)
		}
	}

	private val hostThread = HandlerThread("cline-host").apply { start() }
	private val hostHandler = Handler(hostThread.looper)
	private val mainHandler = Handler(Looper.getMainLooper())

	private var runtime: V8Runtime? = null
	private var termux: TermuxRunCommandClient? = null

	/**
	 * What commands actually go through: Termux, or this app's own SSH client for the workspace that was picked.
	 *
	 * Decided once, in [start], from the target the Activity was launched with — a workspace either runs on the phone or
	 * on one saved connection, and nothing changes mid-session. Kept separate from [termux] because Termux's client is
	 * also the thing the result receiver routes replies to; with an SSH workspace there is no such reply and that field
	 * stays null.
	 */
	private var commands: CommandClient? = null

	/** The connection [commands] runs on, so [dispose] can close exactly that session and leave any other alone. */
	private var sshConnectionId: String? = null

	/**
	 * The workspace root the webview was seeded with, read once in [bootstrap].
	 *
	 * Notification subtext only. With more than one project on a phone — Termux home, a distro, a remote host — "Cline is
	 * working" has to say which of them, or the notification is decoration.
	 */
	private var workspaceLabel: String? = null

	/**
	 * The host's turn phase changed (`agent/turn-tracker.ts` → boot.js → `ClineNative.onTurnState`).
	 *
	 * Nothing is decided here: the phases mean what the host says they mean, and [ClineForegroundService] maps them onto
	 * "keep the process", "keep the CPU", or "stop". This runs on the host thread; the service hops to its own looper.
	 */
	private fun onTurnPhase(phase: String, notify: Boolean) {
		Log.d(TAG, "host reported turn phase: $phase (notify=$notify)")
		ClineForegroundService.onTurnPhase(context, phase, workspaceLabel, notify)
	}

	/** The `workspaceRoot` the seed carries, or null. Never throws — a seed that will not parse simply has no label. */
	private fun seedWorkspaceRoot(seedJson: String): String? = try {
		JSONObject(seedJson).optString("workspaceRoot").takeIf { it.isNotBlank() }
	} catch (error: Exception) {
		null
	}

	/**
	 * Host warnings, delivered on the main thread. The host has no other channel for "the user can act on this":
	 * MainActivity uses it to re-open the workspace picker when the stored execution target turns out to be unrunnable.
	 */
	@Volatile
	var onHostWarn: ((String) -> Unit)? = null

	/** Provider HTTP runs here — see [beginHttpRequest]; the host thread must never block on a socket. */
	private val httpExecutor = Executors.newCachedThreadPool { runnable ->
		Thread(runnable, "cline-http").apply { isDaemon = true }
	}

	/**
	 * Bytes waiting to move between the phone and the execution target. The command channel is text-only and one-shot, so
	 * a file that goes through it travels as base64 in ~72 KiB pieces — over a hundred round trips for an 8 MB attachment.
	 * This holds them on `127.0.0.1` instead, where the target's own `curl` takes the whole thing in one command
	 * (see [LoopbackTransferServer] and `android/host/src/exec/transfer.ts`).
	 */
	private val transfers = LoopbackTransferServer()

	/**
	 * Loopback sockets for stdio MCP servers: the app binds, the execution target dials in (see [McpPipeServer]). One per
	 * configured server, and the socket being closed is what stops it.
	 */
	private val mcpPipes = McpPipeServer()

	/**
	 * Loopback listeners for MCP OAuth redirects (see [McpOAuthListener]). The isolate cannot hold a socket — libuv does not
	 * run here, so `node:http` binds nothing — which means the redirect that a browser posts to 127.0.0.1 has to be caught by
	 * Kotlin and handed back in.
	 */
	private val mcpOAuth = McpOAuthListener()

	/** In-flight requests by correlation id, so [cancelHttpRequest] can pull the plug. */
	private val httpConnections = ConcurrentHashMap<String, HttpURLConnection>()
	private val cancelledHttp = ConcurrentHashMap.newKeySet<String>()
	/**
	 * Requests whose chunk delivery JS has paused (see `host/src/net/http-bridge.ts`). The read loop waits while
	 * the id is in here, which is what keeps a big response from buffering entirely in the app and flooding the
	 * single-threaded host queue that also carries webview frames.
	 */
	private val pausedHttp = ConcurrentHashMap.newKeySet<String>()
	/**
	 * Requests JS asked to keep open — an MCP SSE channel or a streamable-HTTP session that waits for server-initiated
	 * messages. They read with no timeout, so this is what [HTTP_MAX_STREAMS] counts.
	 */
	private val streamingHttp = ConcurrentHashMap.newKeySet<String>()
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
		val connection = nativeSshTarget(targetJson)
		if (connection == null) {
			termux = TermuxRunCommandClient(
				context = context,
				postToHostThread = { task -> hostHandler.post(task) },
				onSettle = { id, resultJson, error -> settleCommand(id, resultJson, error) },
				onSettleTransfer = { id, resultJson, error -> settleSftp(id, resultJson, error) },
			)
			commands = termux
		} else {
			sshConnectionId = connection.id
			commands = NativeSshCommandClient(
				context = context,
				connection = connection,
				onSettle = { id, resultJson, error -> settleCommand(id, resultJson, error) },
				onSettleTransfer = { id, resultJson, error -> settleSftp(id, resultJson, error) },
			)
			Log.i(TAG, "commands run on ${NativeSsh.describe(connection)} through the in-app ssh client (no Termux)")
		}
		hostHandler.post { bootstrap(seedJson, targetJson) }
	}

	/**
	 * The saved connection this workspace must run on through the app's own SSH client, or null when commands belong
	 * with Termux.
	 *
	 * Two conditions, both written by `MainActivity.targetJson`: the JS transport says the composed script is meant for a
	 * socket (`ssh.delivery == "native"`) and it names the connection whose key to use. The pairing matters — the JS side
	 * builds a bare `sh -c '<script>'` with no host on it precisely because this side knows where to send it, so trusting
	 * one half without the other would run a remote script on the phone. A profile with no connection id (hand-written,
	 * or from before keys were managed here) keeps Termux's own `~/.ssh`, which is what `delivery` says by default.
	 */
	private fun nativeSshTarget(targetJson: String?): SshConnection? {
		val json = targetJson?.takeIf { it.isNotBlank() }?.let { candidate ->
			try {
				JSONObject(candidate)
			} catch (error: Exception) {
				Log.w(TAG, "target json could not be parsed for a command client: ${error.message}")
				null
			}
		} ?: return null
		if (json.optString("kind") != "ssh") {
			return null
		}
		val ssh = json.optJSONObject("ssh") ?: return null
		if (ssh.optString("delivery") != "native") {
			return null
		}
		val connectionId = ssh.optString("connectionId").takeIf { it.isNotBlank() } ?: return null
		val connection = SshConnectionStore(context).get(connectionId)
		if (connection == null) {
			Log.w(TAG, "target asks for native ssh on connection $connectionId, which is no longer saved")
		}
		return connection
	}

	private fun bootstrap(seedJson: String, targetJson: String?) {
		if (runtime != null) {
			Log.w(TAG, "bootstrap ignored: a runtime is already running")
			return
		}
		// Read before the runtime starts: the keep-alive notification can appear as soon as the first turn does, and by
		// then nothing else has this in scope.
		workspaceLabel = seedWorkspaceRoot(seedJson)
		try {
			val bundlePath = stageAsset(HOST_ASSET)
			if (bundlePath == null) {
				Log.e(TAG, "$HOST_ASSET is not in assets; build it with android/host/esbuild.mjs")
				return
			}
			val newRuntime: V8Runtime = V8Host.getNodeInstance().createV8Runtime()
			runtime = newRuntime
			// Bytes from a dialled-in stdio MCP server go back into JS on the host thread, like every other evaluation.
			mcpPipes.sink = { id, base64 -> settleOnHostThread("__clineMcpPipeData", id, base64, null) }
			mcpPipes.closer = { id, reason -> settleOnHostThread("__clineMcpPipeClosed", id, reason, null) }
			// The redirect a browser posted to our loopback port goes back into JS the same way: on the host thread, because
			// the accept happens on Kotlin's own socket thread and an evaluate must not race the command queue.
			mcpOAuth.deliver = { id, payloadJson -> settleOnHostThread("__clineSettleMcpOAuth", id, payloadJson, null) }

			val bridge = ClineNativeBridge(
				onFrame = { json -> frameSink?.let { sink -> mainHandler.post { sink(json) } } },
				onLog = { level, message -> logToLogcat(level, message) },
				onBeginCommand = { id, requestJson ->
					val client = commands
					if (client == null) {
						settleCommand(id, null, "no execution target is configured")
					} else {
						client.beginCommand(id, requestJson)
					}
				},
				onStarted = { statusJson -> Log.i(TAG, "host reported start: $statusJson") },
				onRequestHttp = { id, requestJson -> beginHttpRequest(id, requestJson) },
				onCancelHttp = { id -> cancelHttpRequest(id) },
				onPauseHttp = { id -> pauseHttpRequest(id) },
				onResumeHttp = { id -> resumeHttpRequest(id) },
				onOpenUrl = { url -> openExternalUrl(url) },
				onCopyText = { text -> copyToClipboard(text) },
				onTurnState = { phase, notify -> onTurnPhase(phase, notify) },
				onRunCommandSync = { requestJson -> runCommandSync(requestJson) },
				onStageBytes = { name, dataBase64 -> transfers.stage(name, dataBase64) },
				onOpenSlot = { name -> transfers.open(name) },
				onTakeSlotText = { slot -> transfers.takeText(slot) },
				onTakeSlotBase64 = { slot -> transfers.takeBase64(slot) },
				onDropSlot = { slot -> transfers.drop(slot) },
				// Bytes for a workspace on another machine. Like a command, this is answered later (see [settleSftp]): a
				// hop across the internet takes seconds and the host thread must stay free to carry webview frames.
				onBeginSftp = { id, requestJson ->
					val client = commands
					if (client == null) {
						settleSftp(id, null, "no execution target is configured")
					} else {
						client.beginSftp(id, requestJson)
					}
				},
				// stdio MCP: the app binds a loopback socket and the target dials in (see [McpPipeServer]). Binding is
				// synchronous because the port and token have to ride into the launch command, which JS builds next.
				onOpenMcpPipe = { id -> mcpPipes.open(id) },
				onWriteMcpPipe = { id, base64 -> mcpPipes.write(id, base64) },
				onCloseMcpPipe = { id -> mcpPipes.close(id) },
				// An MCP sign-in: the app holds the loopback socket the provider redirects to (see [McpOAuthListener]), and the
				// browser is opened through [openExternalUrl] by boot.js. Binding is synchronous because the port has to ride
				// into the authorization URL, which JS builds from this answer.
				onOpenMcpOAuthListener = { id, requestJson -> mcpOAuth.open(id, requestJson) },
				onCloseMcpOAuthListener = { id -> mcpOAuth.close(id) },
				runtimeProvider = { runtime },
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
				// Where the model selection lives (see boot.js, "provider config"). The file is optional and
				// written at runtime — by `__clineSaveProvider` today, by a settings screen later — so it is
				// only a path here, never read on the main thread and never copied out of assets.
				.put("providerJson", File(context.filesDir, "host/provider.json").absolutePath)
				// The runtime's home directory. Without `HOME` libuv reports `/data`, which the app cannot
				// write, and every session write fails with EACCES (see boot.js, "data directory").
				.put("homeDir", context.filesDir.absolutePath)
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
	/**
	 * Perform an HTTP request for JS and stream the response back to it.
	 *
	 * Javet's Node runtime exposes `fetch`, but nothing ever completes on it: the libuv event loop that drives
	 * its sockets is not pumped here — the same reason `setTimeout` needed a JS queue driven by Kotlin (see
	 * assets/host/boot.js). A provider request made in JS therefore hangs forever: no answer, no error, just
	 * a turn that never ends. So the app does the I/O on its own threads and hands bytes back through the
	 * `__clineHttp*` callbacks, exactly like Termux command results — JS owns the promise, Kotlin settles it
	 * by correlation id.
	 *
	 * [requestJson] is `{ method, url, headers: {..}, body?: string, stream?: boolean }`. With `stream` set the read timeout
	 * is disabled — that request expects an idle period (an MCP SSE channel), so waiting on bytes would end a healthy
	 * session. Nothing then bounds how long a silent server can hold that thread except JS: the MCP client's own per-request
	 * timeout aborts, which arrives here as [cancelHttpRequest] and disconnects the socket. Headers are never logged: they
	 * carry the provider credential.
	 */
	fun beginHttpRequest(id: String, requestJson: String) {
		httpExecutor.execute {
			var connection: HttpURLConnection? = null
			var delivered = 0
			try {
				val request = JSONObject(requestJson)
				val url = URL(request.getString("url"))
				val method = request.optString("method", "POST")
				val body = request.optString("body")
				// Binary bodies (image attachments, embeddings) arrive base64'd; text bodies do not need it.
				val bodyBytes = if (request.has("bodyBase64")) {
					Base64.decode(request.getString("bodyBase64"), Base64.NO_WRAP)
				} else {
					null
				}
				// A response JS intends to hold open (MCP's SSE channel; a streamable-HTTP session waiting on server-initiated
				// messages) is idle by design, so the ordinary read timeout would end it between messages. Each one parks a
				// thread in `read()` forever, hence the cap — refuse loudly instead of quietly accumulating readers.
				val longLived = request.optBoolean("stream", false)
				if (longLived && streamingHttp.size >= HTTP_MAX_STREAMS) {
					Log.w(TAG, "http $id refused: ${streamingHttp.size} streams already open (max $HTTP_MAX_STREAMS)")
					postScript(
						"globalThis.__clineHttpFail(${JSONObject.quote(id)}, " +
							JSONObject.quote(
								"Too many streaming responses are open (limit $HTTP_MAX_STREAMS). Disconnect an MCP server and retry.",
							) +
							");",
					)
					return@execute
				}
				val opened = url.openConnection() as HttpURLConnection
				connection = opened
				opened.requestMethod = method
				opened.connectTimeout = HTTP_CONNECT_TIMEOUT_MS
				opened.readTimeout = if (longLived) 0 else HTTP_READ_TIMEOUT_MS
				if (longLived) {
					streamingHttp.add(id)
					Log.i(TAG, "http $id is a long-lived stream (${streamingHttp.size} open)")
				}
				opened.instanceFollowRedirects = true
				opened.doInput = true
				request.optJSONObject("headers")?.let { headers ->
					for (key in headers.keys()) {
						// `Accept-Encoding` is dropped deliberately: HttpURLConnection inflates a response only when
						// *it* added that header, so honouring the SDK's gzip request would hand compressed bytes to a
						// JSON parser. Content encoding stays the app's decision.
						if (!key.equals("accept-encoding", ignoreCase = true)) {
							opened.setRequestProperty(key, headers.getString(key))
						}
					}
				}
				if (bodyBytes != null) {
					opened.doOutput = true
					opened.outputStream.use { stream -> stream.write(bodyBytes) }
				} else if (body.isNotEmpty()) {
					opened.doOutput = true
					OutputStreamWriter(opened.outputStream, StandardCharsets.UTF_8).use { writer -> writer.write(body) }
				}
				httpConnections[id] = opened
				if (cancelledHttp.contains(id)) {
					return@execute
				}

				val status = opened.responseCode
				Log.i(TAG, "http $id $method ${url.host} -> $status")
				postScript(
					"globalThis.__clineHttpHead(${JSONObject.quote(id)}, " +
						JSONObject.quote(headJson(status, opened).toString()) +
						");",
				)

				val stream = (if (status >= 400) opened.errorStream else opened.inputStream)
				if (stream != null) {
					try {
						val buffer = ByteArray(HTTP_CHUNK_BYTES)
						var done = false
						while (!done) {
							if (cancelledHttp.contains(id)) {
								return@execute
							}
							// JS is behind on delivering bytes it already has; hold the socket rather than buffering
							// the rest of the response in an app-side queue. This thread is dedicated to HTTP, so
							// blocking here costs nothing the host thread needs.
							while (pausedHttp.contains(id) && !cancelledHttp.contains(id)) {
								Thread.sleep(HTTP_PAUSE_POLL_MS)
							}
							if (cancelledHttp.contains(id)) {
								return@execute
							}
							val read = stream.read(buffer)
							when {
								read < 0 -> done = true
								read > 0 -> {
									delivered += read
									postScript(
										"globalThis.__clineHttpChunk(${JSONObject.quote(id)}, " +
											JSONObject.quote(Base64.encodeToString(buffer, 0, read, Base64.NO_WRAP)) +
											");",
									)
								}
							}
						}
					} finally {
						runCatching { stream.close() }
					}
				}
				if (cancelledHttp.contains(id)) {
					return@execute
				}
				Log.i(TAG, "http $id complete ($delivered bytes)")
				postScript("globalThis.__clineHttpEnd(${JSONObject.quote(id)});")
			} catch (error: Exception) {
				if (!cancelledHttp.contains(id)) {
					Log.w(TAG, "http $id failed after $delivered bytes: ${error.javaClass.simpleName}: ${error.message}")
					postScript(
						"globalThis.__clineHttpFail(${JSONObject.quote(id)}, " +
							JSONObject.quote("${error.javaClass.simpleName}: ${error.message ?: "unknown"}") +
							");",
					)
				}
			} finally {
				httpConnections.remove(id)
				cancelledHttp.remove(id)
				pausedHttp.remove(id)
				streamingHttp.remove(id)
				runCatching { connection?.disconnect() }
			}
		}
	}

	/** Abandon an in-flight request: JS has stopped reading (abort, or a session that ended). */
	fun cancelHttpRequest(id: String) {
		cancelledHttp.add(id)
		pausedHttp.remove(id)
		val connection = httpConnections.remove(id) ?: return
		httpExecutor.execute { runCatching { connection.disconnect() } }
	}

	/** Stop delivering chunks for [id]; the read loop parks until [resumeHttpRequest]. */
	fun pauseHttpRequest(id: String) {
		pausedHttp.add(id)
	}

	/** Resume a request paused by [pauseHttpRequest]. Wakes a parked reader within one poll interval. */
	fun resumeHttpRequest(id: String) {
		pausedHttp.remove(id)
	}

	/** Status plus headers in the shape boot.js turns back into a `Response`. */
	private fun headJson(status: Int, connection: HttpURLConnection): JSONObject {
		val headers = JSONObject()
		for ((name, values) in connection.headerFields) {
			if (name != null && values != null) {
				headers.put(name, values.joinToString(", "))
			}
		}
		return JSONObject()
			.put("status", status)
			.put("statusText", connection.responseMessage ?: "")
			// The address the response actually came from — after redirects, `instanceFollowRedirects` hides that
			// from JS, and a wrong `response.url` misleads both logs and anything that resolves links.
			.put("url", connection.url.toString())
			.put("headers", headers)
	}

	/** Run JS on the host thread, if the runtime is still alive. */
	private fun postScript(script: String) {
		hostHandler.post { runtime?.let { evaluate(it, script) } }
	}

	fun settleCommand(id: String, resultJson: String?, error: String?) {
		settleOnHostThread("__clineSettleCommand", id, resultJson, error)
	}

	/**
	 * Answer an SFTP transfer. Same one-shot handoff as [settleCommand] on a different global, because the promise being
	 * settled belongs to `boot.js`'s transfer map rather than its command map.
	 */
	fun settleSftp(id: String, resultJson: String?, error: String?) {
		settleOnHostThread("__clineSettleSftp", id, resultJson, error)
	}

	private fun settleOnHostThread(global: String, id: String, resultJson: String?, error: String?) {
		hostHandler.post {
			val current = runtime ?: return@post
			try {
				evaluate(
					current,
					"globalThis.$global(${JSONObject.quote(id)}, " +
						(resultJson?.let { JSONObject.quote(it) } ?: "null") + ", " +
						(error?.let { JSONObject.quote(it) } ?: "null") +
						");",
				)
			} catch (evaluationError: Exception) {
				Log.e(TAG, "failed to settle $global $id", evaluationError)
			}
		}
	}

	/**
	 * Run a Termux command and answer JS without releasing the host thread.
	 *
	 * This exists for one caller: `node:fs`'s **synchronous** API, which the SDK uses for workspace checks
	 * (`existsSync`, `readFileSync`) that have no promise to await — see `host/src/shims/fs.ts` and
	 * `installWorkspaceFsReader` in boot.js. Parking here is safe only because of this engine's threading: the result
	 * comes back on the main thread (Termux's PendingIntent receiver) and the watchdog is posted to the main looper, so
	 * both can run while the host thread waits; nothing else enters V8 concurrently, because every evaluation — frames
	 * in, HTTP chunks, timer ticks — is itself posted to this thread.
	 *
	 * Reads only, and small ones: the wait is capped at [SYNC_COMMAND_WAIT_MS] precisely because a parked host thread
	 * stalls the queue that carries the webview. Anything that writes belongs on the async command channel, where a
	 * timeout is recoverable.
	 *
	 * @return `{ result: { stdout, stderr, exitCode, truncated? } }`, or `{ error: "…" }` — never an exception, so a
	 * missing Termux degrades to "this path is not readable" rather than a JS throw inside a sync fs call.
	 */
	private fun runCommandSync(requestJson: String): String {
		val client = commands ?: return JSONObject().put("error", "no execution target is configured").toString()
		val startedAt = SystemClock.elapsedRealtime()
		val (resultJson, error) = client.runSync(requestJson, SYNC_COMMAND_WAIT_MS)
		val tookMs = SystemClock.elapsedRealtime() - startedAt
		if (tookMs >= SYNC_COMMAND_SLOW_MS) {
			Log.w(TAG, "synchronous command took ${tookMs}ms with the host thread parked")
		}
		if (error != null) {
			return JSONObject().put("error", error).toString()
		}
		return try {
			JSONObject().put("result", JSONObject(resultJson ?: "{}")).toString()
		} catch (parseError: Exception) {
			JSONObject()
				.put("error", "Termux returned something that was not a command result: ${parseError.message}")
				.toString()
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
				// `task` / `task:<text>` starts a real turn. It rides the same RPC envelope the webview
				// sends, so one adb command exercises provider config -> ClineCore -> tool calls ->
				// transcript with no keyboard and no settings screen. Handled ahead of the `when` because
				// a prefix test is not a valid branch in a when-with-subject.
				if (name == "task" || name.startsWith("task:")) {
					injectProbeTask(
						current,
						if (name.startsWith("task:")) name.removePrefix("task:") else DEFAULT_PROBE_TASK,
					)
					return@post
				}
				// `saveprovider:<providerId>|<modelId>[|<baseUrl>]` drives the settings-save RPC end to end: real
				// handler, real field mapping, real write to provider.json. Verifying that from the webview needs a
				// keyboard and a settings screen; this is one adb command.
				if (name.startsWith("saveprovider:")) {
					val parts = name.removePrefix("saveprovider:").split("|")
					val options = JSONObject()
						.put("actModeApiProvider", parts.getOrElse(0) { "openai-compatible" })
						.put("actModeOpenAiModelId", parts.getOrElse(1) { "" })
					parts.getOrNull(2)?.takeIf { it.isNotEmpty() }?.let { options.put("openAiBaseUrl", it) }
					sendProbeFrame(
						current,
						"ModelsService",
						"updateApiConfigurationProto",
						JSONObject().put("apiConfiguration", JSONObject().put("options", options)),
					)
					dumpFramesAfterwards()
					return@post
				}
				// asking right now. Without these a headless probe stops at the first tool call, because every
				// tool asks for permission and only the WebView has buttons.
				// `approve` / `reject` / `respond:<type>` / `reply:<text>` answer whatever the session is
				// asking right now. Without these a headless probe stops at the first tool call, because every
				// tool asks for permission and only the WebView has buttons.
				if (name == "approve" || name == "reject" || name.startsWith("respond:") || name.startsWith("reply:")) {
					val responseType = when {
						name == "approve" -> "yesButtonClicked"
						name == "reject" -> "noButtonClicked"
						name.startsWith("respond:") -> name.removePrefix("respond:")
						else -> "messageResponse"
					}
					injectProbeAskResponse(
						current,
						responseType,
						if (name.startsWith("reply:")) name.removePrefix("reply:") else "",
					)
					return@post
				}
				// Does a large file survive the chunked write path that `editor` uses? The chunking, the dash parsing and the
				// kernel's argv ceiling all live on the Termux side, so no unit test can prove this works — only a device can.
				// `writebig` writes 256 KiB; `writebig:<kb>` picks another size. The report says how many bytes came back and
				// where the first mismatch was; the file is removed either way, so a passing probe leaves nothing behind.
				if (name == "writebig" || name.startsWith("writebig:")) {
					val kilobytes = name.substringAfter(":", "").toIntOrNull() ?: 256
					current.getExecutor(
						"""
						globalThis.__clineWriteBig = 'pending';
						if (!globalThis.__clineWriteCheck) { globalThis.__clineWriteBig = 'no write check (host not started)'; }
						else { globalThis.__clineWriteCheck(${kilobytes} * 1024).then(
							function (result) { globalThis.__clineWriteBig = JSON.stringify(result); },
							function (error) { globalThis.__clineWriteBig = 'failed: ' + String(error && error.message ? error.message : error); }
						); }
						""".trimIndent(),
					).executeVoid()
					for (delayMs in PROBE_WRITE_DUMPS_MS) {
						hostHandler.postDelayed({
							val still = runtime ?: return@postDelayed
							Log.i(TAG, "probe writebig at +${delayMs}ms -> ${still.getExecutor("String(globalThis.__clineWriteBig)").executeString()}")
						}, delayMs)
					}
					return@post
				}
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
					// Which MCP servers did the phone reach, and how many tools did each contribute? This is what the MCP panel
					// would show: transport, state and counts per server — never a header value, so it is safe for Logcat. A
					// stdio entry appears with the reason it cannot connect rather than as a mysterious failure.
					"mcp" -> {
						val status = current.getExecutor("String(globalThis.__clineMcpStatus())").executeString()
						Log.i(TAG, "probe mcp -> $status")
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
								// An MCP sign-in needs PKCE, which is `crypto.subtle.digest("SHA-256", …)`. When that half is
								// missing the flow dies between discovery and opening the browser with no error anywhere, so
								// "I tapped Authenticate and nothing happened" is only answerable from this line.
								cryptoSubtle: check(function () { return typeof crypto.subtle; }),
								cryptoSubtleDigest: check(function () { return typeof crypto.subtle.digest; }),
								getRandomValues: check(function () { return typeof crypto.getRandomValues; }),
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
					// The last few frames leaving for the page (truncated in boot.js): what the agent actually
					// streamed, which the per-frame Logcat line at 120 chars cannot show.
					"frames" -> Log.i(TAG, "probe frames -> ${current.getExecutor("globalThis.__clineRecentFrames(6)").executeString()}")
					// Can this runtime reach the configured endpoint? Separates "the phone cannot reach the
					// provider" from "the agent loop never got as far as a request". The check itself lives in
					// boot.js because it needs the provider file and fetch.
					"net" -> {
						current.getExecutor(
							"""
							globalThis.__clineNet = 'pending';
							globalThis.__clineNetCheck().then(function (result) { globalThis.__clineNet = JSON.stringify(result); });
							""".trimIndent(),
						).executeVoid()
						for (delayMs in PROBE_NET_DUMPS_MS) {
							hostHandler.postDelayed({
								val still = runtime ?: return@postDelayed
								Log.i(TAG, "probe net at +${delayMs}ms -> ${still.getExecutor("String(globalThis.__clineNet)").executeString()}")
							}, delayMs)
						}
					}
					// Can the settings panel read its config and list models? This replays the two RPCs the panel issues
					// when it opens, through the same router and bridged fetch a real tap would use — so "the picker is
					// empty" gets an answer without needing a finger. Only the key's length is ever logged.
					"models" -> {
						current.getExecutor(
							"""
							globalThis.__clineModels = 'pending';
							globalThis.__clineModelsCheck().then(
								function (result) { globalThis.__clineModels = JSON.stringify(result); },
								function (error) { globalThis.__clineModels = 'failed: ' + String(error && error.message ? error.message : error); }
							);
							""".trimIndent(),
						).executeVoid()
						for (delayMs in PROBE_NET_DUMPS_MS) {
							hostHandler.postDelayed({
								val still = runtime ?: return@postDelayed
								Log.i(TAG, "probe models at +${delayMs}ms -> ${still.getExecutor("String(globalThis.__clineModels)").executeString()}")
							}, delayMs)
						}
					}
					// Would a turn see the workspace's rules? Probed through the SDK's own fs shim, so a passing probe
					// means discovery works — not that a second read path works. Needs the `rules` reader installed at
					// boot (see `installWorkspaceFsReader` in boot.js).
					"rules" -> {
						current.getExecutor(
							"""
							globalThis.__clineRules = 'pending';
							if (!globalThis.__clineRulesCheck) { globalThis.__clineRules = 'no rules reader (no core bundle or no workspace root)'; }
							else { globalThis.__clineRulesCheck().then(
								function (result) { globalThis.__clineRules = JSON.stringify(result); },
								function (error) { globalThis.__clineRules = 'failed: ' + String(error && error.message ? error.message : error); }
							); }
							""".trimIndent(),
						).executeVoid()
						for (delayMs in PROBE_NET_DUMPS_MS) {
							hostHandler.postDelayed({
								val still = runtime ?: return@postDelayed
								Log.i(TAG, "probe rules at +${delayMs}ms -> ${still.getExecutor("String(globalThis.__clineRules)").executeString()}")
							}, delayMs)
						}
					}
					// The synchronous half of the workspace bridge: do `existsSync` / `readFileSync` reach Termux, and what
					// does each round trip cost while the host thread is parked? Answered in one line — a sync call cannot
					// come back "pending", which is precisely why it needed its own transport.
					"syncfs" -> {
						val report = current.getExecutor(
							"""
							(function () {
								try {
									return String(globalThis.__clineSyncFsCheck ? globalThis.__clineSyncFsCheck() : 'no sync fs reader (no core bundle or no workspace root)');
								} catch (e) { return 'ERR: ' + (e && e.message ? e.message : e); }
							})();
							""".trimIndent(),
						).executeString()
						Log.i(TAG, "probe syncfs -> $report")
					}
					// Which async primitives actually complete in this runtime. The turn hangs somewhere, and
					// everything that could be involved — timers, `fs/promises`, sockets — is libuv-driven, so
					// the answer decides whether the fix is a shim or an event loop. Each probe records into its
					// own key; whatever still says "pending" after 15s never completes.
					"async" -> {
						current.getExecutor(
							"""
							globalThis.__clineAsync = {};
							var done = function (name) { return function (value) { globalThis.__clineAsync[name] = 'ran:' + String(value === undefined ? '' : JSON.stringify(value)).slice(0, 60); }; };
							globalThis.setTimeout(function () { globalThis.__clineAsync.nativeTimer = 'ran'; }, 30);
							Promise.resolve('microtask').then(done('promise'));
							try {
								var fs = require('node:fs');
								var path = (process.env.CLINE_DIR || '/data/local/tmp') + '/async-probe.txt';
								fs.promises.writeFile(path, 'probe').then(function () {
									globalThis.__clineAsync.fsWrite = 'ran';
									return fs.promises.readFile(path, 'utf8');
								}).then(function (text) { globalThis.__clineAsync.fsRead = 'ran:' + String(text); }, function (e) { globalThis.__clineAsync.fs = 'failed: ' + e.message; });
							} catch (e) { globalThis.__clineAsync.fs = 'threw: ' + e.message; }
							try {
								require('node:sqlite');
								globalThis.__clineAsync.sqlite = 'loaded';
							} catch (e) { globalThis.__clineAsync.sqlite = 'failed: ' + String(e.message).slice(0, 120); }
							""".trimIndent(),
						).executeVoid()
						for (delayMs in PROBE_NET_DUMPS_MS) {
							hostHandler.postDelayed({
								val still = runtime ?: return@postDelayed
								Log.i(TAG, "probe async at +${delayMs}ms -> ${still.getExecutor("JSON.stringify(globalThis.__clineAsync)").executeString()}")
							}, delayMs)
						}
					}
					else -> Log.i(TAG, "probe $name -> ${current.getExecutor(name).executeString()}")
				}
			} catch (error: Exception) {
				Log.e(TAG, "host probe '$name' failed", error)
			}
		}
	}

	/**
	 * Deliver a `TaskService.newTask` frame as if the page had sent it, then dump the frames that come back.
	 * Used only by the debug `task` probe: a turn takes seconds and no other probe can run mid-session
	 * (`onCreate` is the only place probes are read), so the follow-up dumps are what makes one adb command
	 * enough to see the answer, not just that something started.
	 */
	private fun injectProbeTask(v8Runtime: V8Runtime, prompt: String) {
		sendProbeFrame(
			v8Runtime,
			"TaskService",
			"newTask",
			JSONObject().put("text", prompt),
		)
		dumpFramesAfterwards()
	}

	/**
	 * Deliver a `TaskService.askResponse` frame, which is what the WebView's Approve/Reject buttons send.
	 * Every tool call pauses on an ask (`toolPolicies` default to asking), so without this a turn driven from
	 * adb stops at the first tool and the thing worth verifying — does the executor reach Termux, what does
	 * the bridge do with a real body — never happens.
	 */
	private fun injectProbeAskResponse(v8Runtime: V8Runtime, responseType: String, text: String) {
		val message = JSONObject().put("responseType", responseType)
		if (text.isNotEmpty()) {
			message.put("text", text)
		}
		sendProbeFrame(v8Runtime, "TaskService", "askResponse", message)
		dumpFramesAfterwards()
	}

	/** Send one webview-shaped `grpc_request` frame into the host runtime. */
	private fun sendProbeFrame(v8Runtime: V8Runtime, service: String, method: String, message: JSONObject) {
		val frame = JSONObject()
			.put("type", "grpc_request")
			.put(
				"grpc_request",
				JSONObject()
					.put("service", service)
					.put("method", method)
					.put("request_id", "probe-${System.currentTimeMillis()}")
					.put("is_streaming", false)
					.put("message", message),
			)
		evaluate(v8Runtime, "globalThis.__clineHost.receive(${JSONObject.quote(frame.toString())});")
		Log.i(TAG, "probe frame sent -> $frame")
	}

	/**
	 * Log the frames that arrive after an injected request. A turn takes seconds and probes only run from
	 * `onCreate`, so these follow-ups are what make one adb command enough to see a result rather than only
	 * that something started.
	 */
	private fun dumpFramesAfterwards() {
		for (delayMs in PROBE_FRAME_DUMPS_MS) {
			hostHandler.postDelayed({
				val still = runtime ?: return@postDelayed
				try {
					Log.i(TAG, "frames at +${delayMs}ms -> ${still.getExecutor("globalThis.__clineRecentFrames(4)").executeString()}")
				} catch (error: Exception) {
					Log.w(TAG, "frame dump at +${delayMs}ms failed", error)
				}
			}, delayMs)
		}
	}

	private fun routeResult(requestId: String, bundle: Bundle?) {
		termux?.onResult(requestId, bundle) ?: Log.w(TAG, "result for $requestId had no client")
	}

	/** Stop the host and release the runtime. Safe to call more than once. */
	fun dispose() {
		// The runtime is going away, so no further turn phase will ever arrive to end the keep-alive. Without this a
		// notification would go on claiming work that stopped with the isolate — and holding the process, and possibly a
		// wake lock, for it.
		ClineForegroundService.onHostDisposed(context)
		// Release the command channel before the runtime goes away. A worker still holding an exec channel would outlive
		// the session it belongs to, and a pooled ssh session left open across a workspace switch keeps talking to the
		// machine the user just walked away from.
		commands?.dispose()
		commands = null
		// Nobody is left to fetch what is staged, and a listener outliving its engine would hold a port and whatever
		// bytes a slot still carried. The target's curl is long gone: its command ended when the runtime did.
		transfers.stop()
		// Every stdio MCP server is killed by its socket closing, so this is the whole teardown — and it must happen, or a
		// relaunched host finds listeners it never opened holding ports.
		mcpPipes.shutdown()
		// A sign-in page left open in Chrome must not keep a port bound past this runtime, and a pending flow has nobody left
		// to hand its code to.
		mcpOAuth.shutdown()
		sshConnectionId?.let { NativeSsh.close(it) }
		sshConnectionId = null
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
	 * Copy a bun-built bundle out of assets into `filesDir` — Node's `require()` needs a real path and assets have none —
	 * and return it, or null when the APK does not carry it.
	 *
	 * Re-staged on a content hash kept in a sidecar next to the copy. **Length is not enough:** esbuild writes 300000 as
	 * `3e5` and 60000 as `6e4`, so changing a constant like an idle timeout produces an asset of exactly the same size. The
	 * old size check kept the stale copy, and the previous build kept running on device while the installed APK demonstrably
	 * contained the fix. Hashing both streams at startup costs a fraction of evaluating the bundle, which is the only thing
	 * this can be compared against.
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
		val marker = File(target.parentFile, "$name.sha256")
		target.parentFile?.mkdirs()
		val assetDigest = runCatching { digestAsset(assetPath) }.getOrNull()
		if (assetDigest == null) {
			// Could not read the asset. Serve the staged copy if there is one and drop the marker, so the next
			// launch compares again instead of trusting a copy of unknown provenance.
			runCatching { marker.delete() }
			return if (target.isFile) target.absolutePath else null
		}
		if (target.isFile && digestFile(target) == assetDigest) {
			return target.absolutePath
		}
		context.assets.open(assetPath).use { input ->
			target.outputStream().use { output -> input.copyTo(output) }
		}
		runCatching { marker.writeText(assetDigest) }
		Log.i(TAG, "staged ${target.name} (${target.length()} bytes)")
		return target.absolutePath
	}

	private fun digestAsset(assetPath: String): String = context.assets.open(assetPath).use { sha256(it) }

	private fun digestFile(file: File): String? = runCatching { FileInputStream(file).use { sha256(it) } }.getOrNull()

	private fun sha256(input: InputStream): String {
		val digest = MessageDigest.getInstance("SHA-256")
		val buffer = ByteArray(128 * 1024)
		while (true) {
			val read = input.read(buffer)
			if (read < 0) break
			digest.update(buffer, 0, read)
		}
		return digest.digest().joinToString("") { "%02x".format(it) }
	}

	private fun readAsset(path: String): String =
		context.assets.open(path).use { stream -> stream.readBytes().toString(Charsets.UTF_8) }

	/**
	 * Opens a link in the device's browser, on the main thread — `startActivity` is a UI-thread call and the host
	 * runtime that asked for it runs on its own.
	 *
	 * http(s) only: this URL comes from model output and page content, and an arbitrary scheme (`file://`,
	 * `content://`, a component intent) handed to `startActivity` is a way to reach things the app should not reach.
	 * A link we will not open is logged rather than swallowed, because "nothing happened" is otherwise the whole
	 * symptom a user gets.
	 */
	private fun openExternalUrl(url: String) {
		if (!url.startsWith("http://") && !url.startsWith("https://")) {
			Log.w(TAG, "refusing to open a non-http url: $url")
			return
		}
		mainHandler.post {
			try {
				val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
					.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
				context.startActivity(intent)
			} catch (error: Exception) {
				Log.w(TAG, "nothing on this device can open $url: ${error.message}")
			}
		}
	}

	/** Puts text on the system clipboard. Also main-thread: it is a system-service call. */
	private fun copyToClipboard(text: String) {
		mainHandler.post {
			val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
			if (clipboard == null) {
				Log.w(TAG, "no clipboard service on this device")
				return@post
			}
			clipboard.setPrimaryClip(ClipData.newPlainText("Cline", text))
		}
	}

	private fun logToLogcat(level: String, message: String) {
		when (level) {
			"error" -> Log.e(TAG, message)
			"warn" -> {
				Log.w(TAG, message)
				// The one channel the host has for "something the user can act on went wrong". MainActivity uses it to
				// re-open the workspace picker when the stored target turns out to be unrunnable.
				val callback = onHostWarn
				if (callback != null) {
					mainHandler.post { callback(message) }
				}
			}
			else -> Log.i(TAG, message)
		}
	}
}
