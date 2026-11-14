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
					// No @cline/core bundle staged on the device yet (android/README.md, "Status"): task RPCs
					// answer "no agent client attached" until this becomes a factory loaded from a second
					// bundle. Timers no longer hold it back — boot.js above provides them.
					newCore: undefined,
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
			return { started: !!entry, disposed: disposed, bufferedFrames: earlyFrames.length };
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
