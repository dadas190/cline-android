/**
 * The module `node:timers/promises` (and `timers/promises`) resolves to in the Android core bundle.
 *
 * Javet's Node runtime on Android never pumps libuv, so the builtin `setTimeout` here hands back a promise that is
 * never settled — and it does not go through `globalThis.setTimeout`, which boot.js replaces with the JS queue that
 * Kotlin drains (`assets/host/boot.js`, and `ClineHostEngine.timerTick`). Anything awaiting the builtin stops forever
 * with no error to read. That is how sign-in failed before this shim existed: the WorkOS device flow asked for a
 * code, opened the browser, got `authorization_pending` on its first poll, waited on `sleep()` — and never polled
 * again, so approving in the browser changed nothing. The SDK also awaits it in the MCP config loader, the OAuth
 * refresh lock, and the cloud publish retry.
 *
 * So the bundle gets promises built on the timer globals that do run here. Node's semantics are kept where this
 * runtime can honour them: resolve with the supplied value; reject when `options.signal` is already aborted or aborts
 * first, clearing the pending timer; `setInterval` stays an async iterable, which is what that export is in Node.
 */

type TimerOptions = { signal?: AbortSignal };

/** Node rejects an aborted wait with a DOMException named `AbortError`; Javet's V8 has no DOMException, so say it plainly. */
function abortError(reason: unknown): Error {
	if (reason instanceof Error) {
		return reason;
	}
	const error = new Error(
		typeof reason === "string" && reason ? reason : "This operation was aborted",
	);
	error.name = "AbortError";
	return error;
}

function isAborted(signal: AbortSignal | undefined): boolean {
	try {
		return signal?.aborted === true;
	} catch {
		return false;
	}
}

/**
 * `setTimeout(delay, value, { signal })` on the queue boot.js installed. The return value is a promise, like Node's —
 * not a timer id — so `await sleep(...)` resumes when Kotlin's tick fires it.
 */
export function setTimeout<T = void>(
	delayMs: number,
	value?: T,
	options: TimerOptions = {},
): Promise<T> {
	const signal = options.signal;
	return new Promise<T>((resolve, reject) => {
		if (isAborted(signal)) {
			reject(abortError(signal?.reason));
			return;
		}
		let onAbort: (() => void) | undefined;
		const timer = globalThis.setTimeout(() => {
			if (onAbort && signal?.removeEventListener) {
				signal.removeEventListener("abort", onAbort);
			}
			resolve(value as T);
		}, toDelay(delayMs));
		if (signal?.addEventListener) {
			onAbort = () => {
				globalThis.clearTimeout(timer);
				reject(abortError(signal.reason));
			};
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

/** `setImmediate(value, { signal })`: the same queue with no delay. */
export function setImmediate<T = void>(
	value?: T,
	options: TimerOptions = {},
): Promise<T> {
	return setTimeout(0, value, options);
}

/**
 * Node's `setInterval` returns an async iterable of `value`, ending when the signal aborts. Built on the same queue;
 * nothing in the bundle uses it today, and an export that threw would be a worse surprise than one that works.
 */
export function setInterval<T = void>(
	delayMs: number,
	value?: T,
	options: TimerOptions = {},
): AsyncIterableIterator<T> {
	const signal = options.signal;
	const waiting: Array<{ resolve: (result: IteratorResult<T>) => void; reject: (error: Error) => void }> = [];
	let ended = false;

	const finish = (error?: Error): void => {
		if (ended) return;
		ended = true;
		globalThis.clearInterval(ticker);
		for (const waiter of waiting.splice(0)) {
			if (error) {
				waiter.reject(error);
			} else {
				waiter.resolve({ done: true, value: undefined as never });
			}
		}
	};

	const ticker = globalThis.setInterval(() => {
		const waiter = waiting.shift();
		if (waiter) waiter.resolve({ done: false, value: value as T });
	}, toDelay(delayMs));

	if (isAborted(signal)) {
		finish(abortError(signal?.reason));
	} else if (signal?.addEventListener) {
		signal.addEventListener("abort", () => finish(abortError(signal.reason)), { once: true });
	}

	const iterator: AsyncIterableIterator<T> = {
		next: (): Promise<IteratorResult<T>> =>
			ended
				? Promise.resolve({ done: true, value: undefined as never })
				: new Promise((resolve, reject) => waiting.push({ resolve, reject })),
		return: (): Promise<IteratorResult<T>> => {
			finish();
			return Promise.resolve({ done: true, value: undefined as never });
		},
		throw: (error?: unknown): Promise<never> => {
			finish(error instanceof Error ? error : abortError(error));
			return Promise.reject(error);
		},
		[Symbol.asyncIterator]: () => iterator,
	};
	return iterator;
}

/** `scheduler.wait(delay, { signal })`, the promise-shaped form Node pairs with the timer promises. */
export const scheduler = {
	wait: (delayMs: number, options: TimerOptions = {}): Promise<void> =>
		setTimeout<void>(delayMs, undefined, options),
};

/** Node treats a missing or nonsense delay as 0; a negative one likewise fires at once. */
function toDelay(delayMs: number): number {
	return typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
}
