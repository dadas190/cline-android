/**
 * Tests for the loopback fixture itself.
 *
 * A device run costs a build, an install and a couple of minutes per attempt, so the thing you point the phone at has to be known
 * good before it is trusted to report on one. That matters most for the legacy SSE transport: the GET *is* the channel, POSTs carry
 * no reply body, and replies arrive on a different socket than the request that asked for them — easy to get subtly wrong, and a
 * broken handshake here reads exactly like a broken client there.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Server } from "node:http";
import { createLoopbackServer } from "../scripts/mcp-loopback-server";

let server: Server;
let base: string;

beforeAll(async () => {
	// Keep-alive off here: these tests assert on which frames arrive, and idle pings would only add timing noise.
	server = createLoopbackServer({ frame: "sse", marker: "TEST-MARKER", keepAliveMs: 0 });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("expected the fixture to listen on a TCP port");
	}
	base = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
	return new Promise<void>((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
});

interface Frame {
	event: string;
	data: string;
}

/**
 * Split a live `text/event-stream` into frames.
 *
 * Written here rather than imported: the fixture exists to be an independent second opinion, and so does its test. Comment-only
 * frames (a keep-alive) are skipped, so these assertions stay about real messages even if a server starts pinging.
 */
function frameReader(body: ReadableStream<Uint8Array>): { next: (timeoutMs?: number) => Promise<Frame | null>; cancel: () => void } {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";

	const takeFrame = (): Frame | undefined => {
		const boundary = buffer.indexOf("\n\n");
		if (boundary < 0) {
			return undefined;
		}
		const raw = buffer.slice(0, boundary);
		buffer = buffer.slice(boundary + 2);
		const lines = raw.split("\n");
		const data = lines
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (data.length === 0) {
			return undefined;
		}
		const eventLine = lines.find((line) => line.startsWith("event:"));
		return { event: eventLine ? eventLine.slice(6).trim() : "message", data };
	};

	return {
		async next(timeoutMs = 2_000): Promise<Frame | null> {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const frame = takeFrame();
				if (frame) {
					return frame;
				}
				const remaining = Math.max(deadline - Date.now(), 1);
				const read = await Promise.race([
					reader.read(),
					new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), remaining)),
				]);
				if (read === "timeout" || read.done) {
					return null;
				}
				buffer += decoder.decode(read.value, { stream: true });
			}
			return null;
		},
		cancel: () => void reader.cancel().catch(() => undefined),
	};
}

/** Open a legacy-SSE session and return its frame reader plus the POST target the server named. */
async function openSession(): Promise<{ frames: ReturnType<typeof frameReader>; endpoint: string }> {
	const response = await fetch(`${base}/sse`, { headers: { accept: "text/event-stream" } });
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toContain("text/event-stream");
	if (!response.body) {
		throw new Error("the fixture answered the SSE GET without a body");
	}
	const frames = frameReader(response.body as unknown as ReadableStream<Uint8Array>);
	const handshake = await frames.next();
	if (!handshake || handshake.event !== "endpoint") {
		throw new Error(`expected an endpoint event first, got ${JSON.stringify(handshake)}`);
	}
	return { frames, endpoint: handshake.data };
}

async function postJson(url: string, payload: unknown): Promise<{ status: number; body: string }> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
	return { status: response.status, body: await response.text() };
}

describe("legacy SSE transport", () => {
	it("opens a channel and names a same-origin POST target", async () => {
		const { frames, endpoint } = await openSession();
		// The SDK resolves this against the stream URL and rejects a different origin, so a path is what it wants.
		expect(endpoint.startsWith("/messages?sessionId=")).toBe(true);
		frames.cancel();
	});

	it("answers on the stream and gives the POST nothing but an acknowledgement", async () => {
		const { frames, endpoint } = await openSession();

		const ack = await postJson(`${base}${endpoint}`, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture-test", version: "1" } },
		});
		expect(ack.status).toBe(202);
		expect(ack.body).toBe("");

		const frame = await frames.next();
		expect(frame?.event).toBe("message");
		const parsed = JSON.parse(frame?.data ?? "{}") as { id?: number; result?: { protocolVersion?: string } };
		expect(parsed.id).toBe(1);
		expect(parsed.result?.protocolVersion).toBe("2025-06-18");
		frames.cancel();
	});

	it("carries a tool list and a tool result back over the stream", async () => {
		const { frames, endpoint } = await openSession();

		await postJson(`${base}${endpoint}`, { jsonrpc: "2.0", id: 1, method: "tools/list" });
		const listed = JSON.parse((await frames.next())?.data ?? "{}") as { result?: { tools?: { name: string }[] } };
		expect((listed.result?.tools ?? []).map((tool) => tool.name)).toEqual(["loopback_marker", "echo_text"]);

		await postJson(`${base}${endpoint}`, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "loopback_marker", arguments: {} },
		});
		const called = JSON.parse((await frames.next())?.data ?? "{}") as { result?: { content?: { text?: string }[] } };
		expect(called.result?.content?.[0]?.text).toBe("LOOPBACK_OK marker=TEST-MARKER");
		frames.cancel();
	});

	it("keeps replies in request order on a single channel", async () => {
		const { frames, endpoint } = await openSession();
		for (const id of [1, 2, 3]) {
			await postJson(`${base}${endpoint}`, { jsonrpc: "2.0", id, method: "ping" });
		}
		const ids: number[] = [];
		for (let index = 0; index < 3; index++) {
			const frame = await frames.next();
			if (!frame) {
				break;
			}
			ids.push((JSON.parse(frame.data) as { id: number }).id);
		}
		expect(ids).toEqual([1, 2, 3]);
		frames.cancel();
	});

	it("accepts a notification without emitting a frame", async () => {
		const { frames, endpoint } = await openSession();
		const ack = await postJson(`${base}${endpoint}`, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
		expect(ack.status).toBe(202);
		expect(await frames.next(150)).toBeNull();
		frames.cancel();
	});

	it("refuses an unknown session instead of black-holing the request", async () => {
		const response = await postJson(`${base}/messages?sessionId=never-opened`, { jsonrpc: "2.0", id: 1, method: "ping" });
		expect(response.status).toBe(404);
		expect(response.body).toContain("Unknown SSE session");
	});
});

describe("streamable HTTP transport", () => {
	it("still answers on the POST itself", async () => {
		const response = await fetch(`${base}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
		});
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain("event: message");
		const payload = JSON.parse(text.slice(text.indexOf("data:") + 5).trim()) as { result?: { serverInfo?: { name?: string } } };
		expect(payload.result?.serverInfo?.name).toBe("cline-loopback");
	});

	it("refuses a GET on /mcp, which streamable HTTP leaves optional", async () => {
		const response = await fetch(`${base}/mcp`);
		expect(response.status).toBe(405);
	});
});
