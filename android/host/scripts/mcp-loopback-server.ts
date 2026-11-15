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
 *   bun scripts/mcp-loopback-server.ts --port 9321            # streamable HTTP at /mcp, SSE-framed replies
 *   bun scripts/mcp-loopback-server.ts --port 9321 --json     # streamable HTTP with plain application/json replies
 *
 * Both transports are served at once, so switching the phone between them is a one-line edit in its settings file:
 *
 *   {"mcpServers":{"loopback":{"type":"streamableHttp","url":"http://127.0.0.1:9321/mcp"}}}
 *   {"mcpServers":{"loopback":{"type":"sse","url":"http://127.0.0.1:9321/sse"}}}
 *
 * The legacy SSE transport is worth its own endpoint because it inverts the shape of the connection: the GET *is* the channel, it
 * stays open for the life of the session, and POSTs carry no reply body. That is a different demand on the app's HTTP bridge than
 * a request that answers and closes — hence `--keepalive-ms`, which pushes comment frames down an otherwise idle stream so you can
 * see whether an idle channel survives (default 15000, 0 disables).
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

function parseArgs(argv: readonly string[]): { port: number; frame: "sse" | "json"; marker: string; keepAliveMs: number } {
	let port = DEFAULT_PORT;
	let frame: "sse" | "json" = "sse";
	let keepAliveMs = 15_000;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--port") {
			const value = Number(argv[++index]);
			if (!Number.isInteger(value) || value <= 0 || value > 65_535) {
				throw new Error(`--port expects a port number, got ${argv[index]}`);
			}
			port = value;
		} else if (arg === "--keepalive-ms") {
			const value = Number(argv[++index]);
			if (!Number.isInteger(value) || value < 0) {
				throw new Error(`--keepalive-ms expects a non-negative number of milliseconds, got ${argv[index]}`);
			}
			keepAliveMs = value;
		} else if (arg === "--json") {
			frame = "json";
		} else if (arg === "--sse") {
			frame = "sse";
		}
	}
	return { port, frame, marker: process.env.CLINE_LOOPBACK_MARKER?.trim() || "none", keepAliveMs };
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

/** One JSON-RPC answer, decided before anyone touches a socket. */
interface Reply {
	/** Status for transports that answer on the POST itself. */
	status: number;
	/** The JSON-RPC message to deliver — absent means "this was a notification, just accept it". */
	payload?: unknown;
}

const ACCEPTED: Reply = { status: 202 };

function ok(id: JsonRpcId, result: unknown): Reply {
	return { status: 200, payload: { jsonrpc: "2.0", id: id ?? null, result } };
}

function rpcError(id: JsonRpcId, code: number, message: string): Reply {
	return { status: 200, payload: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } };
}

/**
 * Answer on the POST itself — the streamable-HTTP shape.
 *
 * `sse` framing is the default because that is what real streamable-HTTP servers send and what the app's `stream` mode has to
 * carry; `--json` covers the plain variant so both can be tried against the same phone build.
 */
function writeHttp(res: ServerResponse, reply: Reply, frame: "sse" | "json"): void {
	if (reply.payload === undefined) {
		res.writeHead(reply.status).end();
		return;
	}
	const body = JSON.stringify(reply.payload);
	if (frame === "json") {
		res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) });
		res.end(body);
		return;
	}
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
	res.write(`event: message\ndata: ${body}\n\n`);
	res.end();
}

/**
 * Answer on an open SSE session — the legacy HTTP+SSE shape, where the POST carries no body at all and the reply arrives on the
 * long-lived stream. Same `Reply`, different socket: one dispatch serves both transports, so a difference in behaviour between
 * them is a transport difference and not two fixtures drifting apart.
 */
function writeSession(session: SseSession, reply: Reply): void {
	if (reply.payload === undefined) {
		return;
	}
	session.stream.write(`event: message\ndata: ${JSON.stringify(reply.payload)}\n\n`);
	session.delivered += 1;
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

/** The method dispatch. It decides what to say; the caller decides where to say it. */
function handle(request: JsonRpcRequest, marker: string): Reply {
	const id = request.id ?? null;
	switch (request.method) {
		case "initialize": {
			const requested = request.params?.protocolVersion;
			const protocolVersion =
				typeof requested === "string" && /^2\d{3}-\d{2}-\d{2}$/.test(requested) ? requested : FALLBACK_PROTOCOL_VERSION;
			return ok(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
		}
		case "notifications/initialized":
		case "notifications/cancelled":
			// Notifications get an empty 202 (and silence on a stream), not a JSON-RPC reply.
			return ACCEPTED;
		case "ping":
			return ok(id, {});
		case "tools/list":
			return ok(id, { tools: TOOLS });
		case "tools/call": {
			const name = request.params?.name;
			const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
			if (name === "loopback_marker") {
				return ok(id, { content: [{ type: "text", text: `LOOPBACK_OK marker=${marker}` }] });
			}
			if (name === "echo_text") {
				const text = typeof args.text === "string" ? args.text : "";
				return ok(id, { content: [{ type: "text", text: `LOOPBACK_ECHO ${text}` }] });
			}
			return ok(id, { content: [{ type: "text", text: `Unknown tool: ${String(name)}` }], isError: true });
		}
		default:
			// A notification for an unknown method is still a notification: accept it quietly.
			return id === null ? ACCEPTED : rpcError(id, -32601, `Method not found: ${String(request.method)}`);
	}
}

/** A live legacy-SSE session: the GET that stays open, and where its replies go. */
export interface SseSession {
	id: string;
	stream: ServerResponse;
	openedAt: number;
	delivered: number;
}

const sessions = new Map<string, SseSession>();
let sessionCounter = 0;

/**
 * Open a legacy-SSE channel and hand the client its POST target.
 *
 * The handshake is one `endpoint` event whose data the SDK resolves against the stream URL — it rejects a different origin — so a
 * relative path is both enough and the honest shape. The keep-alive comments after it are what make this useful as a device test:
 * an MCP SSE channel is idle by design between messages, and whether those idle minutes survive the app's socket, the JS engine's
 * GC and the emulator's NAT is exactly what no unit test can answer. `--keepalive-ms 0` turns them off.
 */
function openSession(message: IncomingMessage, res: ServerResponse, keepAliveMs: number): SseSession {
	const session: SseSession = { id: `s${(sessionCounter += 1)}`, stream: res, openedAt: Date.now(), delivered: 0 };
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
	res.write(`event: endpoint\ndata: /messages?sessionId=${session.id}\n\n`);
	sessions.set(session.id, session);
	console.log(
		`[loopback] ${new Date().toISOString()} sse open ${session.id} from=${message.socket.remoteAddress}:${message.socket.remotePort} ${describeHeaders(message)}`,
	);

	const keepAlive =
		keepAliveMs > 0
			? setInterval(() => {
					if (res.writableEnded || res.destroyed) {
						return;
					}
					// A `: comment` frame is ignored by every SSE parser, so this probes the pipe without probing the client.
					res.write(`: keepalive ${Date.now()}\n\n`);
					console.log(`[loopback] sse keepalive ${session.id} at +${Date.now() - session.openedAt}ms`);
				}, keepAliveMs)
			: undefined;

	message.on("close", () => {
		if (keepAlive !== undefined) {
			clearInterval(keepAlive);
		}
		sessions.delete(session.id);
		console.log(
			`[loopback] sse close ${session.id} after ${Date.now() - session.openedAt}ms, ${session.delivered} reply frame(s)`,
		);
	});

	return session;
}

/** Log the call, then deliver `reply` wherever this transport puts replies. Both transports parse the body the same way. */
async function dispatchOnStream(
	message: IncomingMessage,
	url: string,
	marker: string,
	deliver: (reply: Reply) => void,
): Promise<void> {
	const raw = await readBody(message);
	let parsed: JsonRpcRequest;
	try {
		parsed = JSON.parse(raw) as JsonRpcRequest;
	} catch {
		console.log(`[loopback] POST ${url} unparseable body (${raw.length} bytes)`);
		deliver(rpcError(null, -32700, "Parse error"));
		return;
	}
	console.log(
		`[loopback] ${new Date().toISOString()} POST ${url} ${parsed.method ?? "?"} id=${parsed.id ?? "-"} from=${message.socket.remoteAddress}:${message.socket.remotePort} ${describeHeaders(message)}`,
	);
	deliver(handle(parsed, marker));
}

/**
 * Both transports, one server, so a phone can be pointed at either by changing the URL in its settings file and nothing else.
 *
 * The legacy SSE transport (`GET /sse` → `endpoint` event → POSTs to `/messages`, replies on the stream) is what older MCP servers
 * speak and what an untyped URL entry means to every Cline client, so it has to work here even though streamable HTTP is preferred.
 */
export function createLoopbackServer(options: {
	frame: "sse" | "json";
	marker: string;
	keepAliveMs: number;
}): ReturnType<typeof createServer> {
	const { frame, marker, keepAliveMs } = options;

	return createServer((message, res) => {
		const url = message.url ?? "/";
		const path = url.split("?")[0] ?? "/";

		if (path === "/sse" && message.method === "GET") {
			openSession(message, res, keepAliveMs);
			return;
		}

		if (path === "/messages" && message.method === "POST") {
			const sessionId = new URLSearchParams(url.split("?")[1] ?? "").get("sessionId") ?? "";
			const session = sessions.get(sessionId);
			if (!session) {
				// Loud on purpose: a client whose stream died would otherwise POST into nowhere and time out with no clue why.
				console.log(`[loopback] POST ${url} targets unknown or closed session "${sessionId}" — ${sessions.size} open`);
				res.writeHead(404, { "content-type": "text/plain" }).end("Unknown SSE session\n");
				return;
			}
			void dispatchOnStream(message, url, marker, (reply) => {
				// The frame leaves before the 202 so a client watching both sees the reply it waits for first.
				writeSession(session, reply);
				res.writeHead(ACCEPTED.status).end();
			}).catch((error: unknown) => {
				console.log(`[loopback] failed to read request: ${String(error)}`);
				if (!res.headersSent) {
					res.writeHead(400).end();
				}
			});
			return;
		}

		if (path.startsWith("/mcp") && message.method === "POST") {
			void dispatchOnStream(message, url, marker, (reply) => writeHttp(res, reply, frame)).catch((error: unknown) => {
				console.log(`[loopback] failed to read request: ${String(error)}`);
				if (!res.headersSent) {
					res.writeHead(400).end();
				}
			});
			return;
		}

		if (path === "/") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(`cline-loopback MCP fixture — POST /mcp (framing ${frame}), GET /sse + POST /messages\n`);
			return;
		}

		// Server-initiated streaming on /mcp is optional in streamable HTTP, so a GET there is refused rather than held open.
		res.writeHead(405, { allow: "POST" }).end();
	});
}


if (import.meta.main) {
	const { port, frame, marker, keepAliveMs } = parseArgs(process.argv.slice(2));
	const server = createLoopbackServer({ frame, marker, keepAliveMs });

	server.listen(port, "127.0.0.1", () => {
		console.log(`[loopback] listening on http://127.0.0.1:${port}`);
		console.log(`[loopback]   streamable HTTP: POST /mcp (framing: ${frame}, marker: ${marker})`);
		console.log(`[loopback]   legacy SSE:      GET /sse, then POST /messages?sessionId=… (keepalive ${keepAliveMs}ms)`);
		console.log(`[loopback] emulator: http://10.0.2.2:${port}  |  USB: adb reverse tcp:${port} tcp:${port}, then http://127.0.0.1:${port}`);
	});

	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.on(signal, () => {
			console.log(`[loopback] ${signal}`);
			server.close(() => process.exit(0));
		});
	}
}
