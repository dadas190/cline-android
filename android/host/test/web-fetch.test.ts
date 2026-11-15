/**
 * Tests for the Android `fetch_web_content` executor.
 *
 * They exist because of a fallback hazard: the SDK spreads host executors over its own defaults, so anything
 * the host does not implement runs the desktop implementation — and the default web fetch uses a global fetch
 * that never settles under Javet (`android/README.md`, "libuv never runs"). A regression here therefore does not
 * look like a broken tool; it looks like a 30-second stall followed by a failure.
 */

import { describe, expect, it } from "bun:test";
import { createHostWebFetchExecutor, htmlToText } from "../src/exec/web-fetch";

/** A `Response` with only what the executor reads, so no real Response/ReadableStream is involved. */
function fakeResponse(fields: {
	status?: number;
	statusText?: string;
	body: string;
	headers?: Record<string, string>;
}) {
	const status = fields.status ?? 200;
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(fields.headers ?? {})) {
		headers[name.toLowerCase()] = value;
	}
	return {
		ok: status >= 200 && status < 300,
		status,
		statusText: fields.statusText ?? "",
		headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
		text: async () => fields.body,
	};
}

const HTML = `<!doctype html><html><head><title>Widget Docs</title>
<script>var tracking = 1;</script><style>body{color:red}</style></head>
<body><h1>Widgets</h1><p>A widget is a small&nbsp;component &amp; it works.</p><!-- note --><div>Second block</div></body></html>`;

describe("host web fetch executor", () => {
	it("converts HTML to prose without scripts, styles or comments", async () => {
		let calledUrl = "";
		const execute = createHostWebFetchExecutor({
			fetch: async (url) => {
				calledUrl = String(url);
				return fakeResponse({ body: HTML, headers: { "content-type": "text/html" } });
			},
		});

		const result = await execute("https://example.com/docs", "summarise", {});
		expect(calledUrl).toBe("https://example.com/docs");
		expect(result).toContain("Widgets");
		expect(result).toContain("small component & it works");
		expect(result).toContain("Second block");
		expect(result).not.toContain("tracking");
		expect(result).not.toContain("color:red");
		expect(result).not.toContain("note");
		expect(result.startsWith("https://example.com/docs (HTTP 200, text/html)")).toBe(true);
	});

	it("issues a GET with a user agent and forwards the caller's abort signal", async () => {
		const seen: unknown[] = [];
		const execute = createHostWebFetchExecutor({
			fetch: async (_url, init) => {
				seen.push(init);
				return fakeResponse({ body: "plain text page" });
			},
		});

		expect(await execute("https://example.com/page", "p", {})).toContain("plain text page");
		const init = seen[0] as { method: string; headers: Record<string, string>; signal?: AbortSignal };
		expect(init.method).toBe("GET");
		expect(init.headers["User-Agent"]).toContain("Cline");
		expect(init.signal).toBeDefined();
	});

	it("reports a cancelled turn instead of hanging when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		let fetched = false;
		const execute = createHostWebFetchExecutor({
			fetch: async () => {
				fetched = true;
				return fakeResponse({ body: "never" });
			},
		});

		expect(await execute("https://example.com/x", "p", { signal: controller.signal })).toContain(
			"cancelled before it started",
		);
		expect(fetched).toBe(false);
	});

	it("names a timeout when its own deadline aborts the request", async () => {
		const execute = createHostWebFetchExecutor({
			timeoutMs: 5,
			fetch: (_url, init) =>
				new Promise((_resolve, reject) => {
					(init as { signal: AbortSignal }).signal.addEventListener("abort", () =>
						reject(new Error("aborted")),
					);
				}),
		});

		expect(await execute("https://example.com/slow", "p", {})).toContain("timed out after 5 ms");
	});

	it("surfaces a non-2xx status with a little of the body", async () => {
		const execute = createHostWebFetchExecutor({
			fetch: async () =>
				fakeResponse({
					status: 404,
					statusText: "Not Found",
					body: "<html><body>No such page</body></html>",
				}),
		});

		const result = await execute("https://example.com/gone", "p", {});
		expect(result).toContain("HTTP 404 Not Found");
		expect(result).toContain("No such page");
	});

	it("refuses an oversized page before reading it", async () => {
		let readBody = false;
		const execute = createHostWebFetchExecutor({
			maxResponseBytes: 1024,
			fetch: async () => ({
				ok: true,
				status: 200,
				headers: { get: (name: string) => (name === "content-length" ? "999999" : null) },
				text: async () => {
					readBody = true;
					return "x".repeat(999999);
				},
			}),
		});

		expect(await execute("https://example.com/huge", "p", {})).toContain("over the 1024-byte limit");
		expect(readBody).toBe(false);
	});

	it("returns a readable failure instead of throwing when transport fails", async () => {
		const execute = createHostWebFetchExecutor({
			fetch: async () => {
				throw new Error("Unable to resolve host");
			},
		});

		expect(await execute("https://example.com/down", "p", {})).toContain(
			"Failed to fetch https://example.com/down: Unable to resolve host",
		);
	});

	it("rejects bad URLs and non-http protocols without touching the network", async () => {
		let fetched = false;
		const execute = createHostWebFetchExecutor({
			fetch: async () => {
				fetched = true;
				return fakeResponse({ body: "" });
			},
		});

		expect(await execute("not a url", "p", {})).toContain("Invalid URL");
		expect(await execute("file:///etc/passwd", "p", {})).toContain("Unsupported protocol");
		expect(fetched).toBe(false);
	});

	it("keeps non-HTML bodies verbatim", async () => {
		const execute = createHostWebFetchExecutor({
			fetch: async () =>
				fakeResponse({ body: "{\"ok\":true}", headers: { "content-type": "application/json" } }),
		});

		expect(await execute("https://example.com/api", "p", {})).toContain("{\"ok\":true}");
	});
});

describe("htmlToText", () => {
	it("decodes the entities prose actually uses", () => {
		expect(htmlToText("<p>a &amp; b &lt;c&gt; &quot;d&quot; &#65; &#x42;</p>")).toBe("a & b <c> \"d\" A B");
	});
});

