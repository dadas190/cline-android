import { describe, expect, it } from "bun:test";
import type { AgentClient, AgentEvent, StartTaskInput } from "../src/agent/agent-client";
import type { HostClineMessage } from "../src/agent/display-mapping";
import type { HostSessionHistoryRecord } from "../src/agent/history";
import { queryHistory, recordTitle } from "../src/agent/history";
import type { RemoteSessionBridge } from "../src/agent/remote-sessions";
import { registerBootServices, type BootServiceHooks, type HostBridge } from "../src/rpc/boot-services";
import { RpcRouter } from "../src/rpc/router";
import type { HostOutbound } from "../src/protocol";

/** A core with a session store: the history RPCs are tested against this, not the real SDK. */
class HistoryAgent implements AgentClient {
	sessions: HostSessionHistoryRecord[] = [];
	deleted: string[] = [];
	metadataWrites: Array<[string, Record<string, unknown>]> = [];
	transcripts = new Map<string, HostClineMessage[]>();
	/** Follow-ups sent into a live session, and into one that was reopened from history. */
	sent: Array<[string, string]> = [];
	continued: Array<[string, string]> = [];
	/**
	 * Set only for the cores that can reopen a stopped session. Left undefined otherwise, which is how a runtime
	 * without `readMessages` looks to the task service — and the answer there is an explanation, not silence.
	 */
	continueStoredSession?: (sessionId: string, text: string) => Promise<string>;

	async startTask(_input: StartTaskInput): Promise<string> {
		return "sess-current";
	}
	currentSessionId(): string | null {
		return "sess-current";
	}
	async sendInput(sessionId: string, text: string): Promise<void> {
		this.sent.push([sessionId, text]);
	}
	async abortTask(): Promise<void> {}
	async stopTask(): Promise<void> {}
	subscribe(_listener: (event: AgentEvent) => void): () => void {
		return () => {};
	}

	async listHistory(): Promise<readonly HostSessionHistoryRecord[]> {
		return this.sessions;
	}
	async readSessionTranscript(sessionId: string): Promise<readonly HostClineMessage[]> {
		return this.transcripts.get(sessionId) ?? [];
	}
	async deleteSession(sessionId: string): Promise<boolean> {
		const at = this.sessions.findIndex((record) => record.sessionId === sessionId);
		if (at < 0) {
			return false;
		}
		this.sessions.splice(at, 1);
		this.deleted.push(sessionId);
		return true;
	}
	async updateSessionMetadata(sessionId: string, metadata: Record<string, unknown>): Promise<boolean> {
		const record = this.sessions.find((candidate) => candidate.sessionId === sessionId);
		if (!record) {
			return false;
		}
		record.metadata = metadata;
		this.metadataWrites.push([sessionId, metadata]);
		return true;
	}
}

const record = (id: string, overrides: Partial<HostSessionHistoryRecord> = {}): HostSessionHistoryRecord => ({
	sessionId: id,
	prompt: `task ${id}`,
	startedAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	cwd: "/sdcard/p",
	metadata: {},
	...overrides,
});

/**
 * A stand-in for the remote-session bridge: records what each call asked of it and answers with canned
 * data. The history service's contract with the bridge is exactly these methods — everything else about
 * it (scripts, execs, the target's filesystem) is covered by `remote-sessions.test.ts`.
 */
function remoteBridgeStub(remoteRecords: HostSessionHistoryRecord[] = []) {
	const calls = {
		list: 0,
		imported: [] as string[],
		synced: [] as string[],
		deleted: [] as string[],
	};
	const bridge: RemoteSessionBridge = {
		async list() {
			calls.list += 1;
			return remoteRecords;
		},
		async importSession(sessionId: string) {
			calls.imported.push(sessionId);
			return true;
		},
		async syncAfterTurn(sessionId: string) {
			calls.synced.push(sessionId);
		},
		hasUnmirroredChanges() {
			return false;
		},
		async deleteRemote(sessionIds: readonly string[]) {
			calls.deleted.push(...sessionIds);
		},
	};
	return { bridge, calls };
}

function setup(withAgent = true, hooks: BootServiceHooks = {}) {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	const bridge: HostBridge = registerBootServices(
		router,
		{ platform: "android", workspaceRoot: "/sdcard/p" },
		{ warn: () => {} },
		hooks,
	);
	const agent = new HistoryAgent();
	if (withAgent) {
		bridge.attachAgent(agent);
	}
	const call = (method: string, message: unknown = {}) =>
		router.handle({
			type: "grpc_request",
			grpc_request: { service: "TaskService", method, message, request_id: `r-${Math.random()}`, is_streaming: false },
		});
	const rows = () => bridge.store.get().clineMessages as HostClineMessage[];
	const stateHistory = () => bridge.store.get().taskHistory as Array<Record<string, unknown>>;
	return { frames, router, bridge, agent, call, rows, stateHistory };
}

describe("queryHistory", () => {
	it("prefers the stored title, strips the model's envelope, takes the newest timestamp", () => {
		const items = queryHistory([
			record("a", { metadata: { title: "<user_input mode=\"act\">Fix the bug</user_input>" } }),
			record("plain", { prompt: "plain question", metadata: {} }),
		]).tasks;

		expect(items.map((task) => task.task)).toEqual(["Fix the bug", "plain question"]);
		expect(items[0]?.ts).toBe(Date.parse("2026-01-02T00:00:00.000Z"));
	});

	it("drops records nobody could open, and subagent runs", () => {
		const result = queryHistory([
			record("no-ts", { startedAt: null, updatedAt: null, endedAt: null }),
			record("no-text", { prompt: "" }),
			record("sub", { isSubagent: true }),
			record("kept"),
		]);

		expect(result.tasks.map((task) => task.id)).toEqual(["kept"]);
	});

	it("filters by favorite, workspace and search, and sorts by the requested key", () => {
		const records = [
			record("old", { updatedAt: "2026-01-01T00:00:00.000Z", metadata: { tokensIn: 5, tokensOut: 5 } }),
			record("fav", { updatedAt: "2026-01-03T00:00:00.000Z", metadata: { isFavorited: true } }),
			record("elsewhere", { cwd: "/other/path/", workspaceRoot: "/other/path" }),
			record("newest", { updatedAt: "2026-01-09T00:00:00.000Z" }),
		];

		expect(queryHistory(records).tasks.map((t) => t.id)).toEqual(["newest", "fav", "elsewhere", "old"]);
		expect(queryHistory(records, { favoritesOnly: true }).tasks.map((t) => t.id)).toEqual(["fav"]);
		expect(queryHistory(records, { sortBy: "oldest" }).tasks.map((t) => t.id)).toEqual([
			"old",
			"elsewhere",
			"fav",
			"newest",
		]);
		// Ties keep the order they arrived in: only `old` recorded any usage.
		expect(queryHistory(records, { sortBy: "mostTokens" }).tasks.map((t) => t.id)).toEqual([
			"old",
			"fav",
			"elsewhere",
			"newest",
		]);
		// The caller resolves the workspace; `queryHistory` only compares against what it is handed.
		expect(
			queryHistory(records, { currentWorkspaceOnly: true, workspaceRoot: "/sdcard/p" }).tasks.map((t) => t.id),
		).toEqual(["newest", "fav", "old"]);
		expect(queryHistory(records, { searchQuery: "FAV" }).tasks.map((t) => t.id)).toEqual(["fav"]);
	});

	it("pages with hasMore describing what was left behind", () => {
		const records = [1, 2, 3, 4].map((n) => record(`s${n}`, { updatedAt: `2026-01-0${n}T00:00:00.000Z` }));

		const first = queryHistory(records, { limit: 2 });
		expect(first.tasks.map((t) => t.id)).toEqual(["s4", "s3"]);
		expect(first.hasMore).toBe(true);

		const last = queryHistory(records, { limit: 2, offset: 2 });
		expect(last.tasks.map((t) => t.id)).toEqual(["s2", "s1"]);
		expect(last.hasMore).toBe(false);
	});
});

describe("history RPCs", () => {
	it("registers the same TaskService methods the history screens call", () => {
		const { router } = setup();

		for (const method of [
			"getTaskHistory",
			"showTaskWithId",
			"deleteTasksWithIds",
			"deleteAllTaskHistory",
			"toggleTaskFavorite",
			"getTotalTasksSize",
		]) {
			expect(router.hasHandler("TaskService", method)).toBe(true);
		}
	});

	it("answers an empty list instead of failing when no core is attached", async () => {
		const { bridge } = setup(false);

		await expect(bridge.history.getTaskHistory({})).resolves.toEqual({ tasks: [], hasMore: false });
	});

	it("resolves `currentWorkspaceOnly` against the workspace the host is in", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("here"), record("elsewhere", { cwd: "/storage/other" })];

		const page = await bridge.history.getTaskHistory({ currentWorkspaceOnly: true });

		expect(page.tasks.map((task) => task.id)).toEqual(["here"]);
	});

	it("publishes the list into state so the welcome preview and the history screen agree", async () => {
		const { bridge, agent, stateHistory } = setup();
		agent.sessions = [record("a"), record("b", { updatedAt: "2026-01-08T00:00:00.000Z" })];

		const page = await bridge.history.getTaskHistory({});

		expect(page.tasks.map((task) => task.id)).toEqual(["b", "a"]);
		expect(stateHistory().map((task) => task.id)).toEqual(["b", "a"]);
	});

	it("publishes the stored list as soon as an agent attaches, so a fresh launch shows recent chats without opening the history tab", async () => {
		// The welcome screen renders its recent-chats preview from `taskHistory`, and the store seeds it
		// empty. Nothing else fills it until the user opens the history screen or a task transitions, so
		// attaching the agent — the first moment the session store is reachable — has to re-read it.
		const { bridge, agent, stateHistory } = setup(false);
		expect(stateHistory()).toEqual([]);
		agent.sessions = [record("a"), record("b", { updatedAt: "2026-01-08T00:00:00.000Z" })];

		bridge.attachAgent(agent);
		// The refresh is fire-and-forget from `attachAgent`; let its promise chain settle.
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(stateHistory().map((task) => task.id)).toEqual(["b", "a"]);
	});

	it("opens a stored conversation by replacing the transcript, and switches to chat", async () => {
		const { bridge, agent, rows } = setup();
		const saved: HostClineMessage[] = [
			{ ts: 10, type: "say", say: "task", text: "old question", partial: false },
			{ ts: 11, type: "say", say: "text", text: "old answer", partial: false },
		];
		agent.sessions = [record("old")];
		agent.transcripts.set("old", saved);

		// A live conversation with a prompt nobody answered, which must not follow the user into the old one.
		bridge.store.beginTranscript({ clineMessages: [{ ts: 99, type: "say", say: "text", text: "now", partial: false }] });
		const pending = bridge.interactions.requestToolApproval({
			toolCallId: "c1",
			toolName: "editor",
			input: { path: "a.ts" },
			policy: { autoApprove: false },
		});
		const epochBefore = bridge.store.get().epoch;
		let openedChat = 0;
		bridge.events.subscribe("chatButtonClicked", () => {
			openedChat += 1;
		});

		const item = await bridge.history.showTaskWithId({ value: "old" });

		expect(item.id).toBe("old");
		expect(rows().map((row) => row.text)).toEqual(["old question", "old answer"]);
		// Same-epoch merges only ever add rows, so a replacement transcript needs a new fence.
		expect(Number(bridge.store.get().epoch)).toBeGreaterThan(Number(epochBefore));
		expect(openedChat).toBe(1);
		await expect(pending).resolves.toMatchObject({ approved: false });
	});


	it("deletes sessions, and clears the transcript when what it deleted is on screen", async () => {
		const { bridge, agent, rows, stateHistory } = setup();
		agent.sessions = [record("sess-current"), record("other")];
		bridge.store.beginTranscript({ clineMessages: [{ ts: 1, type: "say", say: "task", text: "live", partial: false }] });

		await bridge.history.deleteTasksWithIds({ value: ["sess-current"] });

		expect(agent.deleted).toEqual(["sess-current"]);
		expect(rows()).toHaveLength(0);
		expect(stateHistory().map((task) => task.id)).toEqual(["other"]);
	});

	it("keeps whatever else the runtime recorded when favoriting a task", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("a", { metadata: { totalCost: 0.25, tokensIn: 10 } })];

		await bridge.history.toggleTaskFavorite({ id: "a", isFavorited: true });

		expect(agent.metadataWrites).toEqual([["a", { totalCost: 0.25, tokensIn: 10, isFavorited: true }]]);
		const page = await bridge.history.getTaskHistory({ favoritesOnly: true });
		expect(page.tasks.map((task) => task.id)).toEqual(["a"]);
	});

	it("deletes history but not favorites, and reports how much went", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("keep", { metadata: { isFavorited: true } }), record("drop"), record("also-drop")];

		const result = await bridge.history.deleteAllTaskHistory();

		expect(result).toEqual({ tasksDeleted: 2 });
		expect(agent.sessions.map((session) => session.sessionId)).toEqual(["keep"]);
	});

	it("sizes the stored transcripts from what the records report", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("a", { metadata: { size: 120 } }), record("b", { metadata: { size: 30 } })];

		await expect(bridge.history.getTotalTasksSize()).resolves.toEqual({ value: "150" });
	});

	it("continues a saved conversation when a follow-up is typed into it", async () => {
		const { bridge, agent } = setup();
		// Nothing live to send into: the stored session was stopped when its turn ended. This core can reopen it.
		agent.currentSessionId = () => null;
		agent.continueStoredSession = async (sessionId, text) => {
			agent.continued.push([sessionId, text]);
			return sessionId;
		};
		agent.sessions = [record("old")];
		agent.transcripts.set("old", [{ ts: 5, type: "say", say: "task", text: "saved question", partial: false }]);

		await bridge.history.showTaskWithId({ value: "old" });

		await expect(bridge.tasks.askResponse({ responseType: "messageResponse", text: "and again?" })).resolves.toEqual({});
		expect(agent.continued).toEqual([["old", "and again?"]]);

		// The reopened conversation is live now, so the next message goes into it instead of resuming a second time.
		await bridge.tasks.askResponse({ responseType: "messageResponse", text: "one more" });
		expect(agent.sent).toEqual([["old", "one more"]]);
		expect(agent.continued).toHaveLength(1);
	});

	it("says so when the runtime cannot reopen a saved conversation", async () => {
		const { bridge, agent, rows } = setup();
		// No `continueStoredSession` on this core: it cannot read a stored transcript back into a session.
		agent.currentSessionId = () => null;
		agent.sessions = [record("old")];
		agent.transcripts.set("old", [{ ts: 5, type: "say", say: "task", text: "saved question", partial: false }]);

		await bridge.history.showTaskWithId({ value: "old" });

		await expect(bridge.tasks.askResponse({ responseType: "messageResponse", text: "and again?" })).rejects.toThrow(
			/no active session/,
		);
		const last = rows().at(-1);
		expect(last?.say).toBe("error");
		expect(String(last?.text)).toContain("could not be continued");
	});

	it("titles a record that has no metadata at all from its prompt", () => {
		expect(recordTitle({ sessionId: "x", prompt: "no metadata here" })).toBe("no metadata here");
	});

	it("sets currentTaskItem in state when a task is started, so the delete button is enabled", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("sess-current")];

		// Start a task — onSessionChange fires, which calls refreshHistory, which calls refresh().
		await bridge.tasks.newTask({ text: "How are you today" });
		// Let the fire-and-forget refresh settle.
		await new Promise((resolve) => setTimeout(resolve, 0));

		const currentTaskItem = bridge.store.get().currentTaskItem as Record<string, unknown> | null | undefined;
		expect(currentTaskItem).toBeTruthy();
		expect(currentTaskItem?.id).toBe("sess-current");
	});

	it("sets currentTaskItem when a stored conversation is opened from history", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("old", { metadata: { title: "old question" } })];
		agent.transcripts.set("old", [{ ts: 5, type: "say", say: "task", text: "saved question", partial: false }]);

		await bridge.history.showTaskWithId({ value: "old" });
		// onOpenStoredSession triggers a fire-and-forget refresh; let it settle.
		await new Promise((resolve) => setTimeout(resolve, 0));

		const currentTaskItem = bridge.store.get().currentTaskItem as Record<string, unknown> | null | undefined;
		expect(currentTaskItem).toBeTruthy();
		expect(currentTaskItem?.id).toBe("old");
	});

	it("sets currentTaskItem mid-turn, when the adapter announces the session it adopted", async () => {
		const { bridge, agent } = setup();
		// The record is in the store from the turn's start (the runtime persists it then), while
		// `startTask` — and with it the `newTask` RPC — is still pending: the first reply is streaming.
		agent.sessions = [record("sess-current")];
		let endTurn: (sessionId: string) => void = () => {};
		agent.startTask = () =>
			new Promise<string>((resolve) => {
				endTurn = resolve;
			});
		// The live id, like the adapter's once it has adopted it from the turn's first envelope.
		agent.currentSessionId = () => "sess-current";

		const starting = bridge.tasks.newTask({ text: "How are you today" });
		await new Promise((resolve) => setTimeout(resolve, 0));

		// The adapter announced the id it adopted — the host treats it like any session change.
		bridge.onSessionIdAdopted("sess-current");
		// Let the fire-and-forget refresh settle.
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Without the announcement the delete button would stay grayed out for the whole first turn:
		// nothing else publishes `currentTaskItem` until `newTask` resolves.
		const currentTaskItem = bridge.store.get().currentTaskItem as Record<string, unknown> | null | undefined;
		expect(currentTaskItem).toBeTruthy();
		expect(currentTaskItem?.id).toBe("sess-current");

		endTurn("sess-current");
		await starting;
	});

	it("points currentTaskItem at the new session when a new task starts over a stored conversation", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("old", { metadata: { title: "old question" } }), record("new")];
		agent.transcripts.set("old", [{ ts: 5, type: "say", say: "task", text: "saved question", partial: false }]);

		await bridge.history.showTaskWithId({ value: "old" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect((bridge.store.get().currentTaskItem as Record<string, unknown>)?.id).toBe("old");

		// A new task starts over the stored one — the turn is still warming up when the adapter
		// announces the new session. The screen is no longer the stored conversation, so the item
		// must follow the live session: the stored id still on screen would make the delete button
		// target a conversation the user already left.
		let endTurn: (sessionId: string) => void = () => {};
		agent.startTask = () =>
			new Promise<string>((resolve) => {
				endTurn = resolve;
			});
		agent.currentSessionId = () => "new";
		const starting = bridge.tasks.newTask({ text: "fresh question" });
		await new Promise((resolve) => setTimeout(resolve, 0));

		bridge.onSessionIdAdopted("new");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect((bridge.store.get().currentTaskItem as Record<string, unknown>)?.id).toBe("new");

		endTurn("new");
		await starting;
	});

	it("clears currentTaskItem when the task is cleared", async () => {
		const { bridge, agent } = setup();
		agent.sessions = [record("sess-current")];

		await bridge.tasks.newTask({ text: "How are you today" });
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Verify it was set.
		expect(bridge.store.get().currentTaskItem).toBeTruthy();

		// The mock agent's currentSessionId() always returns "sess-current" (like a
		// runtime that keeps reporting the last session even after stopTask). Simulate
		// the real behavior where the agent returns null after the session is stopped,
		// so that refresh() correctly sets currentTaskItem to null.
		agent.currentSessionId = () => null;

		await bridge.tasks.clearTask();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const currentTaskItem = bridge.store.get().currentTaskItem;
		expect(currentTaskItem).toBeFalsy();
	});
});

describe("remote sessions in history", () => {
	const remoteRecord = (id: string): HostSessionHistoryRecord =>
		record(id, { metadata: { executionTarget: "remote" } });

	it("merges the target's sessions into the list, and the target wins a duplicate", async () => {
		const remote = remoteBridgeStub([
			remoteRecord("remote-1"),
			record("both", { prompt: "target copy", metadata: { executionTarget: "remote" } }),
		]);
		const { bridge, agent } = setup(true, { remoteSessions: () => remote.bridge });
		// The phone's row for "both" came from running a turn in the imported conversation — the resume
		// start persists a store row of its own. The target still holds the session, so the target's
		// record is what the list renders, badge and all.
		agent.sessions = [record("both", { prompt: "phone copy" }), record("local-1")];

		const page = await bridge.history.getTaskHistory({});

		expect(page.tasks.map((task) => task.id).sort()).toEqual(["both", "local-1", "remote-1"]);
		const both = page.tasks.find((task) => task.id === "both");
		expect(both?.task).toBe("target copy");
		expect(both?.executionTarget).toBe("remote");
	});

	it("opens a remote session by fetching it from the target, and keeps the row badged", async () => {
		const remote = remoteBridgeStub([remoteRecord("remote-1")]);
		const { bridge, agent, rows } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [];
		agent.transcripts.set("remote-1", [{ ts: 5, type: "say", say: "task", text: "remote question", partial: false }]);
		// What the fetch does for real: the working copy lands under the phone's store. The list still
		// renders the target's record — the row stays badged, so the next open fetches again.
		remote.bridge.importSession = async (sessionId: string) => {
			remote.calls.imported.push(sessionId);
			agent.sessions.push(record(sessionId, { prompt: "remote question" }));
			return true;
		};

		const item = await bridge.history.showTaskWithId({ value: "remote-1" });

		expect(remote.calls.imported).toEqual(["remote-1"]);
		expect(item.id).toBe("remote-1");
		expect(item.executionTarget).toBe("remote");
		expect(rows().map((row) => row.text)).toEqual(["remote question"]);
	});

	it("says so when the copy fails, instead of opening a conversation the phone never held", async () => {
		const remote = remoteBridgeStub([remoteRecord("remote-1")]);
		const { bridge, agent } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [];
		remote.bridge.importSession = async () => false;

		// Falling through to the transcript read would die with the runtime's "session not found" — and
		// the webview swallows an RPC rejection without a word, so the tap looks dead with nothing in
		// Logcat to explain it. The handler names what can actually be wrong instead.
		await expect(bridge.history.showTaskWithId({ value: "remote-1" })).rejects.toThrow(/Could not copy session remote-1/);
	});

	it("serves the local copy while a mirror is pending, instead of overwriting it with the target's older state", async () => {
		const remote = remoteBridgeStub([remoteRecord("remote-1")]);
		const { bridge, agent, rows } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [record("remote-1", { prompt: "phone copy" })];
		agent.transcripts.set(
			"remote-1",
			[{ ts: 5, type: "say", say: "task", text: "the turn the target never got", partial: false }],
		);
		remote.bridge.hasUnmirroredChanges = () => true;

		const item = await bridge.history.showTaskWithId({ value: "remote-1" });

		// No re-fetch: the phone's copy is the only holder of that turn, and the target's state is older.
		expect(remote.calls.imported).toEqual([]);
		expect(item.id).toBe("remote-1");
		expect(rows().map((row) => row.text)).toEqual(["the turn the target never got"]);
	});

	it("retries the pending mirror when the local copy is served, so the target catches up without another settled turn", async () => {
		const remote = remoteBridgeStub([remoteRecord("remote-1")]);
		const { bridge, agent, rows } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [record("remote-1", { prompt: "phone copy" })];
		agent.transcripts.set(
			"remote-1",
			[{ ts: 5, type: "say", say: "task", text: "the turn the target never got", partial: false }],
		);
		remote.bridge.hasUnmirroredChanges = () => true;

		await bridge.history.showTaskWithId({ value: "remote-1" });

		// The push that failed at settle time is retried on open, so the target catches up even if no
		// further turn is ever settled on this phone — while the open itself still serves the phone's
		// copy (the retry only writes to the target; it never re-fetches).
		expect(remote.calls.imported).toEqual([]);
		expect(remote.calls.synced).toEqual(["remote-1"]);
		expect(rows().map((row) => row.text)).toEqual(["the turn the target never got"]);
	});

	it("drops the target's rows the moment the target stops answering", async () => {
		const remote = remoteBridgeStub([remoteRecord("remote-1")]);
		let reachable = true;
		remote.bridge.list = async () => {
			remote.calls.list += 1;
			return reachable ? [remoteRecord("remote-1")] : null;
		};
		// The production TTL only delays a re-probe; zero makes every listing a fresh probe, which is
		// what the disconnect transition actually has to show.
		const { bridge, agent } = setup(true, { remoteSessions: () => remote.bridge, remoteListTtlMs: 0 });
		agent.sessions = [record("local-1")];

		expect((await bridge.history.getTaskHistory({})).tasks.map((task) => task.id)).toContain("remote-1");

		reachable = false;

		const after = await bridge.history.getTaskHistory({});
		expect(after.tasks.map((task) => task.id)).toEqual(["local-1"]);
	});

	it("deletes the target's copies along with the phone's", async () => {
		const remote = remoteBridgeStub([]);
		const { bridge, agent } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [record("local-1")];

		await bridge.history.deleteTasksWithIds({ value: ["local-1", "remote-1"] });

		expect(agent.deleted).toEqual(["local-1"]);
		expect(remote.calls.deleted).toEqual(["local-1", "remote-1"]);
	});

	it("clearing history takes the cleared ids with it, and keeps favorites on both sides", async () => {
		const remote = remoteBridgeStub([remoteRecord("remote-1")]);
		const { bridge, agent } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [record("keep", { metadata: { isFavorited: true } }), record("drop")];

		const result = await bridge.history.deleteAllTaskHistory();

		expect(result).toEqual({ tasksDeleted: 1 });
		// "drop" and the target-only "remote-1" go; the favorite stays on both sides.
		expect([...remote.calls.deleted].sort()).toEqual(["drop", "remote-1"]);
	});

	it("copies a remote session over before favoriting it", async () => {
		const remote = remoteBridgeStub([remoteRecord("remote-1")]);
		const { bridge, agent } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [];
		remote.bridge.importSession = async (sessionId: string) => {
			remote.calls.imported.push(sessionId);
			agent.sessions.push(record(sessionId, { metadata: { tokensIn: 5 } }));
			return true;
		};

		await bridge.history.toggleTaskFavorite({ id: "remote-1", isFavorited: true });

		expect(remote.calls.imported).toEqual(["remote-1"]);
		expect(agent.metadataWrites).toEqual([["remote-1", { tokensIn: 5, isFavorited: true }]]);
	});

	it("mirrors the session back to the target once a turn settles, and not while it runs", async () => {
		const remote = remoteBridgeStub([]);
		const { bridge, agent } = setup(true, { remoteSessions: () => remote.bridge });
		agent.sessions = [record("sess-current")];
		await bridge.tasks.newTask({ text: "hi" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(remote.calls.synced).toEqual([]);

		bridge.tracker.turnStarted();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(remote.calls.synced).toEqual([]);

		bridge.tracker.turnCompleted();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(remote.calls.synced).toEqual(["sess-current"]);
	});
});

describe("the resume reseed of an open transcript", () => {
	const row = (ts: number, text: string, overrides: Partial<HostClineMessage> = {}): HostClineMessage => ({
		ts,
		type: "say",
		say: "text",
		text,
		...overrides,
	});

	it("reseeds a store the runtime left behind", async () => {
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [
			row(1, "first"),
			row(2, "the reply the store never got", { say: "completion_result" }),
		]);
		bridge.store.beginTranscript({ clineMessages: [row(1, "first")] });
		const epochBefore = bridge.store.get().epoch;

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(true);

		expect(rows().map((candidate) => candidate.text)).toEqual(["first", "the reply the store never got"]);
		expect(Number(bridge.store.get().epoch)).toBeGreaterThan(Number(epochBefore));
	});

	it("leaves a live turn's store alone", async () => {
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [row(1, "first"), row(2, "mid-turn reply")]);
		bridge.store.beginTranscript({ clineMessages: [row(1, "first")] });
		bridge.tracker.plan("streaming");

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(rows()).toHaveLength(1);
	});

	it("publishes nothing when the store already holds the runtime's rows", async () => {
		const { bridge, agent, rows } = setup();
		const transcript = [row(1, "first"), row(2, "second")];
		agent.transcripts.set("sess-current", transcript);
		bridge.store.beginTranscript({ clineMessages: transcript.map((candidate) => ({ ...candidate })) });
		const epochBefore = bridge.store.get().epoch;

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(rows()).toHaveLength(2);
		expect(Number(bridge.store.get().epoch)).toBe(Number(epochBefore));
	});

	it("flags a nothing-missing verdict whose session tail just settled as recent, so the resume retry re-asks", async () => {
		// The late persist of device logcat 2026-12-24: the turn settled while the page was hidden and
		// its last rows landed in the session file seconds after the resume reads. A `nothing-missing`
		// over a tail that recent can still grow, so the caller must re-ask instead of vouching.
		const { bridge, agent } = setup();
		const tail = Date.now();
		const transcript = [row(tail - 5_000, "first"), row(tail, "the final answer")];
		agent.transcripts.set("sess-current", transcript);
		bridge.store.beginTranscript({ clineMessages: transcript.map((candidate) => ({ ...candidate })) });

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(bridge.history.lastReseedVerdict).toBe("nothing-missing");
		expect(bridge.history.lastReseedTailRecent).toBe(true);
	});

	it("does not flag an old session tail recent — a healthy store pays no extra read", async () => {
		const { bridge, agent } = setup();
		const tail = Date.now() - 10 * 60_000;
		const transcript = [row(tail - 5_000, "first"), row(tail, "the final answer")];
		agent.transcripts.set("sess-current", transcript);
		bridge.store.beginTranscript({ clineMessages: transcript.map((candidate) => ({ ...candidate })) });

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(bridge.history.lastReseedVerdict).toBe("nothing-missing");
		expect(bridge.history.lastReseedTailRecent).toBe(false);
	});

	it("treats the store's completion retag as the runtime's plain tail", async () => {
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [row(1, "first"), row(2, "the final answer")]);
		bridge.store.beginTranscript({
			clineMessages: [row(1, "first"), row(2, "the final answer", { say: "completion_result" })],
		});

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(rows()).toHaveLength(2);
	});

	it("leaves a healthy store alone when the read minted new row ids", async () => {
		// Every fresh read of the session file mints new ts values. Comparing ids called a cache that
		// held every row stale on every resume and replaced it for nothing, re-minting the whole
		// transcript and demoting its completion retags along the way.
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [row(101, "first"), row(102, "second")]);
		bridge.store.beginTranscript({ clineMessages: [row(1, "first"), row(2, "second")] });
		const epochBefore = bridge.store.get().epoch;

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(rows().map((candidate) => candidate.ts)).toEqual([1, 2]);
		expect(Number(bridge.store.get().epoch)).toBe(Number(epochBefore));
	});

	it("keeps a pending approval card the session file cannot carry", async () => {
		// The card lives only in the store: the session file holds the tool call, not the prompt.
		// Replacing the transcript wholesale deleted the card under the phase anchored to it, which is
		// a "has a question" notification over a screen with no question on it.
		const { bridge, agent, rows } = setup();
		const card = row(2, "run rm -rf build?", { type: "ask", ask: "command" });
		agent.transcripts.set("sess-current", [row(11, "do the thing", { say: "task" })]);
		bridge.store.beginTranscript({
			clineMessages: [row(1, "do the thing", { say: "task" }), card],
		});
		const epochBefore = bridge.store.get().epoch;

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(rows()).toHaveLength(2);
		expect(rows()[1]).toMatchObject({ ask: "command" });
		expect(Number(bridge.store.get().epoch)).toBe(Number(epochBefore));
	});

	it("does not append the pending card's projected twin beside the card", async () => {
		// The session file spells the same exchange as a plain `say:command` row while the card waits
		// for an answer. Comparing the card's `ask` kind against the row's `say` kind called the row
		// missing and appended it: the same command on screen twice, the card waiting and the twin
		// already reading "Skipped" — on every resume, for every open approval.
		const { bridge, agent, rows } = setup();
		const card = row(2, "echo hello", { type: "ask", ask: "command" });
		agent.transcripts.set("sess-current", [
			row(11, "run it", { say: "task" }),
			row(12, "echo hello", { say: "command" }),
		]);
		bridge.store.beginTranscript({
			clineMessages: [row(1, "run it", { say: "task" }), card],
		});
		const epochBefore = bridge.store.get().epoch;

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(rows()).toHaveLength(2);
		expect(rows()[1]).toMatchObject({ ask: "command" });
		expect(Number(bridge.store.get().epoch)).toBe(Number(epochBefore));
	});

	it("never shrinks a store holding a paragraph the session never persisted", async () => {
		// An aborted turn leaves its closed paragraph in the store while the session file stops at the
		// last persisted message. A wholesale replace deleted exactly the rows the user had read.
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [row(11, "first")]);
		bridge.store.beginTranscript({ clineMessages: [row(1, "first"), row(2, "the closed paragraph")] });

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);
		expect(rows().map((candidate) => candidate.text)).toEqual(["first", "the closed paragraph"]);
	});

	it("appends the missing reply after a divider the file cannot carry", async () => {
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [row(11, "first"), row(12, "the reply")]);
		bridge.store.beginTranscript({
			clineMessages: [row(1, "first"), row(2, "a divider", { say: "compaction" })],
		});

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(true);
		expect(rows().map((candidate) => candidate.text)).toEqual(["first", "a divider", "the reply"]);
	});

	it("retries the session read once when the first attempt fails", async () => {
		// A transient read failure used to strand the store on stale rows: the resume repair's
		// caught-up check then compared the page against that stale store, answered "current" (they
		// agree on the stale rows), and nothing repaired the screen until the user reopened the task.
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [row(1, "first"), row(2, "the reply the store never got")]);
		bridge.store.beginTranscript({ clineMessages: [row(1, "first")] });
		let reads = 0;
		const original = agent.readSessionTranscript.bind(agent);
		agent.readSessionTranscript = async (sessionId: string) => {
			reads += 1;
			if (reads === 1) {
				throw new Error("bridge hiccup");
			}
			return original(sessionId);
		};

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(true);

		expect(reads).toBe(2);
		expect(rows().map((candidate) => candidate.text)).toEqual(["first", "the reply the store never got"]);
	});

	it("gives up after the retry when the session read keeps failing", async () => {
		// The retry is one read, not a loop: a target that is genuinely gone must not stall the
		// resume past it. The store keeps what it holds, and the repair falls through to the page
		// check — the rebuild cap is the backstop for a page that stays behind after that.
		const { bridge, agent, rows } = setup();
		agent.transcripts.set("sess-current", [row(1, "first"), row(2, "the reply")]);
		bridge.store.beginTranscript({ clineMessages: [row(1, "first")] });
		let reads = 0;
		agent.readSessionTranscript = async () => {
			reads += 1;
			throw new Error("bridge hiccup");
		};

		expect(await bridge.history.reseedOpenTranscriptIfStale()).toBe(false);

		expect(reads).toBe(2);
		expect(rows().map((candidate) => candidate.text)).toEqual(["first"]);
	});
});
