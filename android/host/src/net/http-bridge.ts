/**
 * The HTTP bridge: `fetch` for a runtime that cannot do socket I/O.
 *
 * Javet's Android Node build never pumps the libuv event loop, so its `fetch` never settles — no response, no
 * rejection, no timeout (`android/README.md`, "libuv never runs"). Everything the agent sends to a provider
 * therefore goes out through the app: JS calls `ClineNative.requestHttp(id, json)`, Kotlin performs the request
 * on its own thread and answers with `__clineHttpHead` / `__clineHttpChunk` (base64) / `__clineHttpEnd` /
 * `__clineHttpFail`. This module owns the JS half — the promise, the response object and the byte queue — so
 * that the interesting parts are testable rather than buried in `assets/host/boot.js`.
 *
 * Three things this deliberately gets right, because each was a real defect when it lived inline:
 *
 * 1. **Backpressure.** Kotlin reads the socket as fast as it can; the host thread runs one callback at a time
 *    and also carries webview frames, so an unbounded stream of chunks starves everything else and buffers the
 *    whole response. JS therefore counts queued bytes and asks Kotlin to stop/start reading (`pauseHttp` /
 *    `resumeHttp`) around a high/low water mark.
 * 2. **Cancellation is distinguishable.** A cancelled turn must reject with `name === "AbortError"`, or the SDK
 *    reports a user-initiated cancel as a provider failure.
 * 3. **Bodies keep their bytes.** Stringifying a `Uint8Array` produces `"[object Object]"`, which silently
 *    corrupts any non-text request (image attachments, for instance). Binary bodies travel base64-encoded.
 */

import type { HostFetch } from "../agent/provider-config";

/** What the app provides. Everything is strings in / Unit out — see `ClineNativeBridge.kt`. */
export interface HttpBridgeNative {
	/** Start a request. `requestJson` is `{ method, url, headers, body?, bodyBase64? }`. */
	requestHttp(id: string, requestJson: string): void;
	/** Abandon a request; Kotlin disconnects and stops calling back for that id. */
	cancelHttp(id: string): void;
	/** Optional: stop delivering chunks (the socket read blocks until `resumeHttp`). */
	pauseHttp?(id: string): void;
	/** Optional: resume delivery after `pauseHttp`. */
	resumeHttp?(id: string): void;
	log?(level: "info" | "warn" | "error", message: string): void;
}

export interface HttpBridgeOptions {
	/** Ask Kotlin to stop reading above this many undelivered bytes. @default 1 MiB */
	highWaterBytes?: number;
	/** Resume once the queue drains below this. @default 256 KiB */
	lowWaterBytes?: number;
}

/** The bridge's surface: one fetch plus the four callbacks Kotlin invokes, and a diagnostic. */
export interface HttpBridge {
	fetch: HostFetch;
	head(id: string, headJson: string): void;
	chunk(id: string, base64: string): void;
	end(id: string): void;
	fail(id: string, message: string): void;
	/** JSON summary of in-flight requests — what the `frames`/`net` probes print. */
	pending(): string;
}

interface ResponseHead {
	status?: number;
	statusText?: string;
	url?: string;
	headers?: Record<string, string>;
}

interface PendingRequest {
	id: string;
	chunks: Uint8Array[];
	queuedBytes: number;
	controller: { enqueue(chunk: Uint8Array): void; close(): void; error(error: unknown): void } | null;
	/** The response body stream, built in `fetch` before Kotlin has seen the request. */
	stream?: unknown;
	started: boolean;
	ended: boolean;
	head?: ResponseHead;
	failure?: string;
	resolve?: (response: unknown) => void;
	reject?: (error: unknown) => void;
	paused: boolean;
	signal?: AbortSignal;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decode a base64 chunk. `Buffer` exists in the Javet Node build; the manual path keeps this testable anywhere. */
export function base64ToBytes(base64: string): Uint8Array {
	if (typeof Buffer !== "undefined") {
		return new Uint8Array(Buffer.from(base64 || "", "base64"));
	}
	const clean = (base64 || "").replace(/[^A-Za-z0-9+/]/g, "");
	const byteLength = Math.floor((clean.length * 3) / 4);
	const bytes = new Uint8Array(byteLength);
	let buffer = 0;
	let bits = 0;
	let at = 0;
	for (const char of clean) {
		buffer = (buffer << 6) | BASE64_ALPHABET.indexOf(char);
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			bytes[at++] = (buffer >> bits) & 0xff;
		}
	}
	return bytes;
}

/** Encode a request body. Same `Buffer` fast path as `base64ToBytes`. */
export function bytesToBase64(bytes: Uint8Array): string {
	if (typeof Buffer !== "undefined") {
		return Buffer.from(bytes).toString("base64");
	}
	let output = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const b0 = bytes[i] ?? 0;
		const b1 = i + 1 < bytes.length ? bytes[i + 1] : undefined;
		const b2 = i + 2 < bytes.length ? bytes[i + 2] : undefined;
		output += BASE64_ALPHABET[b0 >> 2];
		output += BASE64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
		output += b1 === undefined ? "=" : BASE64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
		output += b2 === undefined ? "=" : BASE64_ALPHABET[b2 & 0x3f];
	}
	return output;
}

/** `Error` with the name fetch callers check for. */
function abortError(): Error {
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}

/** Headers as a plain object; fetch accepts arrays, Maps and objects alike. */
function headerRecord(headers: unknown): Record<string, string> {
	const record: Record<string, string> = {};
	if (!headers || typeof headers !== "object") {
		return record;
	}
	const iterable = headers as {
		forEach?: (callback: (value: unknown, key: string) => void) => void;
	};
	if (typeof iterable.forEach === "function") {
		iterable.forEach((value, key) => {
			record[String(key)] = Array.isArray(value) ? value.join(", ") : String(value);
		});
		return record;
	}
	for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
		record[key] = Array.isArray(value) ? value.join(", ") : String(value);
	}
	return record;
}

/**
 * Does this request expect a response that stays open?
 *
 * `text/event-stream` is the only transport here with an idle period: a provider's streamed completion keeps bytes coming,
 * while an MCP SSE channel can go quiet for minutes between server-initiated messages. Matching on the header rather than
 * the URL means a server at any host gets stream handling, and a normal JSON call to that same host does not.
 */
function acceptsEventStream(headers: Record<string, string>): boolean {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === "accept" && /text\/event-stream/i.test(value)) {
			return true;
		}
	}
	return false;
}

/**
 * The request body, in whichever of the two transports fits.
 *
 * `undefined` means "unsupported", and the caller turns that into a rejection: sending `String(body)` for a
 * `Uint8Array` would put the literal text `[object Object]` on the wire, which is worse than failing loudly.
 */
export function bodyPayload(
	body: unknown,
): { body?: string; bodyBase64?: string } | { unsupported: string } {
	if (body === undefined || body === null) {
		return {};
	}
	if (typeof body === "string") {
		return { body };
	}
	if (body instanceof Uint8Array) {
		return { bodyBase64: bytesToBase64(body) };
	}
	if (body instanceof ArrayBuffer) {
		return { bodyBase64: bytesToBase64(new Uint8Array(body)) };
	}
	if (ArrayBuffer.isView(body)) {
		const view = body as ArrayBufferView;
		return { bodyBase64: bytesToBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)) };
	}
	// Numbers, booleans and `URLSearchParams` stringify meaningfully. Everything else is refused: a plain
	// object would go out as the literal text `[object Object]`, and a stream cannot be sent at all through a
	// single JSON callback, so silently coercing either would corrupt the request.
	if (typeof body === "number" || typeof body === "boolean" || typeof body === "bigint") {
		return { body: String(body) };
	}
	if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
		return { body: body.toString() };
	}
	return {
		unsupported: `Unsupported request body of type ${Object.prototype.toString.call(body)}: this transport sends text or bytes, not streams.`,
	};
}

/**
 * Rebuild a `Response` from the head plus the byte stream. A real `Response` is preferred — every code path in
 * the SDK already handles one — and the duck-typed twin covers a runtime that ships without it.
 */
function makeResponse(head: ResponseHead, bodyStream: unknown, request: PendingRequest): unknown {
	const status = typeof head.status === "number" ? head.status : 0;
	if (typeof Response === "function") {
		try {
			return new Response(bodyStream as ReadableStream, {
				status,
				statusText: head.statusText || "",
				headers: head.headers || {},
			});
		} catch (error) {
			// Fall through to the duck-typed response rather than losing the request.
		}
	}
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(head.headers || {})) {
		headers[key.toLowerCase()] = String(value);
	}
	const collect = (): Uint8Array => {
		const parts = request.chunks.slice();
		const total = parts.reduce((sum, part) => sum + part.length, 0);
		const merged = new Uint8Array(total);
		let at = 0;
		for (const part of parts) {
			merged.set(part, at);
			at += part.length;
		}
		return merged;
	};
	const asText = (): string =>
		typeof TextDecoder === "function"
			? new TextDecoder("utf-8").decode(collect())
			: Buffer.from(collect()).toString("utf8");
	return {
		ok: status >= 200 && status < 300,
		status,
		statusText: head.statusText || "",
		url: head.url || "",
		redirected: false,
		type: "basic",
		bodyUsed: false,
		body: bodyStream,
		headers: {
			get: (name: string) => {
				const value = headers[String(name).toLowerCase()];
				return value === undefined ? null : value;
			},
			has: (name: string) => Object.prototype.hasOwnProperty.call(headers, String(name).toLowerCase()),
			forEach: (fn: (value: string, key: string) => void) => {
				for (const [key, value] of Object.entries(headers)) {
					fn(value, key);
				}
			},
		},
		arrayBuffer: async () => collect().buffer,
		text: async () => asText(),
		json: async () => JSON.parse(asText()),
	};
}

/** Build the bridge. Kotlin settles every promise by correlation id; JS owns the state. */
export function createHttpBridge(native: HttpBridgeNative, options: HttpBridgeOptions = {}): HttpBridge {
	const highWaterBytes = options.highWaterBytes ?? 1024 * 1024;
	const lowWaterBytes = Math.min(options.lowWaterBytes ?? 256 * 1024, highWaterBytes);
	const requests = new Map<string, PendingRequest>();
	let sequence = 0;

	/** Move queued bytes into the stream while the consumer still wants them. */
	function flush(request: PendingRequest): void {
		const controller = request.controller;
		if (!controller) {
			return;
		}
		while (request.chunks.length > 0) {
			// `desiredSize` is null for a stream that never signals backpressure; treat that as "wants more".
			const desired = (controller as { desiredSize?: number | null }).desiredSize;
			if (desired !== null && desired !== undefined && desired <= 0) {
				return;
			}
			const chunk = request.chunks.shift() as Uint8Array;
			request.queuedBytes -= chunk.length;
			controller.enqueue(chunk);
		}
		recomputeWater(request);
	}

	/** Pause the socket once the queue is deep; resume when it drains. */
	function recomputeWater(request: PendingRequest): void {
		if (!request.paused && request.queuedBytes > highWaterBytes) {
			request.paused = true;
			native.pauseHttp?.(request.id);
		} else if (request.paused && request.queuedBytes <= lowWaterBytes) {
			request.paused = false;
			native.resumeHttp?.(request.id);
		}
	}

	function settleFailure(request: PendingRequest, error: unknown): void {
		request.reject?.(error);
	}

	/**
	 * The URL a `fetch` call targets, from whichever shape the caller passed.
	 *
	 * A string covers provider traffic, which is what this bridge was written against. The MCP SDK passes a **`URL`
	 * instance**, and that has `href` rather than `url` — reading only `.url` handed Kotlin an empty string, which surfaced on
	 * device as `MalformedURLException: no protocol:` with nothing pointing back to the cause. A real `Request` does carry
	 * `url`, so it is still checked first; unresolvable input stays empty and fails in Kotlin exactly as before.
	 */
	function resolveFetchUrl(input: unknown): string {
		if (typeof input === "string") {
			return input;
		}
		const candidate = input as { url?: unknown; href?: unknown } | null | undefined;
		if (typeof candidate?.url === "string" && candidate.url.length > 0) {
			return candidate.url;
		}
		if (typeof candidate?.href === "string" && candidate.href.length > 0) {
			return candidate.href;
		}
		return "";
	}

	const bridge: HttpBridge = {
		fetch(input: unknown, init?: unknown): Promise<unknown> {
			const url = resolveFetchUrl(input);
			const settings = (init || {}) as { method?: string; headers?: unknown; body?: unknown; signal?: AbortSignal };
			const id = `http-${(sequence += 1)}`;
			const request: PendingRequest = {
				id,
				chunks: [],
				queuedBytes: 0,
				controller: null,
				started: false,
				ended: false,
				paused: false,
			};

			const response = new Promise<unknown>((resolve, reject) => {
				request.resolve = resolve;
				request.reject = reject;
				if (request.failure) {
					reject(new Error(request.failure));
				}
			});

			// `start` runs synchronously, so the controller can exist before Kotlin has seen the request.
			const stream = new ReadableStream({
				start: (controller) => {
					request.controller = controller as unknown as PendingRequest["controller"];
					request.started = true;
					if (request.failure) {
						controller.error(new Error(request.failure));
						return;
					}
					flush(request);
					if (request.ended && request.chunks.length === 0) {
						controller.close();
					}
				},
				pull: () => {
					flush(request);
					recomputeWater(request);
					if (request.ended && request.chunks.length === 0) {
						request.controller?.close();
					}
				},
				cancel: () => {
					native.cancelHttp(id);
					requests.delete(id);
				},
			});
			request.stream = stream;

			if (settings.signal?.aborted) {
				// Nothing was sent; do not wake Kotlin for a request nobody wants.
				settleFailure(request, abortError());
				return response;
			}
			settings.signal?.addEventListener(
				"abort",
				() => {
					native.cancelHttp(id);
					requests.delete(id);
					request.controller?.error(abortError());
					settleFailure(request, abortError());
				},
				{ once: true },
			);

			const payload = bodyPayload(settings.body);
			if ("unsupported" in payload) {
				// Better a rejection than `[object Object]` on the wire.
				request.failure = payload.unsupported;
				request.controller?.error(new Error(payload.unsupported));
				settleFailure(request, new Error(payload.unsupported));
				return response;
			}

			const headers = headerRecord(settings.headers);
			requests.set(id, request);
			native.requestHttp(
				id,
				JSON.stringify({
					method: settings.method || "GET",
					url,
					headers,
					// A caller that accepts `text/event-stream` expects the response to stay open — MCP's SSE transport, and a
					// streamable-HTTP session listening for server-initiated messages. Kotlin's default read timeout would drop
					// it the moment the server goes quiet, which looks like a flaky server rather than a short timer. Keyed off
					// what the request asks for, not off a URL or a provider name.
					...(acceptsEventStream(headers) ? { stream: true } : {}),
					...payload,
				}),
			);
			if (request.head) {
				request.resolve?.(makeResponse(request.head, stream, request));
			}
			return response;
		},

		head(id: string, headJson: string): void {
			const request = requests.get(id);
			if (!request) {
				return;
			}
			let head: ResponseHead;
			try {
				head = JSON.parse(headJson) as ResponseHead;
			} catch (error) {
				request.failure = "malformed response head";
				settleFailure(
					request,
					new Error(`Malformed response head: ${String((error as Error)?.message ?? error)}`),
				);
				requests.delete(id);
				return;
			}
			request.head = head;
			request.resolve?.(makeResponse(head, request.stream, request));
		},

		chunk(id: string, base64: string): void {
			const request = requests.get(id);
			if (!request) {
				return;
			}
			const bytes = base64ToBytes(base64);
			request.queuedBytes += bytes.length;
			request.chunks.push(bytes);
			flush(request);
			recomputeWater(request);
		},

		end(id: string): void {
			const request = requests.get(id);
			if (!request) {
				return;
			}
			request.ended = true;
			// Close only once the queue has emptied; `pull` closes it otherwise.
			if (request.controller && request.chunks.length === 0) {
				request.controller.close();
			}
			requests.delete(id);
		},

		fail(id: string, message: string): void {
			const request = requests.get(id);
			if (!request) {
				return;
			}
			const error = new Error(String(message));
			if (request.controller) {
				request.controller.error(error);
			} else {
				request.failure = String(message);
			}
			settleFailure(request, error);
			requests.delete(id);
		},

		pending(): string {
			return JSON.stringify(
				Array.from(requests.values()).map((request) => ({
					id: request.id,
					queuedBytes: request.queuedBytes,
					chunks: request.chunks.length,
					paused: request.paused,
					started: request.started,
					ended: request.ended,
				})),
			);
		},
	};

	return bridge;
}

