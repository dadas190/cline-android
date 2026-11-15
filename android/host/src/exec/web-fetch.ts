/**
 * The `fetch_web_content` executor for Android.
 *
 * Without one the SDK falls back to its built-in implementation
 * (`sdk/packages/core/src/extensions/tools/executors/web-fetch.ts`), which calls **global `fetch`** — and a
 * global fetch never settles in Javet's Android Node build, because nothing pumps the libuv loop that drives
 * its sockets (`android/README.md`, "libuv never runs"). The tool then sits until its own 30 s timeout aborts
 * it, so every web fetch costs half a minute and fails. Host executors are spread *over* the SDK defaults
 * (`extensions/tools/index.ts`), so supplying this one replaces that path entirely.
 *
 * It takes the same bridged `fetch` the provider uses — Kotlin performs the I/O on its own threads — so page
 * fetches and model calls travel the identical route, with identical timeout and cancellation behaviour.
 *
 * The SDK's built-in also converts HTML to text; that helper is module-private, so the equivalent lives here.
 * It is deliberately simple: this feeds a model, not a browser.
 */

import type { HostFetch } from "../agent/provider-config";

/** Mirrors `WebFetchExecutor` from `@cline/core`: `(url, prompt, context) => string`. */
export type HostWebFetchExecutor = (
	url: string,
	prompt: string,
	context: { signal?: AbortSignal },
) => Promise<string>;

export interface HostWebFetchOptions {
	/** The bridged fetch; the runtime's own cannot complete a socket here. */
	fetch: HostFetch;
	/** @default 30_000 — matches the SDK's built-in so behaviour is comparable across hosts. */
	timeoutMs?: number;
	/**
	 * Refuse responses larger than this. The transport hands back text, so the cap protects against a page
	 * that would otherwise be decoded in full and then truncated; a `content-length` over the cap fails
	 * before reading the body.
	 * @default 2_000_000 (2 MB) — half the SDK's 5 MB, because this runs on a phone.
	 */
	maxResponseBytes?: number;
	userAgent?: string;
}

/** The narrow slice of `Response` this executor reads; keeps tests free of a real Response. */
interface FetchResponseLike {
	ok?: boolean;
	status?: number;
	statusText?: string;
	headers?: { get?(name: string): string | null };
	text?(): Promise<string>;
}

/** Bodies are truncated to this many characters before they reach the model. */
const MAX_TEXT_CHARS = 100_000;

/** Minimal entity decoding — enough for prose, not a spec-compliant parser. */
function decodeEntities(text: string): string {
	return text
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#(\d+);/g, (_, digits: string) => String.fromCharCode(Number.parseInt(digits, 10)))
		.replace(/&#x([0-9a-f]+);/gi, (_, digits: string) =>
			String.fromCharCode(Number.parseInt(digits, 16)),
		);
}

/** Strip markup to prose: drop scripts/styles/comments, break blocks, remove tags, collapse whitespace. */
export function htmlToText(html: string): string {
	return decodeEntities(
		html
			.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
			.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/<(p|div|br|hr|h[1-6]|li|tr|section|article)[^>]*>/gi, "\n")
			.replace(/<[^>]+>/g, " ")
			.replace(/[ \t]+/g, " ")
			.replace(/\n[ \t]+/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim(),
	);
}

function headerValue(response: FetchResponseLike | undefined, name: string): string | null {
	const headers = response?.headers;
	if (typeof headers?.get !== "function") {
		return null;
	}
	try {
		return headers.get.call(headers, name);
	} catch {
		// Duck-typed responses in tests may expose an unbound `get`.
		return null;
	}
}

/**
 * Build the executor. Returns readable text rather than throwing wherever possible: an executor that throws
 * surfaces as a tool error row with no explanation, and the model cannot recover from "fetch failed".
 */
export function createHostWebFetchExecutor(options: HostWebFetchOptions): HostWebFetchExecutor {
	const timeoutMs = options.timeoutMs ?? 30_000;
	const maxResponseBytes = options.maxResponseBytes ?? 2_000_000;
	const userAgent = options.userAgent ?? "Mozilla/5.0 (Android; Cline)";

	return async (url, _prompt, context) => {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return `Invalid URL: ${url}`;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return `Unsupported protocol ${parsed.protocol} for ${url}; only http and https work here.`;
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const onAbort = () => controller.abort();
		if (context?.signal) {
			if (context.signal.aborted) {
				clearTimeout(timer);
				return `Fetch of ${url} was cancelled before it started.`;
			}
			context.signal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			const response = (await options.fetch(url, {
				method: "GET",
				headers: {
					"User-Agent": userAgent,
					Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7",
					"Accept-Language": "en-US,en;q=0.9",
				},
				redirect: "follow",
				signal: controller.signal,
			})) as FetchResponseLike | undefined;

			const status = typeof response?.status === "number" ? response.status : 0;
			const declared = Number(headerValue(response, "content-length") ?? NaN);
			if (Number.isFinite(declared) && declared > maxResponseBytes) {
				return `${url} is ${declared} bytes, over the ${maxResponseBytes}-byte limit for this device. Fetch a smaller page, or use a shell command to download it.`;
			}

			const raw = typeof response?.text === "function" ? await response.text() : "";
			if (response?.ok === false || status >= 400) {
				const detail = htmlToText(raw).slice(0, 500);
				return `HTTP ${status}${response?.statusText ? ` ${response.statusText}` : ""} for ${url}.${detail ? `\n${detail}` : ""}`;
			}

			const contentType = headerValue(response, "content-type") ?? "";
			const looksHtml = contentType.includes("html") || /^\s*</.test(raw);
			const text = (looksHtml ? htmlToText(raw) : raw).slice(0, MAX_TEXT_CHARS);
			if (!text.trim()) {
				return `${url} returned HTTP ${status} with no readable text (${raw.length} bytes, content-type ${contentType || "unknown"}).`;
			}
			const truncated = raw.length > MAX_TEXT_CHARS ? "\n[truncated]" : "";
			return `${url} (HTTP ${status}, ${contentType || "text"}):\n\n${text}${truncated}`;
		} catch (error) {
			if (controller.signal.aborted) {
				return context?.signal?.aborted
					? `Fetch of ${url} was cancelled.`
					: `Fetch of ${url} timed out after ${timeoutMs} ms.`;
			}
			return `Failed to fetch ${url}: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			clearTimeout(timer);
			context?.signal?.removeEventListener?.("abort", onAbort);
		}
	};
}
