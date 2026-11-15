/**
 * Tests for the HTTP bridge — the only reason a provider request completes on this runtime.
 *
 * The Javet Node build never settles its own `fetch`, so requests go out through Kotlin and come back as
 * `__clineHttp*` callbacks (`android/README.md`, "libuv never runs"). This module owns the JS half, and these
 * tests cover the three behaviours that were broken when the code lived inline in `assets/host/boot.js`:
 * backpressure (an unbounded chunk queue starves the host thread), cancellation (the SDK distinguishes
 * `AbortError` from a provider failure), and binary request bodies (stringifying bytes produced
 * `[object Object]` on the wire).
 */

import { describe, expect, it } from "bun:test";
import { base64ToBytes, bytesToBase64, createHttpBridge, type HttpBridge } from "../src/net/http-bridge";

interface FakeNative {
	bridge: HttpBridge;
	requests: { id: string; json: Record<string, unknown> }[];
	cancelled: string[];
	paused: string[];
	resumed: string[];
}

function fakeNative(highWaterBytes?: number, lowWaterBytes?: number): FakeNative {
	const fake: FakeNative = {
		requests: [],
		cancelled: [],
		paused: [],
		resumed: [],
		bridge: undefined as unknown as HttpBridge,
	};
	fake.bridge = createHttpBridge(
		{
			requestHttp: (id, json) => fake.requests.push({ id, json: JSON.parse(json) as Record<string, unknown> }),
			cancelHttp: (id) => fake.cancelled.push(id),
			pauseHttp: (id) => fake.paused.push(id),
			resumeHttp: (id) => fake.resumed.push(id),
		},
		{ ...(highWaterBytes ? { highWaterBytes } : {}), ...(lowWaterBytes ? { lowWaterBytes } : {}) },
	);
	return fake;
}

const encode = (value: string) => Buffer.from(value).toString("base64");

/** The n-th request the bridge handed to the app, failing with a readable message instead of `undefined`. */
function sent(native: FakeNative, index = 0): { id: string; json: Record<string, unknown> } {
	const request = native.requests[index];
	if (!request) {
		throw new Error(`no request reached the app (seen: ${native.requests.length})`);
	}
	return request;
}

function headOf(status = 200, extra: Record<string, unknown> = {}) {
	return JSON.stringify({ status, statusText: "", headers: { "content-type": "text/plain" }, ...extra });
}

describe("http bridge", () => {
	it("resolves a response and streams the body across chunks", async () => {
		const native = fakeNative();
		const pending = native.bridge.fetch("https://api.test/v1/chat", { method: "POST", body: "{\"hi\":1}" });
		const { id, json } = sent(native);

		expect(json.method).toBe("POST");
		expect(json.url).toBe("https://api.test/v1/chat");
		expect(json.body).toBe("{\"hi\":1}");

		native.bridge.head(id, headOf(200));
		native.bridge.chunk(id, encode("hello "));
		native.bridge.chunk(id, encode("android"));
		native.bridge.end(id);

		const response = (await pending) as Response;
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("hello android");
	});

	it("resolves the URL from a `URL` instance, not only a string", async () => {
		// The MCP SDK's streamable-HTTP transport calls fetch with a `URL`, which carries `href` and no `url`. Reading only
		// `.url` sent an empty string to Kotlin, and every remote MCP server on device failed as
		// "MalformedURLException: no protocol:" — with nothing in the message pointing at the cause.
		const native = fakeNative();
		const pending = native.bridge.fetch(new URL("http://127.0.0.1:9321/mcp"), { method: "POST", body: "{}" });
		const { id, json } = sent(native);
		expect(json.url).toBe("http://127.0.0.1:9321/mcp");
		expect(json.method).toBe("POST");

		native.bridge.head(id, headOf(200));
		native.bridge.end(id);
		const response = (await pending) as Response;
		expect(response.status).toBe(200);
	});

	it("still takes the url off a Request-shaped input", async () => {
		// A real `Request` exposes `url`, and that path predates the `URL` fix — provider traffic depends on it.
		const native = fakeNative();
		const pending = native.bridge.fetch({ url: "https://api.test/v1/chat" });
		const { id, json } = sent(native);
		expect(json.url).toBe("https://api.test/v1/chat");

		native.bridge.head(id, headOf(204));
		native.bridge.end(id);
		await pending;
	});

	it("delivers chunks that arrive before the head is read", async () => {
		const native = fakeNative();
		const pending = native.bridge.fetch("https://api.test/stream");
		const { id } = sent(native);

		native.bridge.chunk(id, encode("early"));
		native.bridge.head(id, headOf());
		native.bridge.end(id);

		expect(await (await pending as Response).text()).toBe("early");
	});

	it("cancels the app-side request and rejects with AbortError", async () => {
		const native = fakeNative();
		const controller = new AbortController();
		const pending = native.bridge.fetch("https://api.test/slow", { signal: controller.signal });

		controller.abort();

		await expect(pending).rejects.toThrow(/aborted/i);
		expect(native.cancelled).toEqual([sent(native).id]);
	});

	it("never wakes the app for a signal that is already aborted", async () => {
		const native = fakeNative();
		const controller = new AbortController();
		controller.abort();

		let name = "";
		await native.bridge.fetch("https://api.test/gone", { signal: controller.signal }).catch((error: Error) => {
			name = error.name;
		});

		expect(name).toBe("AbortError");
		expect(native.requests).toHaveLength(0);
	});

	it("sends bytes base64-encoded instead of stringifying them", async () => {
		const native = fakeNative();
		void native.bridge.fetch("https://api.test/upload", {
			method: "POST",
			body: new Uint8Array([1, 2, 3, 250]),
		});

		const json = sent(native).json;
		expect(json.body).toBeUndefined();
		expect(bytesToBase64(new Uint8Array([1, 2, 3, 250]))).toBe(Buffer.from([1, 2, 3, 250]).toString("base64"));
		expect(base64ToBytes(String(json.bodyBase64))).toEqual(new Uint8Array([1, 2, 3, 250]));
	});
	it("refuses a body it cannot carry rather than corrupting it", async () => {
		const native = fakeNative();
		let message = "";
		await native.bridge
			.fetch("https://api.test/upload", { method: "POST", body: { nested: true } })
			.catch((error: Error) => {
				message = error.message;
			});

		expect(message).toContain("Unsupported request body");
		expect(native.requests).toHaveLength(0);
	});

	it("pauses the app-side read once the backlog is deep, and resumes when it drains", async () => {
		const native = fakeNative(128, 32);
		const pending = native.bridge.fetch("https://api.test/big");
		const { id } = sent(native);
		native.bridge.head(id, headOf());

		// Nothing is reading the body yet: the first chunk goes to the stream, the rest queue up.
		for (let i = 0; i < 6; i += 1) {
			native.bridge.chunk(id, encode("x".repeat(64)));
		}
		expect(native.paused).toEqual([id]);
		native.bridge.end(id);

		const response = (await pending) as Response;
		const reader = response.body?.getReader();
		expect(reader).toBeDefined();
		let total = 0;
		if (reader) {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				total += value?.byteLength ?? 0;
			}
		}
		expect(total).toBe(64 * 6);
		expect(native.resumed.length).toBeGreaterThan(0);
		expect(JSON.parse(native.bridge.pending())).toEqual([]);
	});

	it("rejects an unresolved request when the transport fails", async () => {
		const native = fakeNative();
		const pending = native.bridge.fetch("https://api.test/down");
		const { id } = sent(native);

		native.bridge.fail(id, "UnknownHostException: api.test");
		await expect(pending).rejects.toThrow(/UnknownHostException/);
	});

	it("errors a body that is already streaming when the transport fails mid-response", async () => {
		const native = fakeNative();
		const pending = native.bridge.fetch("https://api.test/stream");
		const { id } = sent(native);
		native.bridge.head(id, headOf());
		native.bridge.chunk(id, encode("part one "));

		const response = (await pending) as Response;
		native.bridge.fail(id, "connection reset");

		const reader = response.body?.getReader();
		expect(reader).toBeDefined();
		if (reader) {
			// Erroring a stream discards chunks still sitting in it — deliberately: closing instead would let a
			// truncated SSE body look complete, and the SDK would parse a "finished" answer that never finished.
			await expect(reader.read()).rejects.toThrow(/connection reset/);
		}
	});

	it("reports the backlog for diagnostics", async () => {
		const native = fakeNative(10_000);
		void native.bridge.fetch("https://api.test/slow-body");
		const { id } = sent(native);
		native.bridge.chunk(id, encode("abcdefghij"));

		const summary = JSON.parse(native.bridge.pending()) as { id: string; queuedBytes: number }[];
		expect(summary).toHaveLength(1);
		expect(summary[0]?.id).toBe(id);
		// The stream's own queue holds the first chunk; the bridge reports what it is still holding back.
		expect(summary[0]?.queuedBytes).toBeLessThanOrEqual(10);
	});
});

describe("stream mode for long-lived responses", () => {
	// MCP's SSE transport, and a streamable-HTTP session that keeps its GET open, both sit idle between messages. Kotlin's
	// default read timeout would drop them mid-session; the bridge therefore flags the request so the app can disable it.
	it("marks a request that accepts an event stream", async () => {
		const native = fakeNative();

		void native.bridge.fetch("https://mcp.test/sse", { headers: { Accept: "text/event-stream" } });

		expect(sent(native).json.stream).toBe(true);
	});

	it("marks the mixed accept a streamable-HTTP session sends", async () => {
		const native = fakeNative();

		void native.bridge.fetch("https://mcp.test/mcp", { headers: { accept: "application/json, text/event-stream" } });

		expect(sent(native).json.stream).toBe(true);
	});

	it("leaves an ordinary JSON call unmarked, so it keeps its timeout", async () => {
		const native = fakeNative();

		void native.bridge.fetch("https://api.test/v1/chat/completions", { headers: { Accept: "application/json" } });

		expect(sent(native).json.stream).toBeUndefined();
	});
});

