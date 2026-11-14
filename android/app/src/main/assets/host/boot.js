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
					// No Android build of @cline/core yet: its local backend needs a native SQLite
					// binary for the Javet Node runtime. Task RPCs answer "no agent client
					// attached" until this becomes a factory — nothing else changes when it lands.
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
			return current ? current.dispose() : undefined;
		},
	};
})();
