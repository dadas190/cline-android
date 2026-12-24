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
import androidx.core.content.FileProvider
import com.caoccao.javet.exceptions.JavetException
import com.caoccao.javet.interop.V8Host
import com.caoccao.javet.interop.V8Runtime
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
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
		/**
		 * Read timeout for a long-lived stream (`"stream": true`): how long one `read()` may block before the socket is
		 * treated as dead. This was unbounded (`0`), which is right for an MCP SSE channel sitting idle between
		 * server-initiated messages — but it is also what lets a *provider completion* whose socket half-opens mid-stream
		 * (NAT expiry, a cell handoff) park its read forever. The turn then never ends, never reports a terminal phase,
		 * and [ClineForegroundService] keeps the "Working" notification up for a task that is already dead; the parked
		 * thread is one of the four [HTTP_MAX_STREAMS] slots, so a few of those wedge MCP too. Bounding the idle closes
		 * the hole: a stall surfaces as a `SocketTimeoutException`, which fails the request loudly (the turn lands on
		 * Retry) instead of hanging. It stays far above the 180 s that once killed idle MCP channels, and an MCP server
		 * quiet for longer than this should be run with keepalives (`--keepalive-ms`), which reset the timer every few
		 * seconds — the same bytes a healthy completion is always sending.
		 */
		private const val HTTP_STREAM_READ_TIMEOUT_MS = 10 * 60_000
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

	/**
	 * The persistent command channel for a phone workspace: one `RUN_COMMAND` task launches a daemon that dials back
	 * to a loopback socket this app holds open for the session, and every command rides that socket instead of paying
	 * for a new Termux task (see [TermuxChannelClient]). Null unless this boot resolved a phone workspace — an SSH
	 * workspace has no daemon here and the field stays null.
	 */
	private var termuxChannel: TermuxChannelClient? = null

	/**
	 * What commands actually go through: the Termux channel above, or this app's own SSH client for the workspace that
	 * was picked.
	 *
	 * Decided once, in [start], from the target the Activity was launched with — a workspace either runs on the phone or
	 * on one saved connection, and nothing changes mid-session. Kept separate from [termuxChannel] because that client
	 * is also the thing the result receiver routes daemon-task replies to; with an SSH workspace there is no such reply
	 * and the field stays null.
	 */
	private var commands: CommandClient? = null

	/**
	 * Fire-and-forget launches — detached jobs and MCP dial-ins — ride this instead of [termuxChannel], for the two
	 * reasons [isFireAndForgetRequest] names: the channel's per-request `timeoutMs` is a real kill, and its
	 * one-command-at-a-time contract would park every later command behind a job that runs for minutes. A dedicated
	 * instance because those requests must never share the channel's queue; null unless this boot resolved a phone
	 * workspace, exactly like [termuxChannel].
	 */
	private var launchClient: TermuxRunCommandClient? = null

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
	 * The same job for a workspace on another machine: one exec channel per server, on the session [commands] already holds
	 * (see [McpSshPipeServer]). Null unless [start] resolved a saved SSH connection for this workspace — the decision that
	 * picks [commands] picks this, so the two can never disagree about which side of the wall a server runs on.
	 *
	 * Volatile because it is written on the main thread in [start] and read from the host thread by the bridge callbacks.
	 */
	@Volatile
	private var mcpSshPipes: McpSshPipeServer? = null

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
	/**
	 * Bounds how often transfer progress becomes a frame: both bulk routes (the SFTP put and the loopback serve)
	 * report from the byte pump, and the page's renderer is the fragile part of this app — it should hear about a
	 * transfer a few times a second, not on every chunk. See [TransferProgressThrottle].
	 */
	private val transferProgressThrottle = TransferProgressThrottle()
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
		// The loopback route's upload direction: the target's curl pulls staged bytes, and the socket's write
		// side is the only place that sees how much landed. Same frame channel as the SFTP route's below.
		transfers.progressListener = { sent, total, fileName -> emitTransferProgress(sent, total, fileName) }
		// A restart for a different workspace must not leave the previous workspace's channel holding a bound port and
		// a daemon that outlives the engine: closing the socket is the whole teardown — the daemon's read loop ends on
		// the EOF, and its trap takes the work dir with it.
		termuxChannel?.dispose()
		termuxChannel = null
		// Launches are tasks of their own rather than a listener, so there is nothing here to close — a job already
		// running is not ours to kill, and it outlives the restart by design. Forgetting the ids only means a late
		// answer (which nobody reads) is dropped instead of delivered into the runtime that is about to be replaced.
		launchClient?.dispose()
		launchClient = null
		val connection = nativeSshTarget(targetJson)
		if (connection == null) {
			// Cleared, not left over: this engine can be started again for a different workspace, and a stale channel
			// server would keep routing an SSH workspace's stdio pipes to a session that no longer exists.
			mcpSshPipes = null
			val channel = TermuxChannelClient(
				context = context,
				onSettle = { id, resultJson, error -> settleCommand(id, resultJson, error) },
				onSettleTransfer = { id, resultJson, error -> settleSftp(id, resultJson, error) },
			)
			termuxChannel = channel
			commands = channel
			// The launch path beside it: `background: true` requests are routed here in `onBeginCommand`, never to
			// the channel — see [launchClient]. Same settle targets, so a launch answers the runtime exactly as a
			// channel command would; it just never occupies the channel's queue or its per-request timeout.
			launchClient = TermuxRunCommandClient(
				context = context,
				postToHostThread = { runnable -> hostHandler.post(runnable) },
				onSettle = { id, resultJson, error -> settleCommand(id, resultJson, error) },
				onSettleTransfer = { id, resultJson, error -> settleSftp(id, resultJson, error) },
			)
			// Bind and launch the daemon now so the first command of the session finds a warm channel. A failure here
			// is not fatal: every command reports why the daemon never arrived, and the channel relaunches on demand.
			channel.open()
			Log.i(TAG, "commands run on this phone through the persistent Termux command channel")
		} else {
			sshConnectionId = connection.id
			// A server on this workspace cannot dial a loopback port on the phone, so the pipe is reversed: the app opens an
			// exec channel and the channel *is* the server's stdin/stdout. Same decision that picked [commands] above.
			mcpSshPipes = McpSshPipeServer(
				destination = NativeSsh.describe(connection),
				channelOpener = { command, onStdout, onStderr ->
					NativeSsh.openStdioChannel(context, connection, command, onStdout, onStderr)
				},
			)
			commands = NativeSshCommandClient(
				context = context,
				connection = connection,
				onSettle = { id, resultJson, error -> settleCommand(id, resultJson, error) },
				onSettleTransfer = { id, resultJson, error -> settleSftp(id, resultJson, error) },
				onTransferProgress = { sent, total, fileName -> emitTransferProgress(sent, total, fileName) },
			)
			Log.i(TAG, "commands run on ${NativeSsh.describe(connection)} through the in-app ssh client (no Termux)")
		}
		hostHandler.post { bootstrap(seedJson, targetJson) }
	}

	/**
	 * One transfer-progress sample toward the page, as a `cline_transfer_progress` frame.
	 *
	 * The shape is what the page's attachment UI matches a running upload against (`totalBytes` picks the file out
	 * of the in-flight ones, `bytesSent` moves its percentage). `type` is written first on purpose: `MainActivity`
	 * peeks at the frame's prefix to decide whether a frame produced while no page is ready can be dropped —
	 * progress is the one frame kind whose value is entirely in being current.
	 */
	private fun emitTransferProgress(sentBytes: Long, totalBytes: Long, fileName: String? = null) {
		if (!transferProgressThrottle.shouldEmit(sentBytes, totalBytes)) {
			return
		}
		val obj = JSONObject()
			.put("type", "cline_transfer_progress")
			.put("bytesSent", sentBytes)
			.put("totalBytes", totalBytes)
		if (fileName != null) {
			// The name is what lets the page point a bar at the tap that started this, instead of matching by a
			// size the way the upload list does. Upload samples stay nameless and keep matching the old way.
			obj.put("fileName", fileName)
		}
		val frame = obj.toString()
		frameSink?.let { sink -> mainHandler.post { sink(frame) } }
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
			// The same two seams for a channel on an SSH workspace — the host cannot tell the difference, and neither can
			// `exec/pipe.ts`: both answer non-empty until their server is up, so the queue drains the same way.
			mcpSshPipes?.sink = { id, base64 -> settleOnHostThread("__clineMcpPipeData", id, base64, null) }
			mcpSshPipes?.closer = { id, reason -> settleOnHostThread("__clineMcpPipeClosed", id, reason, null) }
			// The redirect a browser posted to our loopback port goes back into JS the same way: on the host thread, because
			// the accept happens on Kotlin's own socket thread and an evaluate must not race the command queue.
			mcpOAuth.deliver = { id, payloadJson -> settleOnHostThread("__clineSettleMcpOAuth", id, payloadJson, null) }

			val bridge = ClineNativeBridge(
				onFrame = { json -> frameSink?.let { sink -> mainHandler.post { sink(json) } } },
				onLog = { level, message -> logToLogcat(level, message) },
				onBeginCommand = { id, requestJson ->
					val client = commands
					val launches = launchClient
					if (client == null) {
						settleCommand(id, null, "no execution target is configured")
					} else if (launches != null && client is TermuxChannelClient && isFireAndForgetRequest(requestJson)) {
						// A launch must not ride the serialized channel: its answer is never read, the channel would kill
						// it on the request's own `timeoutMs` budget, and every command behind it would wait that budget
						// out too. Its own `RUN_COMMAND` task is the shape that was measured to carry a job past the call.
						launches.beginCommand(id, requestJson)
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
				onBeginAttachmentStream = { sessionId, fileName, mime, totalBytes -> beginAttachmentStream(sessionId, fileName, mime, totalBytes) },
				onReceiveAttachmentSink = { destPath -> receiveAttachmentSink(destPath) },
				onPushAttachmentChunk = { sessionId, dataBase64 -> pushAttachmentChunk(sessionId, dataBase64) },
				onEndAttachmentStream = { sessionId -> endAttachmentStream(sessionId) },
				onAbortAttachmentStream = { sessionId -> abortAttachmentStream(sessionId) },
				onCopyText = { text -> copyToClipboard(text) },
				onTurnState = { phase, notify -> onTurnPhase(phase, notify) },
				onRunCommandSync = { requestJson -> runCommandSync(requestJson) },
				onStageBytes = { name, dataBase64 -> transfers.stage(name, dataBase64) },
				onStageTransferFile = { name, filePath -> transfers.stageFile(name, filePath) },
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
				// stdio MCP: which side of the wall a server runs on was decided once, when [start] resolved this
				// workspace's connection — the same decision that picked [commands]. A loopback workspace binds a socket the
				// target dials into ([McpPipeServer]); an SSH workspace runs the server on the far side over a channel of the
				// session we already hold ([McpSshPipeServer]), because nothing out there can dial the phone. The request JSON
				// carries the command line for the second and is ignored by the first, which generates its own port and token.
				onOpenMcpPipe = { id, requestJson ->
					val remote = mcpSshPipes
					if (remote != null) remote.open(id, requestJson) else mcpPipes.open(id)
				},
				onWriteMcpPipe = { id, base64 ->
					val remote = mcpSshPipes
					if (remote != null) remote.write(id, base64) else mcpPipes.write(id, base64)
				},
				onCloseMcpPipe = { id ->
					val remote = mcpSshPipes
					if (remote != null) remote.close(id) else mcpPipes.close(id)
				},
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
				// Where a stdio MCP server runs, decided here rather than re-derived in JS: "ssh" exactly when
				// [start] resolved a saved connection for this workspace. `exec/pipe.ts` needs to know so it skips the
				// dial-in script — and a second guess over there could disagree with this one about which side of the
				// wall a server is on, which is the one mistake that produces a server nobody can reach.
				.put("stdioTransport", if (mcpSshPipes != null) "ssh" else "loopback")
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

	/**
	 * Ask the host to re-emit the whole state snapshot to the page — the repair a resume needs when
	 * [EarlyFrameQueue] had to evict frames while the page was hidden.
	 *
	 * State snapshots carry transcript *deltas* now (`SnapshotEmitter` in `host-state.ts`), so a frame
	 * that never reached the page is a row change nothing will resend: the transcript would keep a
	 * stale tool row or a missing paragraph for the rest of the conversation. One whole snapshot,
	 * arriving after the replayed queue, converges the page on what the store holds. Runs like every
	 * evaluation — posted to the host thread — and its frames leave through the normal bridge path,
	 * so ordering against in-flight frames is the usual one.
	 *
	 * [afterResync] runs on the main thread once the resync script has run on the host thread — i.e.
	 * after the whole snapshot's frame is already queued for the WebView. A resume that replays its
	 * hidden-period queue has to hand [afterResync] over instead of flushing right after dispatching
	 * the resync: the dispatch is a hop to the host thread, and queueing the replay first lets every
	 * stale frame outvote the repair with a full re-render (the device backlog of 2026-12-24
	 * 13:36:51: flush .461, resync frame .504). [null] keeps the fire-and-forget shape.
	 */
	fun resyncStateToPage(afterResync: (() -> Unit)? = null) {
		val script =
			"if (globalThis.__clineHost && typeof globalThis.__clineHost.resync === 'function') { globalThis.__clineHost.resync(); }"
		if (afterResync == null) {
			postScript(script)
			return
		}
		hostHandler.post {
			val current = runtime
			if (current == null) {
				Handler(Looper.getMainLooper()).post(afterResync)
				return@post
			}
			try {
				evaluate(current, script)
			} catch (error: Exception) {
				Log.w(TAG, "resyncStateToPage failed on the host thread; running the follow-up anyway", error)
			} finally {
				// The resync emits synchronously inside the script, so its frame's main-thread runnable
				// is queued by now; posting the follow-up after it keeps every replayed frame behind it.
				Handler(Looper.getMainLooper()).post(afterResync)
			}
		}
	}

	/**
	 * The resume repair's stronger tier: ask the host to settle the reseed this resume started — the
	 * store is a cache of the runtime's session file, and a turn that settled while the page was
	 * hidden can leave the cache behind — and then raise the transcript fence, so the page replaces
	 * its replica with exactly what the store holds. That is what reopening a task does, minus the
	 * reload: the emitter ships the whole transcript when the epoch moves, and the page's reducer
	 * replaces on a new epoch. [resyncStateToPage]'s merge resync can only add rows; this one
	 * converges content too, and is what [MainActivity.verifyPageCaughtUp] reaches for before it
	 * falls back to rebuilding the page.
	 */
	fun hardResyncStateToPage() {
		postScript(
			"if (globalThis.__clineHost && typeof globalThis.__clineHost.hardResync === 'function') { globalThis.__clineHost.hardResync(); }",
		)
	}

	/**
	 * The store's live transcript row count, read synchronously on the host thread.
	 * [MainActivity.verifyPageCaughtUp] compares the page's replica against this: a repair frame that
	 * never reached the page leaves the page's own last-snapshot count equal to its replica, and a
	 * check that trusts that equality answers "current" over a stale screen. Must be called off the
	 * host thread — it hops to it — and off the main thread, which the resume verify's executor is.
	 */
	fun storeTranscriptRowCount(): Int =
		readHostSync(
			"globalThis.__clineHost && typeof globalThis.__clineHost.storeRowCount === 'function' ? globalThis.__clineHost.storeRowCount() : -1",
			-1,
		) { it.toIntOrNull() ?: -1 }

	/** Why the last resume reseed answered what it answered; "" when unavailable. Off the host thread only. */
	fun lastReseedVerdict(): String =
		readHostSync(
			"globalThis.__clineHost && typeof globalThis.__clineHost.lastReseedVerdict === 'function' ? globalThis.__clineHost.lastReseedVerdict() : ''",
			"",
		) { it }

	/**
	 * Run [script] on the host thread and hand its string result back. The latch keeps a background
	 * caller from touching the runtime directly; the timeout keeps a wedged host from parking that
	 * caller forever — [fallback] answers as "unknown" and the caller degrades to the check it had
	 * before this existed.
	 */
	private fun <T> readHostSync(script: String, fallback: T, convert: (String) -> T): T {
		val current = runtime ?: return fallback
		var value = fallback
		val done = CountDownLatch(1)
		hostHandler.post {
			try {
				value = convert(current.getExecutor(script).executeString())
			} catch (error: Exception) {
				Log.w(TAG, "synchronous host read failed", error)
			} finally {
				done.countDown()
			}
		}
		try {
			// Two seconds: the read is one property fetch in the isolate; anything slower means the
			// host thread is wedged, and waiting longer only stalls the caller's repair decision.
			done.await(2_000, TimeUnit.MILLISECONDS)
		} catch (interrupted: InterruptedException) {
			Thread.currentThread().interrupt()
		}
		return value
	}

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
				// A stream is idle by design between chunks/messages, so it gets a far longer idle bound than an ordinary
				// response — but still a finite one, so a half-open socket fails the turn loudly instead of parking its
				// reader (and its "Working" notification) forever. See HTTP_STREAM_READ_TIMEOUT_MS.
				opened.readTimeout = if (longLived) HTTP_STREAM_READ_TIMEOUT_MS else HTTP_READ_TIMEOUT_MS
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

	/** Answer a command promise. Exactly one of [resultJson] / [error] is meaningful. */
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

	/** The adb-driven debug machinery, kept out of this file; see [DebugProbes]. */
	private val probes = DebugProbes(hostHandler, { runtime }, ::evaluate)

	/**
	 * Debug-only: poke the host runtime and log what comes back. Which probes exist and what each one
	 * answers is [DebugProbes]' business; the engine supplies the thread they run on, the runtime
	 * they run against, and the one way to evaluate in it.
	 */
	fun debugProbe(name: String) {
		probes.run(name)
	}

	private fun routeResult(requestId: String, bundle: Bundle?) {
		// Only the daemon task of the persistent channel reports here; the screens' one-shot tasks fan out to
		// TermuxRunCommandClient.routeToScreenClients next door. An id nobody owns is somebody's task finishing late,
		// which is not this engine's business — hence a quiet log rather than a warning.
		if (termuxChannel?.onDaemonResult(requestId, bundle) != true) {
			Log.d(TAG, "result for $requestId was not this engine's command daemon")
		}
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
		// For a phone workspace the command client *is* the channel client, so the line above already closed the
		// listener and ended the daemon; the field goes with it so a disposed channel cannot be mistaken for a live one.
		termuxChannel = null
		// Launches hold no listener — a running job is a Termux task that outlives the engine by design — so this only
		// forgets the ids, which drops a late answer nobody would read instead of delivering it into a runtime that is
		// going away.
		launchClient?.dispose()
		launchClient = null
		// Nobody is left to fetch what is staged, and a listener outliving its engine would hold a port and whatever
		// bytes a slot still carried. The target's curl is long gone: its command ended when the runtime did.
		transfers.stop()
		// Every stdio MCP server is killed by its socket closing, so this is the whole teardown — and it must happen, or a
		// relaunched host finds listeners it never opened holding ports.
		mcpPipes.shutdown()
		// Channels first, before the session goes: a server on another machine is killed by its channel closing, exactly as
		// a local one is by its socket, and `NativeSsh.close` below would otherwise take the session out from under them.
		mcpSshPipes?.shutdown()
		mcpSshPipes = null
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

	/* ------------------------------------------------- streamed attachment sessions */

	/**
	 * One tapped attachment: the file its copy lands in, its MIME type, the name the page tapped it under, and the
	 * total size the page knows up front (an image's decoded length; zero when only the wire will ever tell).
	 */
	private class AttachmentSession(val file: File, val mime: String, val fileName: String, val totalBytes: Long)

	private val attachmentSessions = ConcurrentHashMap<String, AttachmentSession>()

	/**
	 * Opens a session for one tapped attachment and answers with JSON `{dest}`: the phone path its copy will live at.
	 *
	 * That path is the contract every direction obeys — a loopback sink streams into it, an sftp fetch streams into
	 * it, image chunks are appended to it — so no tap ever holds a whole file in memory, and no ceiling sits between
	 * a tap and a viewer.
	 */
	private fun beginAttachmentStream(sessionId: String, fileName: String, mime: String, totalBytes: Long): String {
		val safeName = File(fileName).name
		if (safeName.isBlank() || safeName != fileName) {
			return errorJson("refusing to store an attachment named \"$fileName\"")
		}
		if (mime.isBlank()) {
			return errorJson("refusing to open $safeName without a MIME type")
		}
		return try {
			val dir = File(context.filesDir, "cline-attachments").apply { mkdirs() }
			// A tap leaves a copy behind the way any viewer's cache does; a week is long enough to open twice.
			val cutoff = System.currentTimeMillis() - 7L * 24 * 60 * 60 * 1000
			dir.listFiles()?.forEach { old -> if (old.lastModified() < cutoff) old.delete() }
			val target = File(dir, safeName)
			target.writeBytes(ByteArray(0))
			attachmentSessions[sessionId] = AttachmentSession(target, mime, safeName, totalBytes)
			JSONObject().put("dest", target.absolutePath).toString()
		} catch (error: Exception) {
			Log.w(TAG, "could not open an attachment session for $safeName: ${error.message}")
			errorJson("could not store $safeName: ${error.message ?: error.javaClass.simpleName}")
		}
	}

	/** A slot whose pushed body streams into a session's file instead of into memory. JSON `{slot,url}` or `{error}`. */
	private fun receiveAttachmentSink(destPath: String): String {
		// The slot carries the tapped file's name so its progress frames can be pointed at the tap; the session
		// that opened the file knows it, keyed by the very path about to be sinked to. The slot token is unique
		// per sink so two taps in flight never answer each other's PUT.
		val session = attachmentSessions.values.firstOrNull { it.file.absolutePath == destPath }
		return transfers.openSink("attachment-${System.nanoTime()}", destPath, session?.fileName)
	}

	/** Appends one base64 chunk to a session's file. Chunks are cut on 4-char boundaries, so each decodes alone. */
	private fun pushAttachmentChunk(sessionId: String, dataBase64: String): String {
		val session = attachmentSessions[sessionId] ?: return errorJson("no attachment session $sessionId is open")
		return try {
			FileOutputStream(session.file, true).use { it.write(Base64.decode(dataBase64, Base64.DEFAULT)) }
			// The page already holds the whole image and is handing it over in chunks, so progress is known
			// here: bytes landed against the total it announced. The throttle frames it at a human rate.
			if (session.totalBytes > 0L) {
				emitTransferProgress(session.file.length(), session.totalBytes, session.fileName)
			}
			""
		} catch (error: Exception) {
			Log.w(TAG, "could not store a chunk of ${session.file.name}: ${error.message}")
			"Could not store ${session.file.name}: ${error.message ?: error.javaClass.simpleName}"
		}
	}

	/**
	 * Closes a session and hands its file to Android's default app for its type: `ACTION_VIEW` through a [FileProvider]
	 * content URI, because a `file://` URI crosses process boundaries nowhere since N, and a viewer app needs a grant
	 * either way. Returns "" when a viewer took it, and the sentence to show when nothing did.
	 */
	private fun endAttachmentStream(sessionId: String): String {
		val session = attachmentSessions.remove(sessionId) ?: return ""
		// 100% is the frame the page reads as "done" — the viewer is about to take the screen anyway.
		emitTransferProgress(session.file.length(), session.file.length(), session.fileName)
		val intent =
			Intent(Intent.ACTION_VIEW)
				.setDataAndType(
					FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", session.file),
					session.mime,
				)
				.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
		return try {
			mainHandler.post { context.startActivity(intent) }
			""
		} catch (error: Exception) {
			Log.w(TAG, "nothing on this device can open ${session.file.name}: ${error.message}")
			"Could not open ${session.file.name}: ${error.message ?: error.javaClass.simpleName}"
		}
	}

	/** Drops a session and the partial file it was writing. Idempotent: aborting a session that never opened is fine. */
	private fun abortAttachmentStream(sessionId: String): String {
		val session = attachmentSessions.remove(sessionId)
		if (session != null) {
			// Clear the bar the way a finish does: the partial size as both counts. A session that died before
			// its first byte answers (0,0), which the throttle drops — that bar expires on the page's idle guard.
			emitTransferProgress(session.file.length(), session.file.length(), session.fileName)
			runCatching { session.file.delete() }
		}
		return ""
	}

	/** The `{error}` half of what sessions answer with, in the same JSON shape success answers with. */
	private fun errorJson(message: String): String = JSONObject().put("error", message).toString()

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
