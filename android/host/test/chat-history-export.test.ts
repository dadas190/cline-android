import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildExportDocument,
	projectStoredMessage,
	readStoredSessions,
	sessionsDirFor,
	writeExportDocument,
} from "../src/agent/chat-history-export";
import { HistoryService, type HistoryServiceDeps } from "../src/rpc/services/history-service";
import type { TurnTracker } from "../src/agent/turn-tracker";
import type { HostStateStore } from "../src/rpc/host-state";
import type { UiEventBus } from "../src/rpc/ui-events";

/** The export RPC reads only `clineDir` (and `log`); the rest of the deps are stubs it never touches. */
function serviceDeps(clineDir: string | undefined): HistoryServiceDeps {
	return {
		store: undefined as unknown as HostStateStore,
		tracker: undefined as unknown as TurnTracker,
		events: undefined as unknown as UiEventBus,
		getAgent: () => null,
		clineDir: () => clineDir,
	};
}

/** A session store on disk shaped like the one the SDK writes under `CLINE_DIR`. */
function fixtureRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "cline-export-"));
	const dir = sessionsDirFor(root);
	mkdirSync(join(dir, "sess-a"), { recursive: true });
	mkdirSync(join(dir, "sess-b"), { recursive: true });
	// The real store keeps loose files next to the session directories; they are not sessions.
	writeFileSync(join(dir, "machine-id"), "abc123");
	writeFileSync(
		join(dir, "sess-a", "sess-a.json"),
		JSON.stringify({
			session_id: "sess-a",
			started_at: "2026-12-11T00:00:00.000Z",
			status: "idle",
			provider: "openai-compatible",
			model: "seed-model",
			metadata: { title: "Say pong" },
		}),
	);
	writeFileSync(
		join(dir, "sess-a", "sess-a.messages.json"),
		JSON.stringify({
			version: 1,
			sessionId: "sess-a",
			messages: [
				{ role: "user", ts: 1, content: [{ type: "text", text: "Say pong." }] },
				{
					role: "assistant",
					ts: 2,
					modelInfo: { id: "seed-model" },
					content: [
						{ type: "thinking", thinking: "They want one word." },
						{ type: "text", text: "pong" },
						{ type: "tool_use", id: "call-1", name: "execute_command", input: { command: "ls" } },
					],
					metrics: { inputTokens: 120, outputTokens: 8, cacheReadTokens: 4, cost: 0.002 },
				},
				{
					role: "user",
					ts: 3,
					content: [{ type: "tool_result", tool_use_id: "call-1", name: "execute_command", content: "done" }],
				},
			],
		}),
	);
	writeFileSync(
		join(dir, "sess-b", "sess-b.messages.json"),
		JSON.stringify({ version: 1, sessionId: "sess-b", messages: [{ role: "user", content: "hi" }] }),
	);
	return root;
}

describe("projectStoredMessage", () => {
	it("keeps text, reasoning, usage and model on the entry", () => {
		const entry = projectStoredMessage({
			role: "assistant",
			ts: 42,
			modelInfo: { id: "m" },
			content: [{ type: "thinking", thinking: "ponder" }, { type: "text", text: "answer" }],
			metrics: { inputTokens: 10, outputTokens: 2, cost: 0.5 },
		});
		expect(entry.role).toBe("assistant");
		expect(entry.ts).toBe(42);
		expect(entry.model).toBe("m");
		expect(entry.text).toBe("answer");
		expect(entry.reasoning).toBe("ponder");
		expect(entry.usage).toEqual({
			inputTokens: 10,
			outputTokens: 2,
			cacheReadTokens: undefined,
			cacheWriteTokens: undefined,
			cost: 0.5,
		});
	});

	it("carries tool calls with their arguments and tool results with their text", () => {
		const call = projectStoredMessage({
			role: "assistant",
			content: [{ type: "tool_use", id: "c1", name: "execute_command", input: { command: "ls" } }],
		});
		expect(call.toolCalls).toEqual([{ name: "execute_command", callId: "c1", input: { command: "ls" } }]);
		const result = projectStoredMessage({
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "c1", name: "execute_command", content: "done", is_error: false }],
		});
		expect(result.toolResults).toEqual([{ name: "execute_command", callId: "c1", isError: false, content: "done" }]);
	});

	it("reads reasoning from the three field names the runtime persists", () => {
		expect(projectStoredMessage({ role: "assistant", content: [{ type: "reasoning", reasoning: "a" }] }).reasoning).toBe("a");
		expect(projectStoredMessage({ role: "assistant", content: [{ type: "reasoning", text: "b" }] }).reasoning).toBe("b");
		expect(projectStoredMessage({ role: "assistant", content: [{ type: "thinking", thinking: "c" }] }).reasoning).toBe("c");
	});

	it("leaves empty parts off instead of blanking them", () => {
		const entry = projectStoredMessage({ role: "user", content: [] });
		expect(entry.text).toBeUndefined();
		expect(entry.reasoning).toBeUndefined();
		expect(entry.usage).toBeUndefined();
	});
});

describe("buildExportDocument", () => {
	it("projects stored sessions with their manifest title and message counts", () => {
		const root = fixtureRoot();
		const doc = buildExportDocument({ clineDir: root, sessions: readStoredSessions(sessionsDirFor(root)) });
		expect(doc.sessions.map((session) => session.sessionId)).toEqual(["sess-a", "sess-b"]);
		const a = doc.sessions[0]!;
		expect(a.title).toBe("Say pong");
		expect(a.status).toBe("idle");
		expect(a.model).toBe("seed-model");
		expect(a.messages).toHaveLength(3);
		expect(a.messages[1]?.reasoning).toBe("They want one word.");
		expect(a.messages[1]?.usage?.inputTokens).toBe(120);
	});

	it("exports only the requested session ids", () => {
		const root = fixtureRoot();
		const doc = buildExportDocument({
			clineDir: root,
			sessions: readStoredSessions(sessionsDirFor(root), ["sess-b"]),
		});
		expect(doc.sessions.map((session) => session.sessionId)).toEqual(["sess-b"]);
	});

	it("marks a session whose messages file is unreadable instead of dropping it", () => {
		const root = fixtureRoot();
		const stored = readStoredSessions(sessionsDirFor(root));
		const broken = stored.map((session) =>
			session.sessionId === "sess-b" ? { ...session, messagesText: "{not json" } : session,
		);
		const doc = buildExportDocument({ clineDir: root, sessions: broken });
		expect(doc.sessions[1]?.readError).toContain("messages unreadable");
	});
});

describe("writeExportDocument", () => {
	it("writes parseable JSON under the exports directory", () => {
		const root = fixtureRoot();
		const doc = buildExportDocument({ clineDir: root, exportedAt: "2026-12-11T00:00:00.000Z", sessions: readStoredSessions(sessionsDirFor(root)) });
		const file = writeExportDocument(join(root, "exports"), doc, "stamp");
		expect(existsSync(file)).toBe(true);
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		expect(parsed.exportedAt).toBe("2026-12-11T00:00:00.000Z");
		expect(parsed.sessions[0].messages[1].reasoning).toBe("They want one word.");
	});
});

describe("TaskService.exportChatHistory", () => {
	it("writes the store to disk and reports what it covered", async () => {
		const root = fixtureRoot();
		const service = new HistoryService(serviceDeps(root));
		const response = await service.exportChatHistory({});
		expect(response.sessionCount).toBe(2);
		expect(response.messageCount).toBe(4);
		expect(existsSync(response.path)).toBe(true);
		const parsed = JSON.parse(readFileSync(response.path, "utf8"));
		expect(parsed.sessions[0].messages[1].text).toBe("pong");
	});

	it("needs a CLINE_DIR to read from", async () => {
		const service = new HistoryService(serviceDeps(undefined));
		await expect(service.exportChatHistory({})).rejects.toThrow(/CLINE_DIR/);
	});

	it("writes into the directory the caller names", async () => {
		const root = fixtureRoot();
		const chosen = join(root, "somewhere", "else");
		const service = new HistoryService(serviceDeps(root));

		const response = await service.exportChatHistory({ exportDir: chosen });

		expect(response.path.startsWith(chosen)).toBe(true);
		expect(existsSync(response.path)).toBe(true);
	});

	it("treats a blank exportDir as not specified rather than as a directory", async () => {
		const root = fixtureRoot();
		const service = new HistoryService(serviceDeps(root));

		// The proto's own TypeScript defaults a missing string field to `""`, so "unset" and "set to nothing"
		// arrive identically. Passing that through would fail in `mkdirSync("")` — an export that dies with a
		// filesystem error instead of landing in the default exports folder like every unset request does.
		const response = await service.exportChatHistory({ exportDir: "" });

		expect(response.path.startsWith(join(root, "exports"))).toBe(true);
		expect(existsSync(response.path)).toBe(true);
	});
});