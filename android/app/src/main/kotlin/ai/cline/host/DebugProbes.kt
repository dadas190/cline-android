package ai.cline.host

import android.os.Handler
import android.util.Log
import com.caoccao.javet.interop.V8Runtime
import org.json.JSONObject

/**
 * The `adb shell am start --es cline_host_probe <name>` machinery: named probes that poke the Javet host runtime and
 * log what comes back, for verifying a session with no keyboard and no settings screen.
 *
 * Kept apart from [ClineHostEngine] because the two change for unrelated reasons: the engine owns the runtime and the
 * thread (and must stay readable as "what runs the host"), while this file is a growing list of questions a developer
 * asked of a device and could not ask any other way — whether a turn reaches the provider, whether the timer queue
 * drains, whether a large file survives the chunked write path. None of it is reachable from the UI, and none of it
 * belongs in the boot path's file.
 *
 * Everything here runs on the engine's host thread, posted, exactly like every other evaluation: a probe that entered
 * V8 from the caller would race the queue carrying webview frames. Probes answer through Logcat under the engine's own
 * tag, so `logcat -s ClineHost` remains the one place to look.
 */
internal class DebugProbes(
	private val hostHandler: Handler,
	/** The runtime the probes run against, or null once [ClineHostEngine.dispose] has closed it. */
	private val runtime: () -> V8Runtime?,
	/** The engine's evaluate: executor plus the microtask checkpoint Javet needs after every script. */
	private val evaluate: (V8Runtime, String) -> Unit,
) {

	/**
	 * Debug-only: poke the host runtime and log what comes back. `state` reports whether `startHost()`
	 * ever settled (if it did not, every WebView frame is still sitting in boot.js's buffer, which is
	 * exactly the blank-screen symptom); `microtask` checks that promise continuations run at all —
	 * Javet only drains them if the runtime is being pumped, and a Node runtime that never drains them
	 * looks alive while nothing async ever completes.
	 */
	fun run(name: String) {
		Log.i(TAG, "host probe '$name' queued to the host thread")
		hostHandler.post {
			Log.i(TAG, "host probe '$name' running on the host thread")
			val current = runtime() ?: return@post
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
				// kernel's argv ceiling all live outside this process, so no unit test proves this — only a device can.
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
							val still = runtime() ?: return@postDelayed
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
							val still = runtime() ?: return@postDelayed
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
							val still = runtime() ?: return@postDelayed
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
								val still = runtime() ?: return@postDelayed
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
								val still = runtime() ?: return@postDelayed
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
								val still = runtime() ?: return@postDelayed
								Log.i(TAG, "probe rules at +${delayMs}ms -> ${still.getExecutor("String(globalThis.__clineRules)").executeString()}")
							}, delayMs)
						}
					}
					// The synchronous half of the workspace bridge: do `existsSync` / `readFileSync` reach the target, and what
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
								val still = runtime() ?: return@postDelayed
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
	 * adb stops at the first tool and the thing worth verifying — does the executor reach the target, what does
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
				val still = runtime() ?: return@postDelayed
				try {
					Log.i(TAG, "frames at +${delayMs}ms -> ${still.getExecutor("globalThis.__clineRecentFrames(4)").executeString()}")
				} catch (error: Exception) {
					Log.w(TAG, "frame dump at +${delayMs}ms failed", error)
				}
			}, delayMs)
		}
	}

	private companion object {
		/** The engine's tag on purpose: probes and boot diagnostics are read from one logcat filter. */
		const val TAG = "ClineHost"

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
	}
}
