#!/usr/bin/env bun
/**
 * A deliberately small OpenAI-compatible endpoint, so "does a turn work on the phone?" and "does it survive being
 * backgrounded?" can be answered without spending tokens or depending on a public provider staying up.
 *
 * Two things make this more than a stub that echoes text:
 *
 *  1. It streams **properly framed HTTP/1.1 chunked SSE**. Hand-rolled `HTTP/1.0` responses with raw SSE bodies are
 *     rejected by the OpenAI SDK with `ProtocolException: expected chunk size and optional extensions`, which surfaces on
 *     the device as a provider error and reads like an app bug. Chunk framing here is explicit so the behaviour does not
 *     depend on the server runtime's buffering defaults.
 *  2. It goes **slowly** by default — one word per second. A turn that finishes in 400 ms cannot demonstrate whether the
 *     process stayed awake, which is the whole question behind `ClineForegroundService`. Slow also reproduces the case
 *     where the user minimises the app mid-reply.
 *
 * Usage:
 *
 *   bun scripts/mock-llm-server.ts --port 8123                    # 60 words, one per second
 *   bun scripts/mock-llm-server.ts --port 8123 --words 300        # a long turn
 *   bun scripts/mock-llm-server.ts --port 8123 --fail-after 5     # drop the stream mid-reply
 *   bun scripts/mock-llm-server.ts --port 8123 --tool execute_command   # answer with a tool call instead of prose
 *   bun scripts/mock-llm-server.ts --port 8123 --reasoning 10           # think out loud first (delta.reasoning_content)
 *
 * Then point the phone at it — either in `<filesDir>/host/provider.json` or from Settings → OpenAI Compatible:
 *
 *   { "providerId": "openai-compatible", "modelId": "mock/streamer", "apiKey": "mock",
 *     "baseUrl": "http://10.0.2.2:8123/v1" }
 *
 * Note the direction of the port mapping: an emulator reaches the laptop at `10.0.2.2`, and over USB you need
 * `adb reverse tcp:8123 tcp:8123` (same number, opposite direction to `adb forward`, which maps a laptop port *into* the
 * device and would leave the phone talking to itself). Cleartext to both addresses is already allowed by
 * `app/src/main/res/xml/network_security_config.xml`. Every request prints with the caller address and a snippet of the
 * last user message, so you can see that the device reached this process at all.
 *
 * `--tool` replies with a tool call instead of prose, which is how the approval path gets exercised end to end: the host
 * raises an approval card, the turn parks in `awaiting_approval`, and keep-alive should switch from its silent "Working"
 * notification to the audible "Cline needs you" one without taking a wake lock (waiting on a human must not hold the CPU).
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const DEFAULT_PORT = 8123;
const DEFAULT_WORDS = 60;
/** One word per second: slow enough that backgrounding the app mid-reply is easy to time. */
const DEFAULT_DELAY_MS = 1000;

interface Options {
	port: number;
	model: string;
	words: number;
	delayMs: number;
	/** Close the stream after this many chunks, to test how a dropped reply is reported. 0 disables. */
	failAfter: number;
	/** Reply with a tool call for this tool name instead of prose. Empty means prose. */
	tool: string;
	/** Pad each prose word with this many "x" bytes: one fat reply row, to exercise oversized frames. */
	wordBytes: number;
	/**
	 * Words of reasoning to stream **before** the answer, as `delta.reasoning_content`. Zero means no thinking at all.
	 *
	 * This is what makes "does a thinking block stream as one?" testable offline: `@ai-sdk/openai-compatible` turns any
	 * `delta.reasoning_content` (or `delta.reasoning`) into a reasoning part, which reaches the host as a `reasoning-delta`
	 * and lands on its own `say: "reasoning"` row. A reply that finishes in one chunk shows nothing of the kind — hence the
	 * same slow-per-word pacing as the prose.
	 */
	reasoning: number;
	/** The delta field to put reasoning words in. `reasoning` covers the servers that spell it that way. */
	reasoningField: string;
}

function parseArgs(argv: string[]): Options {
	const options: Options = {
		port: DEFAULT_PORT,
		model: "mock/streamer",
		words: DEFAULT_WORDS,
		delayMs: DEFAULT_DELAY_MS,
		failAfter: 0,
		tool: "",
		wordBytes: 0,
		reasoning: 0,
		reasoningField: "reasoning_content",
	};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const next = () => argv[++i] ?? "";
		if (flag === "--port") options.port = Number(next()) || DEFAULT_PORT;
		else if (flag === "--model") options.model = next() || options.model;
		else if (flag === "--words") options.words = Math.max(1, Number(next()) || DEFAULT_WORDS);
		else if (flag === "--delay-ms") options.delayMs = Math.max(0, Number(next()) ?? DEFAULT_DELAY_MS);
		else if (flag === "--fail-after") options.failAfter = Math.max(0, Number(next()) || 0);
		else if (flag === "--tool") options.tool = next();
		else if (flag === "--word-bytes") options.wordBytes = Math.max(0, Number(next()) || 0);
		else if (flag === "--reasoning") options.reasoning = Math.max(0, Number(next()) || 0);
		else if (flag === "--reasoning-field") options.reasoningField = next() || "reasoning_content";
	}
	return options;
}

const OPTIONS = parseArgs(process.argv.slice(2));

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let body = "";
		req.on("data", (piece) => (body += piece));
		req.on("end", () => resolve(body));
		req.on("error", reject);
	});
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
	const body = JSON.stringify(payload);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
	res.end(body);
}

/** One SSE frame. Explicit writes keep a keep-alive response from buffering the whole reply into one frame. */
function writeChunk(res: ServerResponse, payload: unknown) {
	res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function completionChunk(id: string, created: number, model: string, delta: Record<string, unknown>, finish: string | null) {
	return {
		id,
		object: "chat.completion.chunk",
		created,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

/** The reply text: enough distinct words that a truncated stream is obvious on screen. */
function replyWords(count: number): string[] {
	const pad = OPTIONS.wordBytes > 0 ? "x".repeat(OPTIONS.wordBytes) : "";
	return Array.from({ length: count }, (_, i) => (pad ? `word${i}${pad}` : `word${i}`));
}

/** The thinking text, spelled so it cannot be mistaken for the answer when both are on screen. */
function thoughtWords(count: number): string[] {
	return Array.from({ length: count }, (_, i) => `thought${i}`);
}

/** SSE headers: HTTP/1.1, no content-length, so the runtime frames the body as `Transfer-Encoding: chunked`. */
const SSE_HEADERS = {
	"content-type": "text/event-stream; charset=utf-8",
	"cache-control": "no-cache",
	connection: "keep-alive",
} as const;

async function streamProse(res: ServerResponse, id: string, created: number) {
	res.writeHead(200, SSE_HEADERS);
	// Thinking first, the way a reasoning model replies: deltas carrying only the reasoning field, then the answer.
	const thoughts = thoughtWords(OPTIONS.reasoning);
	if (thoughts.length > 0) {
		console.log(`  streaming ${thoughts.length} reasoning deltas as delta.${OPTIONS.reasoningField}`);
		for (const thought of thoughts) {
			writeChunk(res, completionChunk(id, created, OPTIONS.model, { [OPTIONS.reasoningField]: `${thought} ` }, null));
			await sleep(OPTIONS.delayMs);
		}
	}
	const words = replyWords(OPTIONS.words);
	for (let i = 0; i < words.length; i++) {
		if (OPTIONS.failAfter > 0 && i >= OPTIONS.failAfter) {
			console.log(`  dropping the stream after ${i} chunks (--fail-after)`);
			res.destroy();
			return;
		}
		writeChunk(res, completionChunk(id, created, OPTIONS.model, { content: `${words[i]} ` }, null));
		await sleep(OPTIONS.delayMs);
	}
	writeChunk(res, completionChunk(id, created, OPTIONS.model, {}, "stop"));
	res.write("data: [DONE]\n\n");
	res.end();
}

/**
 * A tool-call reply. The arguments arrive in pieces because that is what the SDK's parser has to reassemble; one fat delta
 * would also parse but skips the path worth exercising.
 */
async function streamToolCall(res: ServerResponse, id: string, created: number) {
	// `run_commands` takes a list; the other command-shaped tools take a single string. Match whichever is asked for so the
	// host's own argument normalisation is not what the test ends up exercising.
	const args = OPTIONS.tool === "run_commands" ? JSON.stringify({ commands: ["echo cline-mock-tool-call"] }) : JSON.stringify({ command: "echo cline-mock-tool-call" });
	res.writeHead(200, SSE_HEADERS);
	writeChunk(
		res,
		completionChunk(id, created, OPTIONS.model, { tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: OPTIONS.tool, arguments: "" } }] }, null),
	);
	await sleep(OPTIONS.delayMs);
	for (let i = 0; i < args.length; i += 8) {
		writeChunk(res, completionChunk(id, created, OPTIONS.model, { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 8) } }] }, null));
		await sleep(Math.min(OPTIONS.delayMs, 150));
	}
	writeChunk(res, completionChunk(id, created, OPTIONS.model, {}, "tool_calls"));
	res.write("data: [DONE]\n\n");
	res.end();
}

function proseCompletion(id: string, created: number) {
	return {
		id,
		object: "chat.completion",
		created,
		model: OPTIONS.model,
		choices: [{ index: 0, message: { role: "assistant", content: replyWords(OPTIONS.words).join(" ") }, finish_reason: "stop" }],
		usage: { prompt_tokens: 16, completion_tokens: OPTIONS.words, total_tokens: 16 + OPTIONS.words },
	};
}

const server = createServer(async (req, res) => {
	const url = req.url ?? "";
	const from = req.socket.remoteAddress ?? "?";
	if (req.method === "GET" && url.startsWith("/v1/models")) {
		console.log(`GET ${url} from ${from} -> 1 model`);
		sendJson(res, 200, { object: "list", data: [{ id: OPTIONS.model, object: "model", owned_by: "cline-mock" }] });
		return;
	}
	if (req.method !== "POST" || !url.startsWith("/v1/chat/completions")) {
		console.log(`${req.method} ${url} from ${from} -> 404`);
		sendJson(res, 404, { error: { message: `mock-llm-server: no route for ${url}`, type: "invalid_request_error" } });
		return;
	}

	const raw = await readBody(req);
	let parsed: any = {};
	try {
		parsed = JSON.parse(raw || "{}");
	} catch {
		console.log(`POST ${url} from ${from} -> unreadable JSON body (${raw.length} bytes)`);
		sendJson(res, 400, { error: { message: "mock-llm-server: body is not JSON", type: "invalid_request_error" } });
		return;
	}

	const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
	const lastUser = [...messages].reverse().find((m: any) => m?.role === "user");
	const snippet = String(lastUser?.content ?? "").replace(/\s+/g, " ").slice(0, 90);
	console.log(
		`POST ${url} from ${from} model=${parsed.model ?? "?"} stream=${Boolean(parsed.stream)} messages=${messages.length} ` +
			`toolReply=${OPTIONS.tool || "none"} last="${snippet}"`,
	);

	const id = `chatcmpl-mock-${Date.now()}`;
	const created = Math.floor(Date.now() / 1000);
	if (!parsed.stream) {
		sendJson(res, 200, proseCompletion(id, created));
		return;
	}
	if (OPTIONS.tool) await streamToolCall(res, id, created);
	else await streamProse(res, id, created);
});

server.listen(OPTIONS.port, () => {
	console.log(
		`mock LLM on http://0.0.0.0:${OPTIONS.port}/v1 — model ${OPTIONS.model}, ${OPTIONS.words} words @ ${OPTIONS.delayMs}ms` +
			`${OPTIONS.failAfter ? `, dropping the stream after ${OPTIONS.failAfter} chunks` : ""}` +
			`${OPTIONS.tool ? `, replying with tool call "${OPTIONS.tool}"` : ""}`,
	);
	console.log(
		`phone: baseUrl http://10.0.2.2:${OPTIONS.port}/v1, or \`adb reverse tcp:${OPTIONS.port} tcp:${OPTIONS.port}\` then http://127.0.0.1:${OPTIONS.port}/v1`,
	);
});
