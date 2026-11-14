/*
 * Boot script for the Cline Android host, evaluated inside the Javet Node runtime by
 * ClineHostEngine right after it sets:
 *
 *   globalThis.ClineNative    the Kotlin object bound with IJavetDirectCallable
 *                             (postToWebView, log, beginCommand, onStarted)
 *   globalThis.__clinePaths   { bundle: "/data/.../cline-host.cjs", targetJson: "{...}" | null }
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

	const hostModule = require(paths.bundle);
	if (typeof hostModule.startHost !== "function") {
		throw new Error("boot.js: " + paths.bundle + " does not export startHost(); rebuild android/host");
	}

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
	function resolveNewCore() {
		if (!paths.coreBundle) {
			return undefined;
		}
		try {
			const core = require(paths.coreBundle);
			if (typeof core.newCore !== "function") {
				native.log("warn", "[boot] " + paths.coreBundle + " exports no newCore(); running without an agent");
				return undefined;
			}
			native.log("info", "[boot] loaded core bundle " + paths.coreBundle);
			return core.newCore;
		} catch (error) {
			native.log("error", "[boot] core bundle failed to load: " + (error && error.stack ? error.stack : String(error)));
			return undefined;
		}
	}

	globalThis.__clineHost = {
		start: function (seedJson) {
			return hostModule
				.startHost({
					bridge: {
						postToWebView: function (json) {
							native.postToWebView(json);
						},
						log: function (level, message) {
							native.log(level, message);
						},
					},
					seed: JSON.parse(seedJson),
					shell: { runCommand: runCommand },
					target: paths.targetJson ? JSON.parse(paths.targetJson) : undefined,
					// Supplied when the APK carries cline-core.cjs (see resolveNewCore above); with none,
					// task RPCs answer "no agent client attached" and nothing else changes.
					newCore: resolveNewCore(),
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
			};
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
