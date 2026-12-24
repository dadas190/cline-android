/*
 * Boot script for the Cline Android host, evaluated inside the Javet Node runtime by
 * ClineHostEngine right after it sets:
 *
 *   globalThis.ClineNative    the Kotlin object bound with IJavetDirectCallable
 *                             (postToWebView, log, beginCommand, onStarted)
 *   globalThis.__clinePaths   {
 *                               bundle:      "/data/.../cline-host.cjs",
 *                               coreBundle:  "/data/.../cline-core.cjs" | null,
 *                               targetJson:  "{...}" | null,
 *                               providerJson:"/data/.../files/host/provider.json" | null,
 *                               homeDir:     "/data/.../files",
 *                               stdioTransport: "loopback" | "ssh"
 *                             }
 *
 * `stdioTransport` is the one field that is a decision rather than a location: the engine writes "ssh" exactly when it
 * resolved a saved connection for this workspace, which is the same condition that decides where every command runs. JS
 * reads it instead of re-deriving it from `targetJson.kind`, so the two sides can never disagree about which machine a
 * stdio MCP server belongs on (see `exec/pipe.ts` and `McpSshPipeServer.kt`).
 *
 * Everything crossing the V8 <-> JVM boundary is a string. Java objects marshalled into JS are a
 * source of subtle breakage (proxies, lifetime, method resolution), and the frames on this boundary
 * are JSON anyway — so Kotlin hands over text and JS parses it. That also means command results
 * never need a Java-created V8ValuePromise: JS owns the promise and Kotlin settles it by calling
 * __clineSettleCommand with a correlation id.
 */
(function () {
	"use strict";

	const native = globalThis.ClineNative;
	if (!native || typeof native.beginCommand !== "function" || typeof native.onStarted !== "function") {
		throw new Error("boot.js: globalThis.ClineNative is missing or incomplete");
	}
	const paths = globalThis.__clinePaths;
	if (!paths || typeof paths.bundle !== "string") {
		throw new Error("boot.js: globalThis.__clinePaths.bundle is missing");
	}

	/* ---------------------------------------------------------------- data directory

	 * The SDK resolves its storage from `$CLINE_DIR`, falling back to `$HOME/.cline`, and it reads both at
	 * module load. Under Javet on Android there is no `HOME`, so libuv falls back to the passwd entry and
	 * home resolves to `/data` — not writable by the app. A session start then dies with
	 * `EACCES: permission denied, mkdir '/data/.cline/data/sessions'`, an error that never mentions the
	 * home directory and looks like a storage bug.
	 *
	 * So point home at the app's private files dir before anything requires the core bundle; the SDK then
	 * uses `<filesDir>/.cline` exactly as it would on a desktop, and sessions, machine-id and provider
	 * settings all land somewhere writable. `CLINE_DIR` is set explicitly because relying on the fallback
	 * means any library that reads it before us wins.
	 */
	if (paths.homeDir && typeof process !== "undefined" && process.env) {
		process.env.HOME = paths.homeDir;
		if (!process.env.CLINE_DIR) {
			process.env.CLINE_DIR = paths.homeDir + "/.cline";
		}
		native.log("info", "[boot] cline data dir " + process.env.CLINE_DIR);
	}

	const hostModule = require(paths.bundle);
	if (typeof hostModule.startHost !== "function") {
		throw new Error("boot.js: " + paths.bundle + " does not export startHost(); rebuild android/host");
	}
	if (typeof hostModule.createTargetTransport !== "function") {
		// Checked here rather than left to the call site below because its absence is not a condition that can be worked
		// around: the fallback path needs it too, so without this the failure surfaces as
		// "createTargetTransport is not a function" from inside bootstrap and no workspace of any kind starts.
		throw new Error("boot.js: " + paths.bundle + " does not export createTargetTransport(); rebuild android/host");
	}

	/* ---------------------------------------------------------------- WebCrypto digest

	 * `crypto.subtle.digest` exists in this isolate and never settles: its completion comes from libuv, which Javet does not
	 * pump. That is what stopped an MCP sign-in dead between server discovery and the browser — no tab, no error, nothing but a
	 * spinner on the row until core's five-minute wait ran out. Install the node:crypto-backed replacement before anything async
	 * can ask for a hash; it only replaces `digest`, so random values and UUIDs stay whatever this runtime already does well. */
	if (typeof hostModule.installWebCryptoShim === "function") {
		native.log("info", "[boot] digest shim: " + hostModule.installWebCryptoShim());
	} else {
		// Not fatal: an app build without it just cannot sign in to a remote MCP server, and everything else still runs. The
		// line is here so that reads as a fact in logcat rather than as another unexplained hang.
		native.log("warn", "[boot] host bundle has no installWebCryptoShim(); an MCP sign-in will hang before it opens a browser");
	}

	/* ---------------------------------------------------------------- workspace transport

	 * The workspace the user picked may live inside a proot distro or on an SSH box, so "run this" and "run this where
	 * the project is" are no longer the same thing. `exec/target-transport.ts` owns that decision once — the tool
	 * backend gets it through `startHost`, and the workspace reader below needs it too because it talks to Termux
	 * directly rather than through a backend.
	 *
	 * `runCommand` itself stays raw on purpose: `termux-open` has to reach the phone even when the project is a
	 * distro or a remote host, so wrapping every command would break opening files. Anything that touches project
	 * paths must go through `runProjectCommand`.
	 */
	function createWorkspaceTransport() {
		const fallBack = function (detail) {
			native.log("warn", "[boot] workspace transport unavailable; falling back to plain Termux: " + String(detail));
			return hostModule.createTargetTransport(null);
		};
		let target = null;
		try {
			target = paths.targetJson ? JSON.parse(paths.targetJson) : null;
		} catch (error) {
			return fallBack(error);
		}
		try {
			return hostModule.createTargetTransport(target);
		} catch (error) {
			// The same bad config makes the host refuse the target (and say so in its own log line); the reader still
			// needs *something* to wrap with, and identity is the honest answer for "we are not inside anything".
			return fallBack(error);
		}
	}

	const workspaceTransport = createWorkspaceTransport();

	/** Run a shell request where the project lives: Termux, its distro, or the configured SSH host. */
	function runProjectCommand(request) {
		return runCommand(workspaceTransport.wrap(request));
	}

	/* ---------------------------------------------------------------- bulk transfer

	 * A file that travels through the command channel travels as base64 inside shell commands: one RUN_COMMAND per
	 * ~72 KiB, strictly sequential, so an 8 MB attachment was over a hundred round trips of visible nothing. The app can
	 * instead hold the bytes on 127.0.0.1 and let the target's own curl take them in one command (LoopbackTransferServer.kt
	 * on one side, exec/transfer.ts on the other). This is the seam between them.
	 *
	 * Every call answers synchronously — registering a slot and reading back bytes that already arrived are local work —
	 * which is what lets the fs shim's synchronous reads use it too. The method names must match the JavetCallbackContext
	 * names in ClineNativeBridge.kt exactly; an absent one means an app build with no listener, and the host keeps
	 * chunking rather than failing. Pinned by test/boot-host-options.test.ts.
	 */
	function parseSlot(json) {
		try {
			const parsed = JSON.parse(json);
			// Kotlin answers `{error}` when it could not stage (bad base64, oversized, or no listener could be bound).
			if (!parsed || parsed.error || !parsed.slot || !parsed.url) return null;
			return parsed;
		} catch (error) {
			return null;
		}
	}

	function createTransferBridge() {
		const names = ["stageBytes", "openSlot", "takeSlotText", "takeSlotBase64", "dropSlot"];
		for (const name of names) {
			if (typeof native[name] !== "function") {
				native.log("warn", "[boot] no transfer listener in this app build (" + name + " absent); large files will chunk through commands");
				return undefined;
			}
		}
		return {
			stage: function (name, dataBase64) {
				return parseSlot(native.stageBytes(name, dataBase64));
			},
			receive: function () {
				return parseSlot(native.openSlot("read"));
			},
			takeText: function (slot) {
				return native.takeSlotText(slot);
			},
			takeBase64: function (slot) {
				return native.takeSlotBase64(slot);
			},
			drop: function (slot) {
				native.dropSlot(slot);
			},
			// Serving a file already on the phone is an optional extra: a build without the callback keeps every
			// other transfer working, and only the chunked upload's move leg says what is missing.
			stageFile:
				typeof native.stageTransferFile === "function"
					? function (name, filePath) {
							return parseSlot(native.stageTransferFile(name, filePath));
						}
					: undefined,
		};
	}

	/* ---------------------------------------------------------------- sftp transfer

	 * A workspace on another machine cannot dial the phone, so loopback slots do not help it; its bytes go over the sftp
	 * subsystem of the ssh session the app already authenticated (`NativeSsh.sftpRead` / `sftpWriteTemp`). The command
	 * channel is text-only and one-shot, so before this a 3 MiB file cost ~42 serialized `ssh exec` round trips there.
	 *
	 * Unlike the loopback bridge these calls are **asynchronous**: a hop across the internet takes seconds, and parking
	 * the host thread that long would stall the queue carrying webview frames. So it follows the command channel's shape —
	 * `native.beginSftp(id, json)` out, `__clineSettleSftp(id, json, error)` back — with a promise owned by this side.
	 * The names must match `ClineNativeBridge.kt` exactly; an absent one means an app build with no sftp client, and the
	 * host keeps chunking rather than failing. Pinned by test/boot-host-options.test.ts.
	 */
	const pendingSftp = new Map();
	let sftpSeq = 0;

	function sftpCall(request) {
		return new Promise(function (resolve, reject) {
			if (typeof native.beginSftp !== "function") {
				reject(new Error("this app build has no sftp client"));
				return;
			}
			sftpSeq += 1;
			const id = String(sftpSeq);
			pendingSftp.set(id, { resolve: resolve, reject: reject });
			try {
				native.beginSftp(id, JSON.stringify(request));
			} catch (error) {
				pendingSftp.delete(id);
				reject(error);
			}
		});
	}

	function createSftpBridge() {
		if (typeof native.beginSftp !== "function") {
			native.log("warn", "[boot] no sftp client in this app build; large files on a remote workspace will chunk through commands");
			return undefined;
		}
		return {
			read: function (path, maxBytes) {
				return sftpCall({ op: "read", path: path, maxBytes: maxBytes });
			},
			// Stream a remote file straight into a phone path: no size ceiling, because the bytes never wait in
			// memory as a whole. The patience here matches the fetch script's own curl budget on the other doors.
			fetch: function (path, destPath, fileName) {
				return sftpCall({ op: "fetch", path: path, destPath: destPath, fileName: fileName || "", timeoutMs: 31 * 60 * 1000 });
			},
			write: function (path, dataBase64) {
				return sftpCall({ op: "write", path: path, dataBase64: dataBase64 });
			},
			// Stream a file already on the phone into a staging path on the remote: the move leg of a chunked
			// upload, with no base64 and no in-memory ceiling on either side. The promote command that finishes it
			// is the same `sftpPromoteScript` a `write` ends with.
			writeFile: function (stagePath, localPath) {
				return sftpCall({ op: "writeFile", path: stagePath, localPath: localPath });
			},
		};
	}

	/**
	 * Kotlin's only way to answer an sftp request. `resultJson` is `{sizeBytes, dataBase64}` for a read or `{bytesWritten}`
	 * for a write; a failure arrives as `{error: {code, message}}` so the host can name the fix ("the server has no sftp
	 * subsystem" is not the same advice as "that file is not there"), and only a transport that never answered at all
	 * comes back through `errorMessage`.
	 */
	globalThis.__clineSettleSftp = function (id, resultJson, errorMessage) {
		const pending = pendingSftp.get(id);
		if (!pending) {
			// A late or duplicate settle: whoever asked has already moved on. Resolving again would corrupt whichever
			// transfer reused the id.
			native.log("warn", "[boot] sftp settle for unknown request " + id);
			return;
		}
		pendingSftp.delete(id);
		if (errorMessage) {
			pending.reject(new Error(String(errorMessage)));
			return;
		}
		var parsed;
		try {
			parsed = JSON.parse(resultJson);
		} catch (error) {
			pending.reject(new Error("malformed sftp result: " + String(error)));
			return;
		}
		if (parsed && parsed.error) {
			var failure = new Error(String(parsed.error.message || "the sftp transfer failed"));
			failure.code = String(parsed.error.code || "failed");
			pending.reject(failure);
			return;
		}
		pending.resolve(parsed);
	};

	/* -------------------------------------------------------------------- timers

	 * libuv never runs inside Javet's Node runtime on Android, so the built-in setTimeout/setInterval
	 * accept a callback that is never invoked: a 50 ms timer was still unfired a full second later with
	 * microtasks drained in between (android/README.md, "Timers do not fire"). Everything that waits on
	 * a clock therefore stalls forever — `PartialStream`'s flush timer, the adapter's refresh
	 * coalescing, retry backoff, and every `await sleep()`.
	 *
	 * Timers become a plain JS queue drained by Kotlin: ClineHostEngine evaluates `__clineTick()` on
	 * this same thread at a cadence derived from what is queued (quick while something is due, slow when
	 * empty). Consequences worth knowing:
	 *   - callbacks run only during a tick, so nothing may rely on sub-tick timer precision;
	 *   - a throwing callback must not stop the others (Node reports and continues);
	 *   - ids are objects whose `valueOf()` is numeric, so `timer.unref?.()` keeps working while
	 *     clearTimeout/clearInterval still accept either the object or a bare number.
	 */
	const MAX_TIMEOUT_MS = 2147483647;
	/** Bound the work per tick so a storm of 0 ms timers cannot starve inbound frames. */
	const MAX_CALLBACKS_PER_TICK = 64;

	const timers = new Map();
	let timerSeq = 0;
	let timerErrors = 0;

	function reportCallbackError(context, error) {
		timerErrors += 1;
		if (timerErrors <= 3) {
			native.log("error", "[timers] " + context + ": " + (error && error.stack ? error.stack : String(error)));
		}
	}

	function toDelayMs(delay) {
		const ms = Number(delay);
		if (!isFinite(ms) || ms < 0) {
			return 0;
		}
		// Node resets values above the 32-bit range to 1.
		return ms > MAX_TIMEOUT_MS ? 1 : ms;
	}

	/** The handle Node hands back, minus the parts that need a real event loop. */
	function timerHandle(id) {
		const handle = {
			valueOf: function () {
				return id;
			},
			toJSON: function () {
				return id;
			},
			hasRef: function () {
				return true;
			},
			ref: function () {
				return handle;
			},
			unref: function () {
				return handle;
			},
			refresh: function () {
				const entry = timers.get(id);
				if (entry) {
					entry.due = Date.now() + entry.intervalMs;
				}
				return handle;
			},
		};
		return handle;
	}

	function schedule(fn, delay, args, intervalMs) {
		if (typeof fn !== "function") {
			// Node evals a string callback; nothing in this stack does, and eval would be worse.
			throw new TypeError("timer callback must be a function");
		}
		timerSeq += 1;
		const id = timerSeq;
		timers.set(id, {
			id: id,
			due: Date.now() + toDelayMs(delay),
			fn: fn,
			args: args,
			intervalMs: intervalMs,
		});
		return timerHandle(id);
	}

	globalThis.setTimeout = function (fn, delay) {
		return schedule(fn, delay, Array.prototype.slice.call(arguments, 2), null);
	};
	globalThis.setInterval = function (fn, delay) {
		return schedule(fn, delay, Array.prototype.slice.call(arguments, 2), toDelayMs(delay));
	};

	function cancel(id) {
		const numeric = Number(id);
		if (!timers.delete(numeric)) {
			// `clearTimeout(setTimeout(...))` across a tick, or an id from the dead native timer.
			return false;
		}
		return true;
	}
	globalThis.clearTimeout = cancel;
	globalThis.clearInterval = cancel;

	/**
	 * Run everything that is due. Returns `"<pending>,<msUntilNextDue>"` so the Kotlin tick loop can pick
	 * its own cadence without a second round trip.
	 */
	globalThis.__clineTick = function () {
		let ran = 0;
		while (timers.size > 0 && ran < MAX_CALLBACKS_PER_TICK) {
			const now = Date.now();
			let due = null;
			for (const entry of timers.values()) {
				if (entry.due <= now && (due === null || entry.due < due.due)) {
					due = entry;
				}
			}
			if (due === null) {
				break;
			}
			if (due.intervalMs === null) {
				timers.delete(due.id);
			}
			ran += 1;
			try {
				due.fn.apply(undefined, due.args);
			} catch (error) {
				reportCallbackError("timer callback", error);
			}
			// Re-arm only if the callback did not cancel itself.
			if (due.intervalMs !== null && timers.has(due.id)) {
				due.due = Date.now() + due.intervalMs;
			}
		}

		let nextDue = Infinity;
		for (const entry of timers.values()) {
			if (entry.due < nextDue) {
				nextDue = entry.due;
			}
		}
		const wait = nextDue === Infinity ? -1 : Math.max(0, nextDue - Date.now());
		return String(timers.size) + "," + String(wait);
	};

	/* ------------------------------------------- Unicode property regex fallback

	 * Javet's Android Node build ships without ICU: `cline_host_probe runtime` reports `icu: "none"` and no
	 * `Intl`. That is not a formatting gap — `/[\p{L}\p{N}]/u` fails to *parse*, and `new RegExp("\\p{L}", "u")`
	 * throws when constructed. Regex literals are handled at build time (android/host/esbuild.mjs rewrites them
	 * with Babel), but nothing a bundler can reach is built from strings, and @cline/core composes exactly one
	 * during module initialisation: its "did the user mean *continue*?" matcher. Without this patch the SDK
	 * cannot be required at all.
	 *
	 * The wrapper calls the native constructor first and only expands on failure, so wherever V8 does support a
	 * property it stays authoritative. Expansion covers the categories Cline actually uses and rethrows for
	 * anything else — quietly guessing at `\p{Cf}` (invisible characters) would weaken the sanitizers that rely
	 * on it more than failing loudly does. The ranges are an approximation of Latin, Greek, Cyrillic, Hebrew,
	 * Arabic, Indic, Kana, Hangul and CJK letters rather than every code point Unicode assigns to them.
	 */
	const UNICODE_PROPERTY_RANGES = {
		L: "\\u0041-\\u005A\\u0061-\\u007A\\u00AA\\u00B5\\u00C0-\\u024F\\u02B0-\\u02FF\\u0370-\\u03FF" +
			"\\u0400-\\u052F\\u0531-\\u058F\\u05D0-\\u05EA\\u0620-\\u064A\\u0671-\\u06D3\\u0900-\\u097F" +
			"\\u0980-\\u0DFF\\u1000-\\u109F\\u1E00-\\u1EFF\\u2C00-\\u2C5F\\u3040-\\u30FF\\u3130-\\u318F" +
			"\\u4E00-\\u9FFF\\uAC00-\\uD7AF\\uF900-\\uFAFF\\uFE70-\\uFE74",
		N: "0-9\\u0660-\\u0669\\u06F0-\\u06F9\\u0966-\\u096F\\u09E6-\\u09EF\\u0A66-\\u0A6F\\u0AE6-\\u0AEF" +
			"\\u0B66-\\u0B6F\\u0C66-\\u0C6F\\u0D66-\\u0D6F\\u0E50-\\u0E59\\u0ED0-\\u0ED9\\u0F20-\\u0F29" +
			"\\u1040-\\u1049\\uFF10-\\uFF19",
		Cf: "\\u00AD\\u0600-\\u0605\\u061C\\u06DD\\u070F\\u08E2\\u180E\\u200B-\\u200F\\u202A-\\u202E" +
			"\\u2060-\\u2064\\u2066-\\u206F\\uFEFF\\uFFF9-\\uFFFB",
		Co: "\\uE000-\\uF8FF",
		// Emoji properties need astral ranges, which only the `u`/`v` flags can express; see expandProperty.
		Extended_Pictographic: "astral:\\u{1F000}-\\u{1FAFF}\\u{2600}-\\u{27BF}\\u{2B00}-\\u{2BFF}\\u{FE0F}",
		Emoji_Component: "astral:\\u{1F1E6}-\\u{1F1FF}\\u{1F3FB}-\\u{1F3FF}\\u{200D}\\u{20E3}\\u{FE0F}",
		Regional_Indicator: "astral:\\u{1F1E6}-\\u{1F1FF}",
	};

	/** `\p{L}` and `\p{General_Category=L}` are the same request spelled two ways. */
	function propertyRange(token, unicodeAware) {
		const name = token.indexOf("=") >= 0 ? token.slice(token.indexOf("=") + 1) : token;
		const entry = UNICODE_PROPERTY_RANGES[name];
		if (!entry) {
			return null;
		}
		if (entry.indexOf("astral:") === 0) {
			// `\u{...}` is only a code point escape with `u`/`v`; without them the pattern would mean
			// something different, which is worse than refusing to expand it.
			return unicodeAware ? entry.slice("astral:".length) : null;
		}
		return entry;
	}

	/** Is offset inside a `[...]` class? Needed because a class body and a group take different text. */
	function insideCharacterClass(pattern, offset) {
		let inClass = false;
		for (let i = 0; i < offset; i++) {
			const ch = pattern.charAt(i);
			if (ch === "\\") {
				i++;
			} else if (ch === "[") {
				inClass = true;
			} else if (ch === "]") {
				inClass = false;
			}
		}
		return inClass;
	}

	function expandUnicodeProperties(pattern, flags) {
		const unicodeAware = String(flags || "").indexOf("u") >= 0 || String(flags || "").indexOf("v") >= 0;
		let out = "";
		let i = 0;
		while (i < pattern.length) {
			const ch = pattern.charAt(i);
			if (ch === "\\" && (pattern.charAt(i + 1) === "p" || pattern.charAt(i + 1) === "P")) {
				const close = pattern.indexOf("}", i);
				if (close > i) {
					// i is the backslash, i+1 is p/P, i+2 is the opening brace.
					const token = pattern.slice(i + 3, close);
					const range = propertyRange(token, unicodeAware);
					if (range === null) {
						// Unknown property: hand the original error back rather than guess at its meaning.
						return null;
					}
					const negated = pattern.charAt(i + 1) === "P";
					if (insideCharacterClass(pattern, i)) {
						// A complement cannot be expressed inside another class without the full assigned-code-point
						// tables, and dropping the negation would silently widen what matches. Refuse instead.
						if (negated) {
							return null;
						}
						out += range;
					} else {
						// Ranges are only ranges inside brackets: `(?:\u0041-\u005A)` is the literal text "A-Z".
						out += negated ? "[^" + range + "]" : "(?:[" + range + "])";
					}
					i = close + 1;
					continue;
				}
			}
			out += ch;
			i++;
		}
		return out;
	}

	const NativeRegExp = globalThis.RegExp;
	let expandedPatterns = 0;

	function patchedRegExp(pattern, flags) {
		try {
			return new NativeRegExp(pattern, flags);
		} catch (error) {
			const message = String(error && error.message ? error.message : error);
			if (message.indexOf("Invalid property name") < 0 || typeof pattern !== "string") {
				throw error;
			}
			const expanded = expandUnicodeProperties(pattern, flags);
			if (expanded === null) {
				throw error;
			}
			if (expandedPatterns < 5) {
				expandedPatterns += 1;
				native.log("warn", "[icu] expanded a Unicode property regex: " + pattern.slice(0, 120));
			}
			return new NativeRegExp(expanded, flags);
		}
	}

	patchedRegExp.prototype = NativeRegExp.prototype;
	for (const staticName of ["lastMatch", "input", "$1", "$2", "$3", "$4", "$5", "$6", "$7", "$8", "$9"]) {
		try {
			Object.defineProperty(patchedRegExp, staticName, {
				get: function () {
					return NativeRegExp[staticName];
				},
				configurable: true,
			});
		} catch (error) {
			// Static properties vary by runtime; the getters above are a convenience, not correctness.
		}
	}
	globalThis.RegExp = patchedRegExp;

	globalThis.__clineTimerCount = function () {
		return timers.size;
	};


	/* -------------------------------------------------- process.nextTick / setImmediate

	 * These are libuv phase callbacks too, and neither fires: `process.nextTick` was still `pending` a
	 * second after being scheduled while the JS timer queue above ran fine. They become microtasks, which
	 * keeps them earlier than any timer (Node's ordering is nextTick → promises → timers) and gets them
	 * drained by the checkpoint Kotlin performs after every evaluation and every tick — far sooner than
	 * waiting for the next timer tick would.
	 */
	function deferNow(context, fn, args) {
		if (typeof fn !== "function") {
			throw new TypeError(context + " callback must be a function");
		}
		queueMicrotask(function () {
			try {
				fn.apply(undefined, args);
			} catch (error) {
				reportCallbackError(context, error);
			}
		});
	}

	globalThis.setImmediate = function (fn) {
		deferNow("setImmediate", fn, Array.prototype.slice.call(arguments, 1));
		return 0;
	};
	globalThis.clearImmediate = function () {
		// A microtask cannot be cancelled once queued; callers that care hold their own flag.
	};

	if (typeof process === "object" && process !== null) {
		process.nextTick = function (fn) {
			deferNow("process.nextTick", fn, Array.prototype.slice.call(arguments, 1));
			return process;
		};
	}

	let entry = null;
	let disposed = false;
	let commandSeq = 0;
	/** id -> resolve/reject of the promise the agent is awaiting. */
	const pendingCommands = new Map();

	/**
	 * Frames the WebView sent before `startHost()` resolved. The page posts its boot RPCs
	 * (subscribeToState, initializeWebview, …) as soon as it loads, which always beats an async start;
	 * dropping them leaves the UI blank next to a healthy host, so they are buffered and replayed in
	 * arrival order once the entry point exists. The cap only guards against a start that never
	 * settles — past it, the oldest frames are the least likely to still be useful.
	 */
	const earlyFrames = [];
	const MAX_EARLY_FRAMES = 256;

	function replayEarlyFrames() {
		const current = entry;
		if (!current) {
			return;
		}
		while (earlyFrames.length > 0) {
			current.receive(earlyFrames.shift());
		}
	}

	function runCommand(request) {
		return new Promise(function (resolve, reject) {
			commandSeq += 1;
			const id = String(commandSeq);
			pendingCommands.set(id, { resolve: resolve, reject: reject });
			try {
				native.beginCommand(id, JSON.stringify(request));
			} catch (error) {
				pendingCommands.delete(id);
				reject(error);
			}
		});
	}

	/**
	 * Kotlin's only way to answer a command: `resultJson` is a `ShellChannelResponse`
	 * ({ stdout, stderr, exitCode, truncated?, unavailable? }), or `errorMessage` is set when the
	 * transport never answered (Termux killed the task, permission revoked, watchdog fired).
	 */
	globalThis.__clineSettleCommand = function (id, resultJson, errorMessage) {
		const pending = pendingCommands.get(id);
		if (!pending) {
			// A late or duplicate settle: the agent already moved on. Dropping it is correct;
			// resolving again would corrupt whichever command reused the id.
			native.log("warn", "[boot] settle for unknown command " + id);
			return;
		}
		pendingCommands.delete(id);
		if (errorMessage) {
			pending.reject(new Error(String(errorMessage)));
			return;
		}
		try {
			pending.resolve(JSON.parse(resultJson));
		} catch (error) {
			pending.reject(new Error("malformed Termux result: " + String(error)));
		}
	};

	/**
	 * The optional SDK bundle. Not having one is a supported state — the host boots and task RPCs answer
	 * "no agent client attached" — but a *failed* load must not look like that, so its real error goes to
	 * Logcat: the usual causes (a bundle built for another runtime, a missing native module, an unsupported
	 * syntax feature) are otherwise indistinguishable from "not bundled".
	 */
	let coreModule;
	function loadCoreBundle() {
		if (coreModule !== undefined) {
			return coreModule;
		}
		coreModule = null;
		if (!paths.coreBundle) {
			return coreModule;
		}
		try {
			const core = require(paths.coreBundle);
			if (typeof core.newCore !== "function") {
				native.log("warn", "[boot] " + paths.coreBundle + " exports no newCore(); running without an agent");
				return coreModule;
			}
			coreModule = core;
			native.log("info", "[boot] loaded core bundle " + paths.coreBundle);
			return coreModule;
		} catch (error) {
			native.log("error", "[boot] core bundle failed to load: " + (error && error.stack ? error.stack : String(error)));
			return coreModule;
		}
	}

	/* ---------------------------------------------------------------- provider config

	 * Which model a turn uses lives in one small JSON file under the app's private files dir, e.g.
	 *
	 *   { "providerId": "openai-compatible", "modelId": "…", "apiKey": "…", "baseUrl": "https://…/v1" }
	 *
	 * It is read per turn (stat + re-read only when the mtime moves) rather than once at boot, so a key or
	 * model can be changed without restarting the runtime. The file — not an intent extra — is deliberate:
	 * intent args are visible in `dumpsys` and logcat. Nothing here logs the credential; `providerStatus()`
	 * from the bundle reports only how it was supplied.
	 */
	const providerPath = typeof paths.providerJson === "string" && paths.providerJson ? paths.providerJson : null;
	let providerCache = { mtimeMs: -1, size: -1, file: null };

	function fileSystem() {
		try {
			return require("node:fs");
		} catch (error) {
			native.log("warn", "[provider] node:fs unavailable: " + String(error));
			return null;
		}
	}

	/**
	 * The parsed provider file: the active selection plus every other provider's stored settings (`profiles`).
	 *
	 * `hostModule.parseProviderFile` owns the shape — including a file written before profiles existed — so the rules
	 * stay in one place and under test rather than being reimplemented here.
	 */
	function readProviderFile() {
		if (!providerPath) {
			return null;
		}
		const fs = fileSystem();
		if (!fs) {
			return providerCache.file;
		}
		try {
			const stats = fs.statSync(providerPath);
			if (stats.mtimeMs !== providerCache.mtimeMs || stats.size !== providerCache.size) {
				const parsed = JSON.parse(fs.readFileSync(providerPath, "utf8").toString().replace(/^\uFEFF/, ""));
				providerCache = {
					mtimeMs: stats.mtimeMs,
					size: stats.size,
					file: hostModule.parseProviderFile(parsed),
				};
				if (!providerCache.file.active) {
					native.log("warn", "[provider] " + providerPath + " has no usable providerId/modelId");
				}
			}
		} catch (error) {
			const code = error && error.code;
			if (code !== "ENOENT") {
				native.log("warn", "[provider] cannot read " + providerPath + ": " + String(error));
			}
			providerCache = { mtimeMs: -1, size: -1, file: null };
		}
		return providerCache.file;
	}

	function readProviderSelection() {
		const file = readProviderFile();
		return file ? file.active : undefined;
	}

	/** Write the whole file and drop the read cache so the next turn sees it. */
	function writeProviderFile(file) {
		const fs = fileSystem();
		if (!fs || !providerPath) {
			return null;
		}
		fs.mkdirSync(require("node:path").dirname(providerPath), { recursive: true });
		fs.writeFileSync(providerPath, JSON.stringify(hostModule.serializeProviderFile(file), null, "\t"), {
			mode: 0o600,
		});
		providerCache = { mtimeMs: -1, size: -1, file: null };
		return readProviderFile();
	}

	/**
	 * Registry default model per provider, for a save that switches to one never configured on this device.
	 *
	 * Filled from the core bundle's listing as soon as it loads — registry metadata only, no network. A save made in
	 * the moment before that lands gets no default, and `applyProviderPatch` then refuses: an RPC that says why beats a
	 * stored provider with no model, which cannot produce a turn.
	 */
	let providerDefaults = null;

	function rememberProviderDefaults(entries) {
		const map = {};
		(entries || []).forEach(function (entry) {
			if (entry && entry.id && entry.defaultModelId) {
				map[entry.id] = entry.defaultModelId;
			}
		});
		providerDefaults = map;
		native.log("info", "[provider] default models cached for " + Object.keys(map).length + " provider(s)");
	}

	function defaultProviderModelId(providerId) {
		return providerDefaults ? providerDefaults[providerId] : undefined;
	}

	/**
	 * A JSON file in the host's private state dir: `<filesDir>/host/`, next to `provider.json`.
	 *
	 * Three of them live there — `welcome.json`, `approvals.json`, `settings.json` — and all three want the same
	 * behavior: mode 0600, a directory that may not exist yet on the first write, and "unreadable or half-written
	 * counts as absent", so a stale file can never decide what permissions or preferences a fresh launch runs on.
	 */
	function hostStateFile(name) {
		if (!providerPath) {
			return null;
		}
		const nodePath = require("node:path");
		return nodePath.join(nodePath.dirname(providerPath), name);
	}

	function readHostJson(name) {
		const filePath = hostStateFile(name);
		const fs = filePath ? fileSystem() : null;
		if (!fs || !filePath) {
			return undefined;
		}
		try {
			return JSON.parse(fs.readFileSync(filePath, "utf8").toString().replace(/^\uFEFF/, ""));
		} catch (error) {
			// Absent is the normal state of a device that has never written this file, not something to report.
			return undefined;
		}
	}

	function writeHostJson(name, value) {
		const filePath = hostStateFile(name);
		const fs = filePath ? fileSystem() : null;
		if (!fs || !filePath) {
			throw new Error("no host state directory: providerJson was never passed to boot.js");
		}
		fs.mkdirSync(require("node:path").dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, JSON.stringify(value, null, "\t"), { mode: 0o600 });
	}

	/** Where "the user finished the welcome flow" is remembered. Written only by `writeWelcomeCompleted`. */
	function readWelcomeCompleted() {
		const parsed = readHostJson("welcome.json");
		return Boolean(parsed && parsed.completed === true);
	}

	function writeWelcomeCompleted(completed) {
		writeHostJson("welcome.json", { completed: Boolean(completed) });
	}

	/**
	 * The auto-approval settings as the user left them, or undefined on a device that has never changed a toggle.
	 *
	 * Anything that is not the shape the host expects (a leftover file, a half-written one) is treated as absent so
	 * the shipped defaults apply rather than a half-populated permission set.
	 */
	function readAutoApprovalSettings() {
		const parsed = readHostJson("approvals.json");
		return parsed && typeof parsed === "object" && parsed.actions && typeof parsed.actions === "object"
			? parsed
			: undefined;
	}

	function writeAutoApprovalSettings(settings) {
		writeHostJson("approvals.json", settings);
	}

	/**
	 * Every other preference the settings screens own: mode, language, terminal behavior, feature toggles, banner
	 * dismissals, favorited models. `settings.json` is the host's stand-in for the desktop's global state.
	 *
	 * The host hands back the whole slice on each write rather than a diff, so this file stays something you can
	 * read and edit by hand; it filters unknown keys itself (`sanitizeUserSettings`), so an old or edited file can
	 * only ever supply preferences — never the transcript or the availability flags the host computes for itself.
	 */
	function readStoredSettings() {
		const parsed = readHostJson("settings.json");
		return parsed && typeof parsed === "object" ? parsed : undefined;
	}

	function writeStoredSettings(settings) {
		writeHostJson("settings.json", settings);
	}

	/**
	 * Tell the webview what this device already has: the provider it runs on (so the settings screens open filled
	 * in rather than blank), and whether it still owes the user a welcome flow.
	 *
	 * The second half matters more than it looks. The webview opens onboarding over the chat whenever
	 * `welcomeViewCompleted` is false, so a device with a working provider must not claim to be new — while a
	 * device that signed in without ever writing a provider file has nothing on disk to infer from, which is what
	 * `welcome.json` is for.
	 */
	function seedWithSetupState(seed) {
		const apiConfiguration = hostModule.apiConfigurationForWebview(readProviderSelection());
		if (apiConfiguration) {
			seed.apiConfiguration = apiConfiguration;
		}
		seed.welcomeViewCompleted = readWelcomeCompleted() || Boolean(seed.apiConfiguration);
		// What the user allowed last time is what this session runs on; with nothing stored the host's own
		// defaults apply.
		const storedApprovals = readAutoApprovalSettings();
		if (storedApprovals) {
			seed.autoApprovalSettings = storedApprovals;
		}
		// And every other preference the settings screens write, same reasoning: a launch that forgets them reads
		// as the settings screen being ignored.
		const storedSettings = readStoredSettings();
		if (storedSettings) {
			seed.settings = storedSettings;
		}
		return seed;
	}

	/**
	 * Apply a patch from the settings screen to what is on disk, keeping each provider's settings its own.
	 *
	 * Merging within a provider still matters: an options-only save arrives with no secret (the page keeps keys in a
	 * separate store and often does not resend them), and replacing the entry would drop the credential that makes the
	 * endpoint work. Across providers, nothing merges — see `applyProviderPatch` for what carrying a key or base URL
	 * from one provider to the next did to ClinePass. Returns the redacted status of what is stored now, or undefined
	 * when the result would be unusable; the RPC turns that into an error frame instead of reporting a save that did
	 * not happen.
	 */
	function saveProviderPatch(patch) {
		if (!providerPath || !fileSystem()) {
			native.log("warn", "[provider] cannot save settings: no provider file path or no filesystem");
			return undefined;
		}
		const current = readProviderFile() || { profiles: {} };
		const next = hostModule.applyProviderPatch(current, patch, { defaultModelIdFor: defaultProviderModelId });
		if (!next) {
			native.log("warn", "[provider] settings save would leave no usable providerId/modelId; keeping the old file");
			return undefined;
		}
		try {
			writeProviderFile(next);
		} catch (error) {
			native.log("warn", "[provider] cannot write " + providerPath + ": " + String(error));
			return undefined;
		}
		const status = hostModule.providerStatus(next.active);
		native.log("info", "[provider] saved from settings " + JSON.stringify(status));
		return status;
	}

	/**
	 * Write the provider file from JS — the hook a settings screen needs, and what QA uses before that
	 * screen exists. Takes the same JSON shape it reads; returns the redacted status so the caller never
	 * has to echo a credential back through Logcat.
	 */
	globalThis.__clineSaveProvider = function (json) {
		if (!providerPath) {
			return JSON.stringify({ ok: false, error: "no providerJson path was passed to boot.js" });
		}
		if (!fileSystem()) {
			return JSON.stringify({ ok: false, error: "node:fs unavailable" });
		}
		let parsed;
		try {
			parsed = JSON.parse(json);
		} catch (error) {
			return JSON.stringify({ ok: false, error: "invalid JSON: " + String(error) });
		}
		const incoming = hostModule.parseProviderFile(parsed);
		if (!incoming.active) {
			return JSON.stringify({ ok: false, error: "providerId and modelId are both required" });
		}
		try {
			// Whatever this push named replaces the active entry; other providers keep what they had unless the pushed
			// file carried their profiles too.
			const current = readProviderFile() || { profiles: {} };
			const stored = writeProviderFile({
				active: incoming.active,
				profiles: Object.assign({}, current.profiles, incoming.profiles),
			});
			const status = hostModule.providerStatus(stored ? stored.active : incoming.active);
			native.log("info", "[provider] saved " + JSON.stringify(status));
			return JSON.stringify({ ok: true, provider: status });
		} catch (error) {
			return JSON.stringify({ ok: false, error: "write failed: " + String(error) });
		}
	};

	/* ---------------------------------------------------------------- http bridge

	 * The runtime's own `fetch` never settles: its sockets need the libuv event loop, and that is not pumped
	 * in Javet's Android Node build (the same reason timers needed a queue). So every provider call goes out
	 * through Kotlin — `ClineNative.requestHttp(id, json)` — and comes back as `__clineHttpHead` /
	 * `__clineHttpChunk` / `__clineHttpEnd` / `__clineHttpFail`. JS keeps the promise, like Termux commands.
	 *
	 * The implementation is `host/src/net/http-bridge.ts` (queueing, cancellation, body encoding — all under
	 * test); this is only the wiring onto the native callbacks. The resulting function is handed to the SDK as
	 * `providerConfig.fetch`, which is where the AI gateway looks for a host-supplied implementation, and to
	 * the web-fetch executor for `fetch_web_content`.
	 */
	const httpBridge = hostModule.createHttpBridge({
		requestHttp: function (id, json) {
			native.requestHttp(id, json);
		},
		cancelHttp: function (id) {
			native.cancelHttp(id);
		},
		// Backpressure: the bridge counts undelivered response bytes and asks the app to stop reading the
		// socket while the host thread is behind. Older APKs lack these two; the bridge just runs unbounded.
		pauseHttp: function (id) {
			if (native.pauseHttp) {
				native.pauseHttp(id);
			}
		},
		resumeHttp: function (id) {
			if (native.resumeHttp) {
				native.resumeHttp(id);
			}
		},
		log: function (level, message) {
			native.log(level, message);
		},
	});

	// Kotlin calls these by correlation id; the names are fixed because `ClineHostEngine.postScript` builds
	// the call sites. They are plain functions of their arguments, so handing out the references is safe.
	globalThis.__clineHttpHead = httpBridge.head;
	globalThis.__clineHttpChunk = httpBridge.chunk;
	globalThis.__clineHttpEnd = httpBridge.end;
	globalThis.__clineHttpFail = httpBridge.fail;
	globalThis.__clineHttpPending = httpBridge.pending;

	// What the SDK gets as `providerConfig.fetch`, and what the `net` probe calls.
	const clineFetch = function (input, init) {
		return httpBridge.fetch(input, init);
	};

	/*
	 * The bridge is also the global `fetch` from here on.
	 *
	 * The runtime's own never settles — no response, no rejection, no timeout — and not everything inside the core
	 * bundle takes an injected implementation: the live models catalog (`getLiveModelsCatalog`) and a few SDK helpers
	 * reach for `globalThis.fetch` directly. Left alone, those calls hung forever rather than failing, which is the same
	 * failure mode the timer queue exists for. Calls that *are* handed `clineFetch` explicitly are unaffected, so this
	 * only turns hangs into working requests.
	 */
	globalThis.fetch = clineFetch;

	/* ---------------------------------------------------------------- mcp runtime
	 *
	 * MCP lives in the core bundle: an MCP client needs `@modelcontextprotocol/sdk`, which `android/host` deliberately does
	 * not install. So boot.js asks that bundle to build the runtime (`createMcpRuntime`) and hands it to the host as a plain
	 * object — server list, connect/restart, cached tools — over which the host serves the webview's MCP panel.
	 *
	 * It gets `clineFetch`, not the runtime's own: an MCP server is reached over HTTP, and only the app can open a socket.
	 * The servers themselves come from `<CLINE_DIR>/data/settings/cline_mcp_settings.json` — the same file VS Code and the
	 * CLI read. Remote ones (`sse`, `streamableHttp`) are connected through `clineFetch`; a stdio one is started on Termux
	 * with its stdin/stdout dialled back to a loopback socket the app owns (see `exec/pipe.ts` and `McpPipeServer.kt`),
	 * which is why an SSH workspace cannot have any: nothing out there can dial the phone.
	 */
	let mcpRuntime = null;
	function createMcpRuntime(core) {
		if (mcpRuntime !== null || !core || typeof core.createMcpRuntime !== "function") {
			return mcpRuntime;
		}
		// Where a stdio server would run. Two questions, answered from two different places on purpose:
		//
		// - **Which guest** it runs in, if any: from the same target descriptor `createWorkspaceTransport` was built from,
		//   because that is the project’s own setting.
		// - **Which side of the wall**: from `paths.stdioTransport`, which the engine wrote. It is "ssh" exactly when
		//   `ClineHostEngine.start()` resolved a saved connection for this workspace — the same condition that decides where
		//   every other command runs. Re-deriving it here from `target.kind` would be a second guess, and the one mistake it
		//   could make is to believe a server is remote while the app dials a loopback socket for it, or the reverse.
		let stdioTarget = { distroAlias: undefined, remote: false, refused: false };
		try {
			const target = paths.targetJson ? JSON.parse(paths.targetJson) : null;
			if (target && target.kind === "termux-proot") {
				stdioTarget.distroAlias = target.prootDistro || undefined;
			}
		} catch (error) {
			// A target we cannot read is a target we cannot place a process on: guessing "native Termux" would launch a
			// server in the wrong shell for a distro workspace, so this stays refused rather than wrong.
			native.log("warn", "[mcp] workspace target unreadable, stdio servers will not start: " + String(error));
			stdioTarget.refused = true;
		}
		stdioTarget.remote = !stdioTarget.refused && paths.stdioTransport === "ssh";
		try {
			mcpRuntime = core.createMcpRuntime({
				fetch: clineFetch,
				// A stdio server cannot be forked here, so the app starts one for it and its stdin/stdout ride a pipe. Which
				// pipe depends on `stdioTarget.remote`: a loopback socket the target dials into (exec/pipe.ts +
				// McpPipeServer.kt), or an exec channel on the SSH session the app already holds (McpSshPipeServer.kt). The
				// launch goes through the raw command path, not runProjectCommand: the dial-in script does its own
				// `proot-distro login` around the runtime only, so that the socket redirection happens in native bash where
				// /dev/tcp exists — and an SSH workspace never reaches that branch at all, because there is no dial-in.
				pipe:
					!stdioTarget.refused && typeof native.openMcpPipe === "function" && typeof native.beginCommand === "function"
						? {
								openMcpPipe: function (id, json) {
									return native.openMcpPipe(id, json);
								},
								writeMcpPipe: function (id, base64) {
									return native.writeMcpPipe(id, base64);
								},
								closeMcpPipe: function (id) {
									native.closeMcpPipe(id);
								},
								runCommand: function (json) {
									runCommand(JSON.parse(json)).catch(function () {});
								},
							}
						: undefined,
				distroAlias: stdioTarget.distroAlias,
				// Which side of the wall, from the engine rather than from a second guess here — see `stdioTarget` above.
				remote: stdioTarget.remote,
				// Before a stdio server is launched, ask the target whether its command exists. Stock Termux ships no Node and
				// a distro has only what was installed into it, so an `npx`/`uvx` row used to start and die in the same instant
				// with "process exited (code=null)" — a sentence that never says *command not found*, because no process existed
				// to print it. The answer becomes "MCP command \"npx\" is not installed… install Node.js", which is why this is
				// worth one ~400 ms command per server (cached; see StdioCommandProbe).
				//
				// Raw `runCommand`, not `runProjectCommand`: for a distro the script does its own `proot-distro login` around the
				// check, exactly like the dial-in script does around the server, so wrapping it here would nest one guest inside
				// another. On an SSH workspace the same raw path carries the check to that host, which is exactly where the
				// question belongs — the server will be looked up in *its* PATH, not this phone's.
				stdioProbe:
					typeof native.beginCommand === "function"
						? function (script) {
								return runCommand({ command: script, timeoutMs: 12000 });
							}
						: undefined,
				// A remote server that answers 401 needs two things this isolate cannot do: open a browser, and hold the loopback
				// socket its redirect lands on (`node:http` binds nothing here — libuv never runs). Kotlin does both:
				// `openMcpOAuthListener` binds synchronously so the port can go into the authorization URL, and the redirect comes
				// back on `__clineSettleMcpOAuth`. Without a listener the row still says a sign-in is needed and Authenticate
				// explains itself rather than opening a tab that has nothing to connect to.
				oauth:
					typeof native.openMcpOAuthListener === "function" && typeof native.openUrl === "function"
						? {
								listener: {
									open: function (id, json) {
										return native.openMcpOAuthListener(id, json);
									},
									close: function (id) {
										if (typeof native.closeMcpOAuthListener === "function") {
											native.closeMcpOAuthListener(id);
										}
									},
								},
								openUrl: function (url) {
									// The query carries the PKCE state, so only the endpoint goes to logcat. This line is what
									// separates "core never got this far" from "the browser refused to open" when a sign-in does
									// nothing — both look identical on screen.
									native.log("info", "[mcp] opening the sign-in page at " + String(url).split("?")[0]);
									native.openUrl(url);
								},
							}
						: undefined,
				log: function (message) {
					native.log("info", message);
				},
			});
			native.log("info", "[mcp] runtime created; servers come from " + mcpRuntime.settingsPath);
			return mcpRuntime;
		} catch (error) {
			native.log("warn", "[mcp] runtime failed to start: " + String((error && error.message) || error));
			return null;
		}
	}
	/**
	 * Kotlin's delivery of an MCP OAuth redirect: the query parameters Chrome was sent back with, for the flow that bound the
	 * listener under `id` (see `McpOAuthListener.kt`). Routed to the runtime, which hands them to core's authorize flow.
	 *
	 * A missing runtime or an unknown id is logged rather than thrown: the wait may have timed out, or been cancelled, in the
	 * moment between Chrome following the redirect and Kotlin parsing it — and a throw inside a Javet callback surfaces as an
	 * unhandled error that nobody can act on.
	 */
	globalThis.__clineSettleMcpOAuth = function (id, payloadJson, errorMessage) {
		if (!mcpRuntime || typeof mcpRuntime.settleOAuthCallback !== "function") {
			native.log("warn", "[mcp] sign-in callback for " + id + ", but no MCP runtime is running");
			return;
		}
		if (errorMessage) {
			// The listener itself failed rather than the provider refusing. Forward it as an error payload so the waiting flow
			// ends with a sentence instead of its five-minute timeout.
			mcpRuntime.settleOAuthCallback(id, JSON.stringify({ error: String(errorMessage) }));
			return;
		}
		mcpRuntime.settleOAuthCallback(id, payloadJson);
	};



	/* ---------------------------------------------------------------- frame tee (debug)

	 * Whether a turn produced anything is only visible in the frames leaving for the page, and Kotlin logs
	 * 120 characters of each — enough to see that something streamed, not what it said. A raw dump is no
	 * better: logcat truncates an entry at ~4 KB and one state snapshot exceeds that alone. So keep a small
	 * ring of *digests* (what kind of frame, how many transcript rows, the tail of the last row) and log a
	 * line whenever the transcript grows or a frame carries an error. That is a readable trail of a turn in
	 * progress without shipping the whole state to Logcat.
	 */
	const RECENT_FRAMES = 12;
	const recentFrames = [];
	let lastMessageCount = -1;

	function summarizeFrame(raw) {
		try {
			const response = (JSON.parse(raw) || {}).grpc_response || {};
			if (response.error) {
				return { kind: "error", id: response.request_id, error: String(response.error).slice(0, 300) };
			}
			const message = response.message || {};
			if (typeof message.stateJson === "string") {
				const state = JSON.parse(message.stateJson);
				const messages = Array.isArray(state.clineMessages) ? state.clineMessages : [];
				const last = messages[messages.length - 1];
				return {
					kind: "state",
					count: messages.length,
					last: last
						? {
								say: last.say,
								ask: last.ask,
								partial: last.partial,
								text: String(last.text === undefined ? "" : last.text).slice(0, 220),
							}
						: null,
				};
			}
			return { kind: "response", id: response.request_id, keys: Object.keys(message).slice(0, 8) };
		} catch (error) {
			return { kind: "raw", length: String(raw).length };
		}
	}

	globalThis.__clineRecentFrames = function (limit) {
		const want = typeof limit === "number" && limit > 0 ? Math.min(limit, recentFrames.length) : recentFrames.length;
		return JSON.stringify(recentFrames.slice(recentFrames.length - want));
	};

	/**
	 * Debug helper: can this runtime reach the configured endpoint? A turn that produces nothing has two
	 * very different causes — no network from the phone, or an agent loop that never got as far as a
	 * request — and this separates them in one probe. Reports status and a body snippet, never the key.
	 */
	globalThis.__clineNetCheck = function () {
		const selection = readProviderSelection();
		if (!selection) {
			return Promise.resolve({ ok: false, error: "no provider configured" });
		}
		const base = String(selection.baseUrl || "").replace(/\/+$/, "");
		const started = Date.now();
		// The bridged fetch, not the runtime's own: this probe exists to test the path a turn will take.
		return clineFetch(base + "/models", {
			headers: selection.apiKey ? { Authorization: "Bearer " + selection.apiKey } : {},
		}).then(
			function (response) {
				return response.text().then(function (body) {
					return {
						ok: response.ok,
						status: response.status,
						ms: Date.now() - started,
						body: String(body).slice(0, 200),
					};
				});
			},
			function (error) {
				return { ok: false, ms: Date.now() - started, error: String(error && error.message ? error.message : error) };
			},
		);
	};

	/* ---------------------------------------------------------------- rpc probe (debug)

	 * "Can the settings screen read its config / list models?" is a question about the router, the provider file and
	 * the bridged fetch together — all of which live on the host thread. Replaying the frame the webview would send is
	 * how to answer it without a finger on the screen, and it also catches a handler that throws before a user has to.
	 * Replies normally go out to the page, so frames carrying one of these request ids are resolved back here as well.
	 */
	const probeWaiters = new Map();

	function resolveProbe(response) {
		if (!response || typeof response.request_id !== "string") {
			return;
		}
		const settle = probeWaiters.get(response.request_id);
		if (!settle) {
			return;
		}
		probeWaiters.delete(response.request_id);
		settle(response);
	}

	globalThis.__clineRpcProbe = function (service, method, message, timeoutMs) {
		const requestId = "probe-" + method + "-" + Math.random().toString(36).slice(2);
		const limit = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : 20000;
		return new Promise(function (resolve) {
			const timer = setTimeout(function () {
				probeWaiters.delete(requestId);
				resolve({ error: "no reply within " + limit + "ms" });
			}, limit);
			probeWaiters.set(requestId, function (response) {
				clearTimeout(timer);
				resolve(response);
			});
			globalThis.__clineHost.receive(
				JSON.stringify({
					type: "grpc_request",
					grpc_request: {
						service: service,
						method: method,
						message: message || {},
						request_id: requestId,
						is_streaming: false,
					},
				}),
			);
		});
	};

	/** Read the provider config and list models exactly as the settings panel does. Never includes the key. */
	globalThis.__clineModelsCheck = function () {
		return globalThis.__clineRpcProbe("ModelsService", "readProviderConfig", { value: "openai" }).then(function (read) {
			return globalThis.__clineRpcProbe("ModelsService", "refreshOpenAiModels", {}).then(function (list) {
				const message = (read && read.message) || {};
				const ids = (list && list.message && list.message.values) || [];
				return {
					read: read.error
						? { error: String(read.error).slice(0, 200) }
						: {
								baseUrl: message.baseUrl,
								apiKeyLength: message.apiKeyLength,
								model: message.actSelection ? message.actSelection.modelId : undefined,
							},
					list: list.error ? { error: String(list.error).slice(0, 200) } : { count: ids.length, first: ids.slice(0, 5) },
				};
			});
		});
	};

	/* ---------------------------------------------------------------- workspace filesystem

	 * The workspace is Termux's home, owned by a different UID: this process cannot open anything in it, so `.clinerules`,
	 * skills and workflows were discovered as absent and skipped without a word. The core bundle's fs shim asks this
	 * reader instead (see `host/src/shims/fs-promises-impl.ts`), and Termux can read the path. Each call is a command
	 * round trip, which is why only paths under the workspace root are ever routed here — and why a rules directory is
	 * worth reading once at startup rather than on every keystroke.
	 */
	function shq(value) {
		return "'" + String(value).replace(/'/g, "'\\''") + "'";
	}

	/** A failed exec answers "not there" to the shim; the reason is logged so it cannot vanish with the answer. */
	const fsFailures = new Set();
	function reportFsFailure(what, path, detail) {
		const key = what + ":" + path;
		if (fsFailures.has(key)) {
			return;
		}
		fsFailures.add(key);
		native.log("warn", "[fs] " + what + " " + path + " failed in Termux: " + String(detail).slice(0, 200));
	}

	function fsCommand(script) {
		// Wrapped, so a distro's or a remote host's rules are read where they live instead of being looked for in Termux.
		return runProjectCommand({ command: script, timeoutMs: 20000 });
	}

	/**
	 * The synchronous transport's own ceiling — shorter than the async one on purpose. While this waits, the host thread
	 * is parked inside a Javet callback and nothing else can run on it, so a slow answer must not become a stall.
	 */
	const SYNC_FS_TIMEOUT_MS = 5000;

	/**
	 * One Termux round trip, answered before this returns, for `node:fs`'s synchronous API.
	 *
	 * Null means "no answer to work with" — no bridge (an app built without `runCommandSync`), a timeout, or a transport
	 * error — and the shim then lets the original ENOENT/EACCES stand rather than inventing one. A command that ran and
	 * exited non-zero is not an error here; it is how "this path is not there" is reported.
	 */
	function runCommandSync(script) {
		if (typeof native.runCommandSync !== "function") {
			return null;
		}
		// The same wrapping as the async path: a distro's or a remote host's rules live where they live, and an unwrapped
		// read of a guest path inside Termux answers "not there" rather than "wrong machine".
		var wrapped = workspaceTransport.wrap({ command: script, timeoutMs: SYNC_FS_TIMEOUT_MS });
		var answer;
		try {
			answer = JSON.parse(native.runCommandSync(JSON.stringify(wrapped)));
		} catch (error) {
			reportFsFailure("runCommandSync", script.slice(0, 60), error && error.message ? error.message : error);
			return null;
		}
		if (!answer || answer.error) {
			reportFsFailure("sync", script.slice(0, 60), answer && answer.error ? answer.error : "no answer at all");
			return null;
		}
		return answer.result || null;
	}

	/** One line per child, kind then name. A file name containing a newline would confuse this, and is rare enough here not to be worth another round trip per entry. */
	function listScript(directory) {
		return "find " + shq(directory) + " -maxdepth 1 -mindepth 1 -printf '%y\\t%f\\n'";
	}

	/**
	 * One round trip answers kind, size and mtime for a path.
	 *
	 * `-L` before `-e`: a dangling symlink exists as a link but has no target to read. Size comes from `wc -c <"$p"` rather
	 * than `wc -c "$p"`, which would print the file name along with it; mtime from GNU `stat -c %Y`, falling back to the BSD
	 * `-f %m` spelling. `tr -cd 0-9` keeps only digits, because some `wc` builds pad with spaces. A field that could not be
	 * measured stays empty and parses as "unknown" downstream — better than guessing zero bytes or epoch for a real file.
	 */
	function kindScript(path) {
		var q = shq(path);
		return (
			"p=" + q + "; " +
			'if [ -d "$p" ]; then k=d; elif [ -e "$p" ] || [ -L "$p" ]; then k=f; else exit 1; fi; ' +
			's=$(wc -c <"$p" 2>/dev/null | tr -cd 0-9); ' +
			'm=$((stat -c %Y "$p" 2>/dev/null || stat -f %m "$p" 2>/dev/null) | tr -cd 0-9); ' +
			'echo "$k|$s|$m"'
		);
	}

	function parseKind(stdout) {
		var fields = String(stdout || "").trim().split("|");
		var kind = fields[0];
		if (kind !== "d" && kind !== "f") {
			return null;
		}
		var answer = { isDirectory: kind === "d", isFile: kind === "f" };
		var size = parseInt(fields[1], 10);
		var mtime = parseInt(fields[2], 10);
		if (size > 0) {
			answer.size = size;
		}
		// The target reports seconds; `Stats.mtimeMs` is milliseconds, and a seconds value there looks like 1970.
		if (mtime > 0) {
			answer.mtimeMs = mtime * 1000;
		}
		return answer;
	}

	function parseEntries(stdout) {
		var lines = String(stdout || "").split("\n");
		var entries = [];
		for (var i = 0; i < lines.length; i += 1) {
			var tab = lines[i].indexOf("\t");
			if (tab <= 0) {
				continue;
			}
			entries.push({ name: lines[i].slice(tab + 1), isDirectory: lines[i].slice(0, tab) === "d" });
		}
		return entries;
	}

	/**
	 * The file as base64, one line. `base64` wraps at 76 columns everywhere it exists, and `tr -d` flattens that; the exit
	 * status is the existence check, so a missing or unreadable path answers "nothing" rather than an empty string that would
	 * pass for a zero-byte file. Text reads use `cat`; this exists because bytes cannot survive a channel that decodes UTF-8.
	 */
	function base64Script(path) {
		var q = shq(path);
		return (
			"p=" + q + "; " +
			'if [ ! -f "$p" ] || [ ! -r "$p" ]; then exit 1; fi; ' +
			"base64 \"$p\" 2>/dev/null | tr -d '\\n\\r'"
		);
	}

	function installWorkspaceFsReader(core) {
		if (!core || typeof core.installWorkspaceFs !== "function") {
			native.log("warn", "[fs] core bundle exports no installWorkspaceFs; workspace rules and skills stay invisible");
			return;
		}
		const target = paths.targetJson ? JSON.parse(paths.targetJson) : null;
		const root = target && target.workspaceRoot ? String(target.workspaceRoot) : "";
		if (!root) {
			native.log("warn", "[fs] no workspace root in the boot config; rules and skills stay invisible");
			return;
		}
		core.installWorkspaceFs({
			workspaceRoot: root,
			log: function (message) {
				native.log("info", message);
			},
			reader: {
				readFile: function (path) {
					// `cat` exits non-zero on a missing path, which is the honest "not there" rather than an error.
					return fsCommand("cat -- " + shq(path)).then(
						function (result) {
							if (!result || result.exitCode !== 0) {
								return null;
							}
							if (result.truncated) {
								reportFsFailure("readFile(truncated)", path, "output capped by the shell channel");
							}
							return String(result.stdout || "");
						},
						function (error) {
							reportFsFailure("readFile", path, error && error.message ? error.message : error);
							return null;
						},
					);
				},
				/** Byte-exact contents for a caller that asked for bytes rather than text (see `base64Script`). */
				readFileBase64: function (path) {
					return fsCommand(base64Script(path)).then(
						function (result) {
							if (!result || result.exitCode !== 0) {
								return null;
							}
							if (result.truncated) {
								// Half a file is worse than none: it decodes, and nothing downstream can tell it was cut.
								reportFsFailure("readFileBase64(truncated)", path, "output capped by the shell channel");
								return null;
							}
							return String(result.stdout || "").replace(/\s+/g, "");
						},
						function (error) {
							reportFsFailure("readFileBase64", path, error && error.message ? error.message : error);
							return null;
						},
					);
				},
				readdir: function (directory) {
					return fsCommand(listScript(directory)).then(
						function (result) {
							return result && result.exitCode === 0 ? parseEntries(result.stdout) : null;
						},
						function (error) {
							reportFsFailure("readdir", directory, error && error.message ? error.message : error);
							return null;
						},
					);
				},
				stat: function (path) {
					return fsCommand(kindScript(path)).then(
						function (result) {
							return result && result.exitCode === 0 ? parseKind(result.stdout) : null;
						},
						function (error) {
							reportFsFailure("stat", path, error && error.message ? error.message : error);
							return null;
						},
					);
				},
				// The synchronous half: the same three answers for `node:fs` calls that have nothing to await
				// (`existsSync`, `readFileSync`, `readdirSync`). Each one parks the host thread for a round trip, so this
				// stays read-only and small — a stat, a modest file, one directory listing. Writes never come here; they
				// go through the async tool executors, where a timeout is recoverable.
				sync: {
					readFileSync: function (path) {
						var result = runCommandSync("cat -- " + shq(path));
						if (!result || result.exitCode !== 0) {
							return null;
						}
						if (result.truncated) {
							reportFsFailure("readFileSync(truncated)", path, "output capped by the shell channel");
						}
						return String(result.stdout || "");
					},
					/** The sync byte-exact read; same ceiling and same refusal to hand back a partial file. */
					readFileSyncBase64: function (path) {
						var result = runCommandSync(base64Script(path));
						if (!result || result.exitCode !== 0) {
							return null;
						}
						if (result.truncated) {
							reportFsFailure("readFileSyncBase64(truncated)", path, "output capped by the shell channel");
							return null;
						}
						return String(result.stdout || "").replace(/\s+/g, "");
					},
					readdirSync: function (directory) {
						var result = runCommandSync(listScript(directory));
						return result && result.exitCode === 0 ? parseEntries(result.stdout) : null;
					},
					statSync: function (path) {
						var result = runCommandSync(kindScript(path));
						return result && result.exitCode === 0 ? parseKind(result.stdout) : null;
					},
				},
			},
		});
		native.log("info", "[fs] reads under " + root + " fall back to the Termux execution target");

		// Debug: what would a turn actually see? Probed through the same shim, so a passing probe means the SDK sees
		// the files too — not that a second implementation of the read works.
		globalThis.__clineRulesCheck = function () {
			if (typeof core.probeWorkspaceFs !== "function") {
				return Promise.resolve({ ok: false, error: "core bundle exports no probeWorkspaceFs" });
			}
			return Promise.all([core.probeWorkspaceFs(root), core.probeWorkspaceFs(root + "/.clinerules")]).then(
				function (results) {
					return { workspace: results[0], rulesDir: results[1] };
				},
			);
		};

		// The synchronous half, answered in one line because it cannot be pending: `existsSync` either got an answer or
		// did not. Timings come back with it — each round trip parks the host thread, so "240ms" is as important as "true".
		globalThis.__clineSyncFsCheck = function () {
			if (typeof core.probeWorkspaceFsSync !== "function") {
				return JSON.stringify({ ok: false, error: "core bundle exports no probeWorkspaceFsSync" });
			}
			try {
				return JSON.stringify({
					bridge: typeof native.runCommandSync === "function" ? "present" : "absent",
					workspace: core.probeWorkspaceFsSync(root),
					rulesDir: core.probeWorkspaceFsSync(root + "/.clinerules"),
				});
			} catch (error) {
				return JSON.stringify({ ok: false, error: String((error && error.message) || error) });
			}
		};

		// Does a big file survive a write into the workspace? This runs the same executor path `editor` uses — chunked
		// base64, then decode and rename — which is the part only Termux can answer: no unit test enforces the argv ceiling or
		// parses dash. The payload carries NULs and high bits, so a transfer that mangles bytes shows up as a mismatch.
		globalThis.__clineWriteCheck = function (sizeBytes) {
			if (!entry || typeof entry.writeCheck !== "function") {
				return Promise.resolve({ ok: false, error: "host not started, or booted without an execution target" });
			}
			// The second half of the answer comes from the core bundle, because that is where the fs shim lives: writing the
			// file proves Termux took the bytes, reading it back through `readFileSync` proves a turn would get them unchanged.
			return entry.writeCheck(sizeBytes, function (path) {
				return typeof core.probeWorkspaceFileBytes === "function" ? core.probeWorkspaceFileBytes(path) : null;
			});
		};
	}

	// What the MCP panel would show right now, as JSON — asked for from logcat as `probe=mcp` (see `ClineHostEngine`).
	// Redacted by construction: transport, state and tool count per server, never a header value.
	globalThis.__clineMcpStatus = function () {
		if (!entry) {
			return JSON.stringify({ attached: false, servers: [], error: "host not started" });
		}
		try {
			return JSON.stringify(entry.mcpStatus());
		} catch (error) {
			return JSON.stringify({ attached: false, servers: [], error: String((error && error.message) || error) });
		}
	};

	// Said once, not per phase: an app build older than the `onTurnState` bridge cannot keep a minimized turn on a CPU,
	// and "the agent stopped answering after I switched apps" is otherwise impossible to trace back to that.
	let keepAliveBridgeWarned = false;

	globalThis.__clineHost = {
		start: function (seedJson) {
			const core = loadCoreBundle();
			/* Cline provider wind-down: the extension retires the Cline provider behind one
			 * multivariate PostHog flag (`ext-cline-provider-stage` — paused | warning | removed),
			 * and this is the phone's copy of that mechanism, built on the SDK's own flags service
			 * inside the core bundle. The stage rides every state frame (`clineProviderStage`), and
			 * `checkGate` refuses starts, resumes and edits once the flag reaches "removed". Without
			 * a PostHog key baked into the bundle — or a bundle older than this feature — there is
			 * no port and the app runs with full functionality, exactly as before the retirement. */
			let providerFlags;
			if (core && typeof core.createClineProviderFlags === "function") {
				try {
					providerFlags = core.createClineProviderFlags({
						logger: {
							log: function (message) {
								native.log("info", "[flags] " + message);
							},
							error: function (message, meta) {
								var detail =
									meta && meta.error
										? " " + String((meta.error && meta.error.message) || meta.error)
										: "";
								native.log("error", "[flags] " + message + detail);
							},
						},
					});
				} catch (error) {
					native.log("warn", "[flags] feature flags unavailable: " + String(error));
				}
			}
			// Rules, skills and workflows live where this process cannot read; give the SDK a reader that can.
			installWorkspaceFsReader(core);
			const mcp = createMcpRuntime(core);
			if (core && typeof core.listProviderListings !== "function") {
				// The provider picker's whole list comes from this export, so name the missing export and show what the
				// bundle does carry rather than letting the page render an empty dropdown with no explanation.
				native.log(
					"warn",
					"[boot] core bundle exports no listProviderListings(): " + Object.keys(core).slice(0, 12).join(","),
				);
			}
			if (core && typeof core.listProviderListings === "function") {
				// Cache every provider's default model as soon as the registry is readable, so a save that switches to a
				// provider this device has never configured can fill one in without waiting for anyone to open the picker.
				// Registry metadata only — no network, and nothing blocks on it landing.
				core.listProviderListings().then(rememberProviderDefaults, function (error) {
					native.log("warn", "[provider] default models unavailable: " + String(error));
				});
			}
			return hostModule
				.startHost({
					bridge: {
						postToWebView: function (json) {
							if (probeWaiters.size > 0) {
								// A debug probe is waiting on one of these ids; hand it the reply it asked for.
								try {
									const frame = JSON.parse(json);
									if (frame && frame.grpc_response) {
										resolveProbe(frame.grpc_response);
									}
								} catch (error) {
									// A frame that will not parse is not a reply; the page still gets it untouched.
								}
							}
							const digest = summarizeFrame(json);
							recentFrames.push({ at: Date.now(), digest });
							if (recentFrames.length > RECENT_FRAMES) {
								recentFrames.shift();
							}
							if (digest.kind === "error") {
								native.log("warn", "[frame] " + JSON.stringify(digest));
							} else if (digest.kind === "state" && digest.count !== lastMessageCount) {
								lastMessageCount = digest.count;
								native.log("info", "[frame] transcript rows=" + digest.count + " last=" + JSON.stringify(digest.last));
							}
							native.postToWebView(json);
						},
						// A tapped attachment, streamed: the host opens a session — which answers with the phone
						// path the copy will live at — then pushes image chunks in or lets a transfer land on disk,
						// and closes the session, which is what raises Android's default app for the type. An app
						// build from before these callbacks leaves it undefined and the host says so instead of
						// failing silently.
						attachmentStreams:
							typeof native.beginAttachmentStream === "function"
								? {
										begin: function (sessionId, fileName, mime, totalBytes) {
											return native.beginAttachmentStream(sessionId, fileName, mime, totalBytes || 0);
										},
										sink: function (destPath) {
											return native.receiveAttachmentSink(destPath);
										},
										push: function (sessionId, dataBase64) {
											return native.pushAttachmentChunk(sessionId, dataBase64);
										},
										end: function (sessionId) {
											return native.endAttachmentStream(sessionId);
										},
										abort: function (sessionId) {
											return native.abortAttachmentStream(sessionId);
										},
									}
								: undefined,
						log: function (level, message) {
							native.log(level, message);
						},
					},
					// The settings panel reads the current provider out of the state snapshot; seeding it here means the
					// form opens showing what is configured instead of an empty one, and a device that has a provider
					// no longer claims to be new.
					seed: seedWithSetupState(JSON.parse(seedJson)),
					// Finishing the welcome flow happens in the webview. Writing it down is what stops the next launch
					// from reading a fresh seed and opening onboarding over a working app.
					persistWelcomeCompleted: writeWelcomeCompleted,
					// Same for the AutoApproveBar: a permission granted here has to be the permission the next launch
					// starts with, or the bar resets to defaults and every tool asks again.
					persistAutoApprovalSettings: writeAutoApprovalSettings,
					// Everything else the settings screens change — toggles, Plan/Act, dismissed banners, favorited
					// models — lands in `settings.json`, read back into the seed on the next launch.
					persistSettings: writeStoredSettings,
					/* Every turn-phase change, reported up to Kotlin, which owns the foreground service that keeps this
					 * runtime on a CPU while the app is minimized (app/.../ClineForegroundService.kt). Keyed to
					 * `HostStartOptions.onTurnState` in javet-entry.ts: under any other name it is dropped without a word,
					 * and a backgrounded turn then quietly stops making progress mid-sentence. An app build from before this
					 * callback says so once instead of leaving the user with a silent agent.
					 */
					onTurnState: function (phase, notify) {
						if (typeof native.onTurnState !== "function") {
							if (!keepAliveBridgeWarned) {
								keepAliveBridgeWarned = true;
								native.log(
									"warn",
									"[boot] this app build has no onTurnState bridge: a minimized turn keeps no wake lock",
								);
							}
							return;
						}
						try {
							// `notify` is Cline's own alert preference, carried so the app can keep a turn alive without
							// making a sound for someone who turned alerts off. Anything but an explicit false alerts,
							// which is what this boundary did before the flag existed.
							native.onTurnState(String(phase || ""), notify !== false);
						} catch (error) {
							native.log("warn", "[boot] reporting the turn phase failed: " + String(error));
						}
					},
					// Two things only the app can do. The runtime has no browser and no clipboard, so `UiService/openUrl`,
					// `WebService/openInBrowser` and `FileService/copyToClipboard` cross into Kotlin here; without them
					// those RPCs answer "this build cannot", which is a limitation rather than a broken app.
					openExternal: function (url) {
						native.openUrl(url);
					},
					copyToClipboard: function (text) {
						native.copyText(text);
					},
					// `openFile` is deliberately NOT passed. A tapped filename names a file on the execution target —
					// Termux's private storage, which no Uri the app can mint resolves and which Chrome's `file://`
					// guard refuses — so a Kotlin round trip could not open it either. The host answers both FileService
					// open RPCs itself through `termux-open` (see android/host/src/exec/open-file.ts); overriding that
					// would mean adding an option here, a Kotlin method, and nothing the host cannot already do.
					shell: { runCommand: runCommand },
					target: paths.targetJson ? JSON.parse(paths.targetJson) : undefined,
					// Bulk file transfer over loopback (see "bulk transfer" above). Undefined on an app build with no
					// listener, and then the host keeps using chunked writes — a slower path, not a broken one.
					transfer: createTransferBridge(),
					// SFTP for a workspace on another machine (see "sftp transfer" above). Undefined on an app build with
					// no sftp client, and then that workspace keeps the chunked path it always had.
					sftp: createSftpBridge(),
					// Supplied when the APK carries cline-core.cjs (see loadCoreBundle above); with none,
					// task RPCs answer "no agent client attached" and nothing else changes.
					newCore: core ? core.newCore : undefined,
					/* Manual context compaction (`/compact`, the task header's compact button): the SDK's
					 * manual-mode compaction runner from the core bundle, keyed to `HostStartOptions.manualCompaction`
					 * in javet-entry.ts. With no bundle — or one older than this feature — `SlashService/condense`
					 * still answers, with the desktop's "Compaction is not supported by this runtime yet" info row,
					 * instead of failing silently.
					 */
					...(core && typeof core.compactSessionMessages === "function"
						? { manualCompaction: core.compactSessionMessages }
						: {}),
					// The provider picker lists whatever the SDK registry inside that bundle knows. With no bundle the
					// host answers an empty list, and the page says "no providers" instead of showing a blank dropdown.
					...(core && typeof core.listProviderListings === "function"
						? {
								// Keyed to `HostStartOptions.providerListings` in javet-entry.ts. Handing it over under the
								// bundle's own export name is dropped silently, and the picker renders empty.
								providerListings: function () {
									return core.listProviderListings();
								},
							}
						: {}),
					// `apply_patch` needs both halves at once: the patch engine, which lives inside the core bundle, and a
					// filesystem on this side that moves bytes to Termux / the SSH host. The host builds the second and hands
					// it back through this factory (android/host/src/exec/patch-fs.ts). Keyed to `HostStartOptions.applyPatch`
					// rather than the bundle's export name — an unknown key is dropped without a word, and the tool would
					// quietly stay disabled (which for a GPT/Codex model means no file-writing tool at all).
					...(core && typeof core.createApplyPatchExecutorForTarget === "function"
						? {
								applyPatch: function (fs) {
									return core.createApplyPatchExecutorForTarget(fs);
								},
							}
						: {}),
					/* Cline account sign-in: the WorkOS device flow. The bundle asks for a code and polls for the
					 * token; the app supplies the two things this runtime has no way to do itself — open a browser
					 * (`openExternal`, below) and make a socket call (`clineFetch`, because the runtime's own fetch
					 * never settles). Keyed to `HostStartOptions.clineAccount` in javet-entry.ts: an unknown key is
					 * dropped without a word, and onboarding quietly goes back to "this build cannot sign in".
					 */
					...(core && typeof core.startClineDeviceLogin === "function" && typeof core.completeClineDeviceLogin === "function"
						? {
								clineAccount: {
									start: function () {
										return core.startClineDeviceLogin(clineFetch);
									},
									complete: function (device) {
										return core.completeClineDeviceLogin({
											deviceCode: device.deviceCode,
											expiresInSeconds: device.expiresInSeconds,
											pollIntervalSeconds: device.pollIntervalSeconds,
											fetch: clineFetch,
										});
									},
									// Both of these read `providers.json` through the SDK's own manager; a bundle older
									// than this feature answers "signed out" rather than throwing at boot.
									read: function () {
										return typeof core.readClineAccount === "function" ? core.readClineAccount() : null;
									},
									clear: function () {
										return typeof core.clearClineAccount === "function" ? core.clearClineAccount() : false;
									},
								},
							}
						: {}),
					/* Model catalogs: what every picker on the page reads (`ModelsService/resolveProviderModels`) and the
					 * curated lists behind the Cline / ClinePass featured cards. The SDK resolves them inside the core
					 * bundle; the credential and endpoint of the provider being asked about come from this host's own file,
					 * so a self-hosted endpoint lists its real models rather than a guess. Keyed to
					 * `HostStartOptions.providerModels` / `.clineRecommendedModels` in javet-entry.ts — handed over under
					 * any other name they are dropped silently and the pickers go back to "no catalog", which for ClinePass
					 * (a card grid with no manual entry) means nothing to choose.
					 */
					...(core && typeof core.resolveProviderModelCatalog === "function"
						? {
								providerModels: function (providerId) {
									const stored = readProviderSelection();
									const sameProviderEntry = stored && hostModule.sameProvider(stored.providerId, providerId);
									return core.resolveProviderModelCatalog({
										providerId: providerId,
										fetch: clineFetch,
										...(sameProviderEntry && stored.apiKey ? { apiKey: stored.apiKey } : {}),
										...(sameProviderEntry && stored.baseUrl ? { baseUrl: stored.baseUrl } : {}),
										...(sameProviderEntry && stored.modelId ? { modelId: stored.modelId } : {}),
									});
								},
							}
						: {}),
					...(core && typeof core.clineRecommendedModels === "function"
						? {
								clineRecommendedModels: function () {
									return core.clineRecommendedModels(clineFetch);
								},
							}
						: {}),
					/* Whether the SDK holds a credential for a provider — `readProviderConfig`'s `hasAccessToken`, which is
					 * what decides whether the ClinePass panel shows an account card or a sign-in prompt. Absence of this
					 * export reports "not signed in", never an error, so an older bundle degrades to the old behaviour. */
					...(core && typeof core.storedProviderAuth === "function"
						? {
								storedProviderAuth: function (providerId) {
									return core.storedProviderAuth(providerId) || {};
								},
							}
						: {}),
					/* The wind-down stage + gate. Keyed to `HostStartOptions.clineProviderFlags` in
					 * javet-entry.ts: the cached stage seeds the first state frame (so onboarding and
					 * the retirement UI are right from the first paint, offline included), the refresh
					 * lands the fresh one, and the gate refuses Cline-provider starts once the flag
					 * reaches "removed". Handed over under any other name it is dropped without a
					 * word, and the app silently runs ungated. */
					...(providerFlags ? { clineProviderFlags: providerFlags } : {}),
					// The MCP runtime only exists when the core bundle does, since that is where its client lives. Without it
					// the host still serves the MCP panel — an empty list, and a sentence for each edit.
					...(mcp ? { mcp: mcp } : {}),
					...(mcp && mcp.settingsPath ? { mcpSettingsPath: mcp.settingsPath } : {}),
					provider: {
						selection: readProviderSelection,
						saveSelection: saveProviderPatch,
						// Every provider HTTP this process makes goes through the app: the runtime's own sockets
						// never fire (see the http bridge above). The SDK passes it to the AI gateway as-is.
						fetch: clineFetch,
						// Cline's real system prompt comes from the core bundle; without it the model would
						// be told nothing about the tools it is being handed.
						...(core && typeof core.buildSystemPrompt === "function"
							? {
									systemPrompt: function (context) {
										return core.buildSystemPrompt(context);
									},
								}
							: {}),
					},
				})
				.then(
					function (started) {
						entry = started;
						native.onStarted(JSON.stringify({ ok: true, agentAttached: started.agentAttached() }));
						replayEarlyFrames();
						return true;
					},
					function (error) {
						native.onStarted(
							JSON.stringify({
								ok: false,
								error: String(error && error.message ? error.message : error),
							}),
						);
						// Nothing can answer these now; say so once instead of on every frame.
						if (earlyFrames.length > 0) {
							native.log("warn", "[boot] dropped " + earlyFrames.length + " buffered frames: host failed to start");
							earlyFrames.length = 0;
						}
						return false;
					},
				);
		},

		/** What Kotlin needs to know about the boot state when something looks stuck. */
		state: function () {
			return {
				started: !!entry,
				disposed: disposed,
				bufferedFrames: earlyFrames.length,
				agentAttached: entry ? entry.agentAttached() : false,
				coreBundle: !!paths.coreBundle,
				// MCP needs that bundle for its client, so these two travel together; `probe=mcp` has the server detail.
				mcpAttached: !!mcpRuntime,
				providerFile: providerPath,
				clineDir: typeof process !== "undefined" && process.env ? process.env.CLINE_DIR : undefined,
				// Redacted on purpose: this reaches Logcat, so only the shape of the credential appears.
				provider: hostModule.providerStatus(readProviderSelection()),
			};
		},

		/* Re-emit the whole state snapshot to every current subscriber. The app asks for this on
		 * resume when its hidden-page frame queue had to evict frames (EarlyFrameQueue in
		 * MainActivity): state snapshots carry transcript deltas now (SnapshotEmitter in
		 * host-state.ts), so an evicted frame is a row change nothing would resend — the page would
		 * keep a stale tool row or a missing paragraph — and only a whole snapshot repairs what it
		 * missed. Keyed to `HostEntryPoint.resyncState` in javet-entry.ts; a host that has not
		 * started has no subscribers to repair, so it is a no-op rather than an error. */
		resync: function () {
			if (!entry) {
				return;
			}
			entry.resyncState();
		},

		/* The resume repair's stronger tier, for when MainActivity.verifyPageCaughtUp finds the page
		 * behind the store even after the first resync: settle the reseed this resume started (the
		 * store is a cache of the runtime's session file, and a slow or failed reseed read is how a
		 * page ends up behind a store the check would otherwise call "current"), then raise the
		 * transcript fence so the page replaces its replica with exactly what the store holds — what
		 * reopening a task does, minus the reload. Keyed to `HostEntryPoint.hardResyncState` in
		 * javet-entry.ts, guarded like [resync] above: a host that has not started has nothing to
		 * repair, and a bundle older than this call must not throw mid-repair. */
		hardResync: function () {
			if (!entry || typeof entry.hardResyncState !== "function") {
				return;
			}
			// Fire-and-forget from Kotlin's side; never let a rejection die unobserved — the repair is
			// best effort, and the app's own rebuild fallback covers a hard resync that threw.
			Promise.resolve(entry.hardResyncState()).catch(function (error) {
				native.log("warn", "[boot] hard resync failed: " + String((error && error.message) || error));
			});
		},

		/* Read-only diagnostics for the resume caught-up check (MainActivity.verifyPageCaughtUp): the
		 * store's live transcript row count and why the last reseed answered what it answered. The
		 * check compares the page's replica against the store's truth, not against the count of the
		 * last snapshot the page applied — a repair frame that never reached the page leaves those
		 * two equal and the check would answer "current" over a stale screen. Keyed to
		 * HostEntryPoint in javet-entry.ts and guarded like [resync]: a bundle older than these must
		 * not throw mid-repair, and -1 / "" are the "unknown" answers the caller falls back on. */
		storeRowCount: function () {
			if (!entry || typeof entry.storeRowCount !== "function") {
				return -1;
			}
			return entry.storeRowCount();
		},
		lastReseedVerdict: function () {
			if (!entry || typeof entry.lastReseedVerdict !== "function") {
				return "";
			}
			return String(entry.lastReseedVerdict());
		},

		receive: function (json) {
			if (!entry) {
				if (disposed) {
					native.log("warn", "[boot] frame dropped: host has been disposed");
					return;
				}
				if (earlyFrames.length >= MAX_EARLY_FRAMES) {
					native.log("warn", "[boot] frame buffer full; dropping the oldest frame");
					earlyFrames.shift();
				}
				earlyFrames.push(json);
				return;
			}
			entry.receive(json);
		},

		dispose: function () {
			const current = entry;
			entry = null;
			disposed = true;
			earlyFrames.length = 0;
			pendingCommands.clear();
			// A coalescing interval owned by the agent must outlive it, or it keeps firing into a host
			// that can no longer answer and nobody clears the queue again.
			timers.clear();
			return current ? current.dispose() : undefined;
		},
	};
})();
