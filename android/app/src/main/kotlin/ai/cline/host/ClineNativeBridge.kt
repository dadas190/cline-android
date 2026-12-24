package ai.cline.host

import com.caoccao.javet.interop.V8Runtime
import com.caoccao.javet.interop.callback.IJavetDirectCallable
import com.caoccao.javet.interop.callback.JavetCallbackContext
import com.caoccao.javet.interop.callback.JavetCallbackType
import com.caoccao.javet.values.V8Value
import com.caoccao.javet.values.primitive.V8ValueBoolean
import com.caoccao.javet.values.primitive.V8ValueString

/**
 * The JS-visible half of the V8 &lt;-&gt; JVM boundary, bound onto `globalThis.ClineNative` by
 * [ClineHostEngine].
 *
 * Eighteen methods, all strings in; thirteen return Unit. [runCommandSync] and the four transfer slot calls are the
 * exception and return a string, because their callers are `node:fs`'s synchronous API and the bulk file path, and
 * neither can await anything.
 * Nothing returns a Java object and nothing takes one:
 * Javet can marshal richer types, but every payload here is JSON text already, and keeping the
 * surface primitive means the JS side never depends on how a proxy resolves a method or when a
 * handle gets collected. Command results go back through `globalThis.__clineSettleCommand` (see
 * assets/host/boot.js) so that JS — not Java — owns the promise the agent awaits.
 *
 * [runCommandSync] is the one call that answers inside the callback, blocking the host thread until Termux replies.
 * That is only safe because of how this engine is threaded: a command result arrives on the **main** thread (the
 * PendingIntent receiver) and the watchdog runs there too, while every script evaluation — webview frames, inbound RPC,
 * HTTP chunks, timer ticks — is *posted* to the host thread instead of run from it. So nothing tries to enter V8 while
 * this callback holds it. The wait is bounded and short for that same reason: a Termux that never answers must not be
 * able to stall the queue that carries the UI. Reads only, and only small ones — see `installWorkspaceFsReader`.
 */
class ClineNativeBridge(
	private val onFrame: (String) -> Unit,
	private val onLog: (level: String, message: String) -> Unit,
	private val onBeginCommand: (id: String, requestJson: String) -> Unit,
	private val onStarted: (statusJson: String) -> Unit,
	private val onRequestHttp: (id: String, requestJson: String) -> Unit,
	private val onCancelHttp: (id: String) -> Unit,
	private val onPauseHttp: (id: String) -> Unit,
	private val onResumeHttp: (id: String) -> Unit,
	/**
	 * Opens a link outside the app. The reused webview has a lot of these — onboarding's action cards, a file path in
	 * a tool row, the account card's usage link — and the host runtime has no browser to open one with, so the ask
	 * crosses here.
	 */
	private val onOpenUrl: (url: String) -> Unit,
	/**
	 * Opens a session for one tapped attachment: the file its copy will land in, and the MIME type its viewer is
	 * opened with. [totalBytes] is what the page knows up front (an image's decoded length; 0 when only the wire
	 * will tell), used to frame progress. Answers JSON `{dest}` — the phone path every transfer direction streams
	 * into — or `{error}`.
	 */
	private val onBeginAttachmentStream: (sessionId: String, fileName: String, mime: String, totalBytes: Long) -> String,
	/** Opens a loopback slot whose pushed body streams into a session's file instead of into memory. */
	private val onReceiveAttachmentSink: (destPath: String) -> String,
	/** Appends one base64 chunk to a session's file. Chunks arrive cut on 4-char boundaries so each decodes alone. */
	private val onPushAttachmentChunk: (sessionId: String, dataBase64: String) -> String,
	/**
	 * Closes a session and hands its file to Android's default app for its type. Returns the sentence to show when
	 * no viewer took it, and "" when one did.
	 */
	private val onEndAttachmentStream: (sessionId: String) -> String,
	/** Drops a session and the partial file it was writing. Aborting a session that never opened is fine. */
	private val onAbortAttachmentStream: (sessionId: String) -> String,
	/** Puts text on the device clipboard, for the copy button on a response or a code block. */
	private val onCopyText: (text: String) -> Unit,
	/**
	 * A turn-phase change from the host (`TurnTracker.onPhase` in `agent/turn-tracker.ts`). This is the only signal the
	 * app has that work is running with nobody looking at it, and [ClineForegroundService] is what acts on it.
	 *
	 * `notify` is Cline's own alert preference (`AutoApprovalSettings.enableNotifications`): keeping a turn alive is not
	 * consent to interrupt the user about it, so the heads-up obeys it while the ongoing notification does not.
	 */
	private val onTurnState: (phase: String, notify: Boolean) -> Unit,
	private val onRunCommandSync: (requestJson: String) -> String,
	/**
	 * Bulk file transfer. A file moves as base64 through the command channel otherwise — one `RUN_COMMAND` per 72 KiB,
	 * so an 8 MB attachment was over a hundred round trips of visible nothing. These four calls hand bytes to
	 * [LoopbackTransferServer] and read them back; the target's own `curl` does the moving in one command.
	 *
	 * All four answer inside the callback, like [onRunCommandSync], and none of them touches the network: registering a
	 * slot and reading bytes that already arrived are local work, so the host thread is never parked on a socket here.
	 */
	private val onStageBytes: (name: String, dataBase64: String) -> String,
	/**
	 * Registers a file already on the phone for the target to fetch by streaming it from disk — the chunked-upload
	 * move leg. Same `{slot,url,sizeBytes}` answer as [onStageBytes], but no base64 and no buffer, so a 100 MB temp
	 * file costs the same memory as a 1 MB one.
	 */
	private val onStageTransferFile: (name: String, filePath: String) -> String,
	private val onOpenSlot: (name: String) -> String,
	private val onTakeSlotText: (slot: String) -> String,
	private val onTakeSlotBase64: (slot: String) -> String,
	private val onDropSlot: (slot: String) -> Unit,
	/**
	 * An SFTP transfer for a workspace on another machine, which no loopback slot can reach.
	 *
	 * Unlike the slot calls this one answers **later**: boot.js awaits `__clineSettleSftp`, because an ssh hop to a remote
	 * host takes seconds and parking the host thread that long would stall the queue carrying webview frames (see
	 * [ClineHostEngine.settleSftp]). Nothing returns here but the fact that it was accepted.
	 */
	private val onBeginSftp: (id: String, requestJson: String) -> Unit,
	/**
	 * The three halves of a stdio MCP pipe, backed by [McpPipeServer] on a loopback workspace and [McpSshPipeServer] on an
	 * SSH one — the engine routes on which it resolved in `start()`, so JS only ever sees one pair of names.
	 *
	 * `openMcpPipe` answers **inside** the callback, because JS needs the answer to build the launch: for a loopback pipe
	 * that is the port and token, which ride into the command that dials in. For an SSH pipe the answer is only the fact
	 * that a channel is being opened — opening one is a TCP connection and a key exchange, so it happens on a worker and a
	 * server that never arrives is reported through `__clineMcpPipeClosed`, the same seam a dial-in that never arrives uses.
	 * Bytes flow the other way on `__clineMcpPipeData` / `__clineMcpPipeClosed`, like a command result, because the server
	 * may not connect at all.
	 */
	private val onOpenMcpPipe: (id: String, requestJson: String) -> String,
	private val onWriteMcpPipe: (id: String, base64: String) -> String,
	private val onCloseMcpPipe: (id: String) -> Unit,
	/**
	 * The loopback listener for one MCP OAuth redirect, backed by [McpOAuthListener].
	 *
	 * `openMcpOAuthListener` answers **inside** the callback — binding a socket is instant, and JS needs the port to build the
	 * redirect URI before it opens the browser. The redirect itself arrives later on `__clineSettleMcpOAuth`, because the
	 * person signing in may take minutes in Chrome and this queue also carries webview frames.
	 */
	private val onOpenMcpOAuthListener: (id: String, requestJson: String) -> String,
	private val onCloseMcpOAuthListener: (id: String) -> Unit,
	/** This bridge's own runtime: a result-returning callback has to build its return value with it. */
	private val runtimeProvider: () -> V8Runtime?,
) : IJavetDirectCallable {

	private var callbackContexts: Array<JavetCallbackContext>? = null

	/** A string-returning callback, factored out because five of them differ only in name and handler. */
	private fun stringResult(name: String, handler: (Array<V8Value>) -> String): JavetCallbackContext =
		JavetCallbackContext(
			name,
			this,
			JavetCallbackType.DirectCallNoThisAndResult,
			IJavetDirectCallable.NoThisAndResult<Exception> { args ->
				val runtime = runtimeProvider()
					?: throw IllegalStateException("$name has no runtime to answer with")
				V8ValueString(runtime, handler(args))
			},
		)


	override fun getCallbackContexts(): Array<JavetCallbackContext> {
		callbackContexts?.let { return it }
		val contexts = arrayOf(
			JavetCallbackContext(
				"postToWebView",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onFrame(args.stringAt(0)) },
			),
			JavetCallbackContext(
				"log",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args ->
					onLog(args.stringAt(0), args.stringAt(1))
				},
			),
			JavetCallbackContext(
				"beginCommand",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args ->
					onBeginCommand(args.stringAt(0), args.stringAt(1))
				},
			),
			JavetCallbackContext(
				"onStarted",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onStarted(args.stringAt(0)) },
			),
			// The runtime cannot do its own socket I/O (see ClineHostEngine.beginHttpRequest), so provider
			// HTTP goes through these: JS starts a request by id and Kotlin answers with __clineHttp* calls.
			JavetCallbackContext(
				"requestHttp",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args ->
					onRequestHttp(args.stringAt(0), args.stringAt(1))
				},
			),
			JavetCallbackContext(
				"cancelHttp",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onCancelHttp(args.stringAt(0)) },
			),
			// Backpressure: JS asks for no more chunks while its queue is deep. Without these the read loop
			// would post unbounded scripts onto the host thread and buffer whole responses in memory.
			JavetCallbackContext(
				"pauseHttp",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onPauseHttp(args.stringAt(0)) },
			),
			JavetCallbackContext(
				"resumeHttp",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onResumeHttp(args.stringAt(0)) },
			),
			// The two things only the app can do: leave the app (a link) and talk to the system clipboard. Both are
			// fire-and-forget — the RPC that asked has already answered, and there is no useful thing to report back.
			JavetCallbackContext(
				"openUrl",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onOpenUrl(args.stringAt(0)) },
			),
			// A tapped attachment, streamed: JS opens a session — which answers with the phone path the copy will
			// live at — then either pushes base64 chunks or lets a transfer land on disk, and closes the session,
			// which is what raises Android's default app for the type. Each call answers "" or the sentence to show;
			// `begin` and `sink` answer JSON.
			stringResult("beginAttachmentStream") { args ->
				onBeginAttachmentStream(args.stringAt(0), args.stringAt(1), args.stringAt(2), args.stringAt(3).toLongOrNull() ?: 0L)
			},
			stringResult("receiveAttachmentSink") { args -> onReceiveAttachmentSink(args.stringAt(0)) },
			stringResult("pushAttachmentChunk") { args -> onPushAttachmentChunk(args.stringAt(0), args.stringAt(1)) },
			stringResult("endAttachmentStream") { args -> onEndAttachmentStream(args.stringAt(0)) },
			stringResult("abortAttachmentStream") { args -> onAbortAttachmentStream(args.stringAt(0)) },
			JavetCallbackContext(
				"copyText",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onCopyText(args.stringAt(0)) },
			),
			// The turn phase, which is what decides whether the app keeps a foreground service and a wake lock while the
			// user is not looking. A string like everything else on this boundary; [ClineForegroundService] interprets it.
			JavetCallbackContext(
				"onTurnState",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onTurnState(args.stringAt(0), args.booleanAt(1)) },
			),
			// The synchronous half of the command channel. `node:fs`'s sync API has nothing to await, so the SDK's
			// workspace checks (`existsSync`, `readFileSync`, `readdirSync`) get their answer before this returns.
			// Reads only, bounded wait — see the class comment and `ClineHostEngine.runCommandSync`.
			stringResult("runCommandSync") { args -> onRunCommandSync(args.stringAt(0)) },
			// Bulk transfer. `stageBytes`/`openSlot` answer with `{slot,url,sizeBytes}` (or `{error}`) for the target's
			// curl to dial; `takeSlot*` hand back whatever it pushed once its command returns; `dropSlot` retires the
			// token early when the turn is abandoned. Names here must match boot.js's `transfer` option exactly.
			stringResult("stageBytes") { args -> onStageBytes(args.stringAt(0), args.stringAt(1)) },
			stringResult("stageTransferFile") { args -> onStageTransferFile(args.stringAt(0), args.stringAt(1)) },
			stringResult("openSlot") { args -> onOpenSlot(args.stringAt(0)) },
			stringResult("takeSlotText") { args -> onTakeSlotText(args.stringAt(0)) },
			stringResult("takeSlotBase64") { args -> onTakeSlotBase64(args.stringAt(0)) },
			JavetCallbackContext(
				"dropSlot",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onDropSlot(args.stringAt(0)) },
			),
			// SFTP for a remote workspace: `{op, path, maxBytes?, dataBase64?}` in, settled later as
			// `__clineSettleSftp(id, json, error)`. The name must match boot.js exactly — an unbound one is `undefined`
			// there, which the host reads as "no sftp client" and quietly goes back to chunking.
			JavetCallbackContext(
				"beginSftp",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args ->
					onBeginSftp(args.stringAt(0), args.stringAt(1))
				},
			),
			// stdio MCP pipes. The names must match `exec/pipe.ts` exactly: an unbound one reads as "this app cannot
			// start a local server", which is what the panel says rather than what is wrong.
			stringResult("openMcpPipe") { args -> onOpenMcpPipe(args.stringAt(0), args.stringAt(1)) },
			stringResult("writeMcpPipe") { args -> onWriteMcpPipe(args.stringAt(0), args.stringAt(1)) },
			JavetCallbackContext(
				"closeMcpPipe",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onCloseMcpPipe(args.stringAt(0)) },
			),
			// The loopback listener for an MCP sign-in. Names must match `mcp/oauth-listener.ts` exactly: an unbound
			// `openMcpOAuthListener` reads as "this app cannot receive a sign-in", which is a real answer but not the interesting
			// one — and an unbound `__clineSettleMcpOAuth` would leave a flow waiting out its five-minute timeout on a redirect
			// that Kotlin already received and answered.
			stringResult("openMcpOAuthListener") { args -> onOpenMcpOAuthListener(args.stringAt(0), args.stringAt(1)) },
			JavetCallbackContext(
				"closeMcpOAuthListener",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onCloseMcpOAuthListener(args.stringAt(0)) },
			),
		)
		callbackContexts = contexts
		return contexts
	}

	override fun setV8Runtime(v8Runtime: V8Runtime) {
		// Deliberately not held. [runtimeProvider] reads the engine's own reference, which goes null when the runtime is
		// closed — so a late `runCommandSync` fails loudly instead of writing into a dead isolate.
	}
}

/**
 * Javet passes primitives as [V8ValueString]; anything else is stringified rather than thrown at,
 * because a frame that arrives as something unexpected is still text-shaped to the JS side.
 */
private fun Array<V8Value>.stringAt(index: Int): String = when (val value = getOrNull(index)) {
	is V8ValueString -> value.value ?: ""
	null -> ""
	else -> value.toString()
}

/**
 * The boolean half of the same boundary. A missing argument defaults to `true`: every host that predates the flag alerted,
 * so a JS side that has not been rebuilt must not silently become quiet.
 */
private fun Array<V8Value>.booleanAt(index: Int): Boolean = when (val value = getOrNull(index)) {
	is V8ValueBoolean -> value.value ?: true
	null -> true
	else -> value.toString() != "false"
}
