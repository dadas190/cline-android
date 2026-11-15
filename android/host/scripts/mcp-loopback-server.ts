#!/usr/bin/env bun
/**
 * A deliberately small MCP server, so "does the phone's MCP stack work?" can be answered against something real without
 * depending on a public endpoint staying up.
 *
 * It speaks the wire protocol by hand rather than with `@modelcontextprotocol/sdk` — that package is a dependency of
 * `sdk/packages/core`, not of this one, and an independent implementation is the better fixture anyway: a bug in the SDK
 * cannot hide behind a matching bug in our client when the two share no code.
 *
 * Usage:
 *
 *   bun scripts/mcp-loopback-server.ts --port 9321           # SSE-framed replies (what streamable HTTP usually looks like)
 *   bun scripts/mcp-loopback-server.ts --port 9321 --json    # plain application/json replies instead
 *
 * Then point the phone at it. Over USB, `adb reverse tcp:9321 tcp:9321` and add `http://127.0.0.1:9321/mcp`; from an
 * emulator that needs no reverse, use `http://10.0.2.2:9321/mcp`. Cleartext to those addresses is already permitted by
 * `app/src/main/res/xml/network_security_config.xml`. Every request prints — caller headers included, credentials masked —
 * which is how you see that a connect came from the device at all.
 *
 * The tool it exposes answers with a marker plus whatever `CLINE_LOOPBACK_MARKER` holds, so a turn can be asked to fetch a
 * value the model could not have invented.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const DEFAULT_PORT = 9321;
/** What this fixture advertises when a client names a version it has never heard of. */
const FALLBACK_PROTOCOL_VERSION = "2025-06-18";
const SERVER_INFO = { name: "cline-loopback", version: "1.0.0" } as const;

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: JsonRpcId;
	method?: string;
	params?: Record<string, unknown>;
}

function parseArgs(argv: readonly string[]): { port: number; frame: "sse" | "json"; marker: string } {
	let port = DEFAULT_PORT;
	let frame: "sse" | "json" = "sse";
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--port") {
			const value = Number(argv[++index]);
			if (!Number.isInteger(value) || value <= 0 || value > 65_535) {
				throw new Error(`--port expects a port number, got ${argv[index]}`);
			}
			port = value;
		} else if (arg === "--json") {
			frame = "json";
		} else if (arg === "--sse") {
			frame = "sse";
		}
	}
	return { port, frame, marker: process.env.CLINE_LOOPBACK_MARKER?.trim() || "none" };
}

/** Header names whose values must never reach the terminal. */
const SECRET_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "api-key"]);

function describeHeaders(message: IncomingMessage): string {
	const shown: string[] = [];
	for (const [name, value] of Object.entries(message.headers)) {
		if (value === undefined) {
			continue;
		}
		const rendered = SECRET_HEADERS.has(name.toLowerCase())
			? "[set]"
			: Array.isArray(value)
				? value.join(",")
				: value;
		shown.push(`${name}=${rendered}`);
	}
	return shown.sort().join(" ");
}

function readBody(message: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		message.on("data", (chunk: Buffer) => chunks.push(chunk));
		message.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		message.on("error", reject);
	});
}

/** One JSON-RPC reply, framed as a bare JSON body or as a single `event: message` SSE frame. */
function sendReply(res: ServerResponse, payload: unknown, frame: "sse" | "json"): void {
	const body = JSON.stringify(payload);
	if (frame === "json") {
		res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) });
		res.end(body);
		return;
	}
	// Streamable HTTP lets a POST answer with an event stream; the client reads one message and closes. Defaulting to this is
	// the point — it exercises the framing a real server sends, including through the app's `stream` mode.
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
	res.write(`event: message\ndata: ${body}\n\n`);
	res.end();
}

const TOOLS = [
	{
		name: "loopback_marker",
		description: "Returns the marker this server was started with, to prove a tool round trip happened.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "echo_text",
		description: "Returns the text it is given, prefixed with LOOPBACK_ECHO.",
		inputSchema: {
			type: "object",
			properties: { text: { type: "string", description: "Text to echo back." } },
			required: ["text"],
		},
	},
] as const;

function replyWith(id: JsonRpcId, result: unknown, frame: "sse" | "json"): (res: ServerResponse) => void {
	return (res) => sendReply(res, { jsonrpc: "2.0", id: id ?? null, result }, frame);
}

function replyError(id: JsonRpcId, code: number, message: string): (res: ServerResponse) => void {
	return (res) => sendReply(res, { jsonrpc: "2.0", id: id ?? null, error: { code, message } }, "json");
}

/** The method dispatch, returned as a sender so the caller owns the socket. */
function handle(request: JsonRpcRequest, frame: "sse" | "json", marker: string): ((res: ServerResponse) => void) | null {
	const id = request.id ?? null;
	switch (request.method) {
		case "initialize": {
			const requested = request.params?.protocolVersion;
			const protocolVersion =
				typeof requested === "string" && /^2\d{3}-\d{2}-\d{2}$/.test(requested) ? requested : FALLBACK_PROTOCOL_VERSION;
			return replyWith(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO }, frame);
		}
		case "notifications/initialized":
		case "notifications/cancelled":
			// Notifications get an empty 202, not a JSON-RPC reply.
			return (res) => void res.writeHead(202).end();
		case "ping":
			return replyWith(id, {}, frame);
		case "tools/list":
			return replyWith(id, { tools: TOOLS }, frame);
		case "tools/call": {
			const name = request.params?.name;
			const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
			if (name === "loopback_marker") {
				return replyWith(id, { content: [{ type: "text", text: `LOOPBACK_OK marker=${marker}` }] }, frame);
			}
			if (name === "echo_text") {
				const text = typeof args.text === "string" ? args.text : "";
				return replyWith(id, { content: [{ type: "text", text: `LOOPBACK_ECHO ${text}` }] }, frame);
			}
			return replyWith(id, { content: [{ type: "text", text: `Unknown tool: ${String(name)}` }], isError: true }, frame);
		}
		default:
			// A notification for an unknown method is still a notification: accept it quietly.
			return id === null ? (res) => void res.writeHead(202).end() : replyError(id, -32601, `Method not found: ${String(request.method)}`);
	}
}

const { port, frame, marker } = parseArgs(process.argv.slice(2));

const server = createServer((message, res) => {
	const url = message.url ?? "/";
	if (message.method === "GET") {
		// Server-initiated streaming is optional in streamable HTTP; refusing it is legal and keeps this fixture single-shot.
		res.writeHead(405, { allow: "POST" }).end();
		return;
	}
	if (message.method !== "POST") {
		res.writeHead(405, { allow: "POST" }).end();
		return;
	}
	if (!url.startsWith("/mcp")) {
		res.writeHead(url === "/" ? 200 : 404, { "content-type": "text/plain" });
		res.end(url === "/" ? "cline-loopback MCP fixture\n" : "Not found\n");
		return;
	}

	void readBody(message)
		.then((raw) => {
			let parsed: JsonRpcRequest;
			try {
				parsed = JSON.parse(raw) as JsonRpcRequest;
			} catch {
				console.log(`[loopback] POST ${url} unparseable body (${raw.length} bytes)`);
				replyError(null, -32700, "Parse error")(res);
				return;
			}
			console.log(
				`[loopback] ${new Date().toISOString()} POST ${url} ${parsed.method ?? "?"} id=${parsed.id ?? "-"} from=${message.socket.remoteAddress}:${message.socket.remotePort} ${describeHeaders(message)}`,
			);
			const send = handle(parsed, frame, marker);
			if (!send) {
				res.writeHead(202).end();
				return;
			}
			send(res);
		})
		.catch((error: unknown) => {
			console.log(`[loopback] failed to read request: ${String(error)}`);
			if (!res.headersSent) {
				res.writeHead(400).end();
			}
		});
});

server.listen(port, "127.0.0.1", () => {
	console.log(`[loopback] listening on http://127.0.0.1:${port}/mcp (framing: ${frame}, marker: ${marker})`);
	console.log(`[loopback] emulator: http://10.0.2.2:${port}/mcp  |  USB: adb reverse tcp:${port} tcp:${port} then http://127.0.0.1:${port}/mcp`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		console.log(`[loopback] ${signal}`);
		server.close(() => process.exit(0));
	});
}
