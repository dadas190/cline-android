import { describe, expect, it } from "bun:test";
import type { AgentClient } from "../src/agent/agent-client";
import { AskCoordinator, buildToolApprovalAskMessage, parseMcpToolName } from "../src/agent/approvals";
import type { HostClineMessage } from "../src/agent/display-mapping";
import { TurnTracker } from "../src/agent/turn-tracker";
import { registerBootServices } from "../src/rpc/boot-services";
import { HostStateStore } from "../src/rpc/host-state";
import { RpcRouter } from "../src/rpc/router";
import type { HostOutbound } from "../src/protocol";

function setup() {
	const store = new HostStateStore({ platform: "android" });
	const tracker = new TurnTracker(store);
	const logs: string[] = [];
	const coordinator = new AskCoordinator({ store, tracker, log: (message) => logs.push(message) });
	const messages = () => store.get().clineMessages as HostClineMessage[];
	const turnState = () => store.get().turnState as { phase: string; anchorTs?: number; seq: number } | undefined;
	return { store, tracker, coordinator, messages, turnState, logs };
}

const approvalRequest = (overrides: Record<string, unknown> = {}) => ({
	toolCallId: "call-1",
	toolName: "write_file",
	input: { path: "/repo/app.ts", content: "export const a = 1;" },
	policy: { autoApprove: false },
	...overrides,
});

describe("buildToolApprovalAskMessage", () => {
	it("renders shell tools as a command row with joined commands", () => {
		const message = buildToolApprovalAskMessage("run_commands", { commands: ["ls", "pwd"] }, 100);

		expect(message).toEqual({ ts: 100, type: "ask", ask: "command", text: "ls && pwd", partial: false });
	});

	it("renders structured run_commands entries as the shell line that will actually run", () => {
		// `normalizeRunCommandsInput` in core accepts `{ command, args }` alongside bare strings, so a row that only
		// reads strings showed nothing at all — the approval card came up blank on a device.
		const structured = buildToolApprovalAskMessage(
			"run_commands",
			{ commands: [{ command: "git", args: ["status", "--short"] }, "pwd"] },
			1,
		);
		expect(structured.text).toBe("git status --short && pwd");

		const quoted = buildToolApprovalAskMessage("run_commands", { commands: [{ command: "echo", args: ["two words"] }] }, 1);
		expect(quoted.text).toBe('echo "two words"');

		const single = buildToolApprovalAskMessage("execute_command", { command: "ls -la" }, 1);
		expect(single.text).toBe("ls -la");

		// Args arrive JSON-encoded when the model serialised them; echo the decoded line, not the escaped string.
		const serialized = buildToolApprovalAskMessage("run_commands", '{"commands":["pwd"]}', 1);
		expect(serialized.text).toBe("pwd");
	});

	it("never emits a blank command row, because an empty approval cannot be decided", () => {
		const unrecognisedEntry = buildToolApprovalAskMessage("run_commands", { commands: [{ script: "echo hi" }] }, 1);
		expect(unrecognisedEntry.text).toContain("run_commands");
		expect(unrecognisedEntry.text).toContain("echo hi");

		const empty = buildToolApprovalAskMessage("run_commands", {}, 1);
		expect((empty.text ?? "").length).toBeGreaterThan(0);
	});

	it("renders MCP tools as a use_mcp_server row with the server/tool split", () => {
		expect(parseMcpToolName("github__create_issue")).toEqual({ serverName: "github", toolName: "create_issue" });
		expect(parseMcpToolName("read_files")).toBeUndefined();

		const message = buildToolApprovalAskMessage("github__create_issue", { title: "Bug" }, 101);
		expect(message.ask).toBe("use_mcp_server");
		expect(JSON.parse(message.text ?? "{}")).toEqual({
			type: "use_mcp_tool",
			serverName: "github",
			toolName: "create_issue",
			arguments: JSON.stringify({ title: "Bug" }),
		});
	});

	it("maps known tools onto a ClineSayTool payload", () => {
		const read = JSON.parse(buildToolApprovalAskMessage("read_file", { path: "/a.ts", start_line: 3, end_line: 9 }, 1).text ?? "{}");
		expect(read).toEqual({ tool: "readFile", path: "/a.ts", readLineStart: 3, readLineEnd: 9 });

		const search = JSON.parse(buildToolApprovalAskMessage("search_files", { path: "src", regex: "foo" }, 1).text ?? "{}");
		expect(search.tool).toBe("searchFiles");

		const write = JSON.parse(buildToolApprovalAskMessage("write_file", { path: "/a.ts", content: "x" }, 1).text ?? "{}");
		expect(write).toEqual({ tool: "newFileCreated", path: "/a.ts", content: "x" });
	});

	it("passes an unknown tool through under its own name", () => {
		// It used to be labelled `editedExistingFile` "to be safe", which showed a phone user a blank card
		// titled "Cline wants to edit this file:" for a call that touched no file. The extension passes the
		// name through, and the host log naming the tool is what makes an unmapped one findable.
		const payload = JSON.parse(buildToolApprovalAskMessage("mystery_tool", { path: "/a.ts" }, 1).text ?? "{}");
		expect(payload).toEqual({ tool: "mystery_tool", path: "/a.ts" });
	});
});

describe("AskCoordinator.requestToolApproval", () => {
	it("auto-approves without opening a prompt", async () => {
		const { coordinator, messages, turnState } = setup();

		await expect(coordinator.requestToolApproval(approvalRequest({ policy: { autoApprove: true } }))).resolves.toEqual({
			approved: true,
		});

		expect(messages()).toEqual([]);
		expect(turnState()).toBeUndefined();
	});

	it("emits an ask row and anchors awaiting_approval to its ts", async () => {
		const { coordinator, messages, turnState } = setup();

		const pending = coordinator.requestToolApproval(approvalRequest());
		await Promise.resolve();

		const row = messages()[0];
		expect(row?.type).toBe("ask");
		expect(row?.ask).toBe("tool");
		expect(turnState()).toEqual({ phase: "awaiting_approval", anchorTs: row?.ts, seq: 1 });

		coordinator.resolvePending("yesButtonClicked");
		await expect(pending).resolves.toEqual({ approved: true });
	});

	it("settles for a reply delivered from inside the state notification", async () => {
		const { store, coordinator, turnState } = setup();
		// Subscribers run synchronously inside patch(), so this answers while the ask row is
		// still being posted. A resolver installed after the emit would hang the agent loop.
		const unsubscribe = store.subscribe(() => {
			if ((store.get().clineMessages as HostClineMessage[]).length === 1) {
				coordinator.resolvePending("yesButtonClicked");
			}
		});

		await expect(coordinator.requestToolApproval(approvalRequest())).resolves.toEqual({ approved: true });
		// The answer must not be overwritten back to awaiting_approval by the emitting path.
		expect(turnState()?.phase).toBe("streaming");
		unsubscribe();
	});
});

describe("AskCoordinator.resolvePending", () => {
	it("retires an answered card's id for the transcript row that replaces it", async () => {
		const { coordinator, messages } = setup();

		const pending = coordinator.requestToolApproval(approvalRequest({ toolName: "run_commands", input: { commands: ["ls"] } }));
		await Promise.resolve();
		const cardTs = messages()[0]?.ts;
		expect(coordinator.pendingToolCallId()).toBe("call-1");

		coordinator.resolvePending("yesButtonClicked");
		await pending;

		expect(coordinator.pendingToolCallId()).toBeUndefined();
		expect(coordinator.claimRetiredRow("call-1")).toBe(cardTs);
		// Once only: the next refresh must mint its own id rather than collide with the row already out.
		expect(coordinator.claimRetiredRow("call-1")).toBeUndefined();
	});

	it("leaves a cancelled card in place rather than retiring it for adoption", async () => {
		const { coordinator, messages } = setup();

		const pending = coordinator.requestToolApproval(approvalRequest());
		await Promise.resolve();

		coordinator.cancelPending("The task was cleared.");
		await pending;

		// Deliberate: the user should still see what was asked, and every cancel path resets the
		// conversation, so an adopted id would only strand a row the next transcript never claims.
		expect(coordinator.claimRetiredRow("call-1")).toBeUndefined();
		expect(messages().some((row) => row.ask === "tool")).toBe(true);
	});

	it("remembers a refusal so its error result does not become a row", async () => {
		const { coordinator } = setup();

		const rejected = coordinator.requestToolApproval(approvalRequest({ toolName: "run_commands" }));
		await Promise.resolve();
		expect(coordinator.wasDenied("call-1")).toBe(false);

		coordinator.resolvePending("noButtonClicked", "no thanks");
		await rejected;

		expect(coordinator.wasDenied("call-1")).toBe(true);
	});

	it("does not treat an approval as a refusal", async () => {
		const { coordinator } = setup();

		const approved = coordinator.requestToolApproval(approvalRequest());
		await Promise.resolve();
		coordinator.resolvePending("yesButtonClicked");
		await approved;

		expect(coordinator.wasDenied("call-1")).toBe(false);
	});

	it("forgets retired card ids when the conversation is reset", async () => {
		const { coordinator } = setup();

		const pending = coordinator.requestToolApproval(approvalRequest());
		await Promise.resolve();
		coordinator.resolvePending("yesButtonClicked");
		await pending;

		coordinator.clearRows();
		expect(coordinator.claimRetiredRow("call-1")).toBeUndefined();
	});

	it("does not gate the tool that asks the user a question", async () => {
		const { coordinator, messages, logs } = setup();

		// Gating it put an Approve/Reject card in front of the question itself: two prompts to reach one.
		await expect(coordinator.requestToolApproval(approvalRequest({ toolName: "ask_question" }))).resolves.toEqual({
			approved: true,
		});

		expect(messages()).toHaveLength(0);
		expect(logs.join("\n")).toContain("passing through the user's own prompt tool");
	});

	it("denies with a reason that says the call did not run, and records the feedback", async () => {
		const { coordinator, messages, turnState } = setup();

		const pending = coordinator.requestToolApproval(approvalRequest({ toolName: "editor" }));
		await Promise.resolve();

		expect(coordinator.resolvePending("noButtonClicked", "use tabs instead of spaces")).toBe(true);

		const result = await pending;
		expect(result.approved).toBe(false);
		expect(result.reason).toContain("did NOT run");
		expect(result.reason).toContain("use tabs instead of spaces");

		const rows = messages();
		expect(rows[rows.length - 1]).toMatchObject({ type: "say", say: "user_feedback", text: "use tabs instead of spaces" });
		expect(turnState()?.phase).toBe("streaming");
	});

	it("leaves the approval open when the reply is a typed message", async () => {
		const { coordinator, turnState } = setup();

		const pending = coordinator.requestToolApproval(approvalRequest());
		await Promise.resolve();
		const askTs = coordinator.pendingAskTs();

		expect(coordinator.resolvePending("messageResponse", "wait, what does this touch?")).toBe(false);
		expect(coordinator.hasPending()).toBe(true);
		expect(turnState()).toMatchObject({ phase: "awaiting_approval", anchorTs: askTs });

		// The prompt is still answerable afterwards.
		coordinator.resolvePending("yesButtonClicked");
		await expect(pending).resolves.toEqual({ approved: true });
	});

	it("reports nothing pending when there is no ask in flight", () => {
		const { coordinator } = setup();

		expect(coordinator.resolvePending("yesButtonClicked")).toBe(false);
	});
});

describe("AskCoordinator.askQuestion", () => {
	it("asks as a followup row and resolves with the typed answer", async () => {
		const { coordinator, messages, turnState } = setup();

		const answer = coordinator.askQuestion("Which target?", ["Termux", "SSH"]);
		await Promise.resolve();

		const row = messages()[0];
		expect(row?.ask).toBe("followup");
		expect(JSON.parse(row?.text ?? "{}")).toEqual({ question: "Which target?", options: ["Termux", "SSH"] });
		expect(turnState()).toMatchObject({ phase: "awaiting_followup", anchorTs: row?.ts });

		expect(coordinator.resolvePending("messageResponse", "Termux")).toBe(true);
		await expect(answer).resolves.toBe("Termux");
	});
});

describe("AskCoordinator.cancelPending", () => {
	it("settles a blocked approval so the agent loop cannot hang after a cancel", async () => {
		const { coordinator } = setup();

		const pending = coordinator.requestToolApproval(approvalRequest());
		await Promise.resolve();

		coordinator.cancelPending("The task was cancelled before this request was answered.");

		const result = await pending;
		expect(result.approved).toBe(false);
		expect(result.reason).toContain("cancelled");
		expect(coordinator.hasPending()).toBe(false);
	});

	it("rejects a pending question", async () => {
		const { coordinator } = setup();

		const answer = coordinator.askQuestion("Which target?");
		await Promise.resolve();

		coordinator.cancelPending("The task was cleared before this request was answered.");

		await expect(answer).rejects.toThrow("cleared");
	});

	it("is a no-op with nothing pending", () => {
		const { coordinator } = setup();

		expect(() => coordinator.cancelPending("nothing outstanding")).not.toThrow();
		expect(coordinator.hasPending()).toBe(false);
	});
});

describe("AskCoordinator message ids", () => {
	it("assigns strictly increasing ts even within the same millisecond", async () => {
		const { coordinator, messages } = setup();

		const first = coordinator.requestToolApproval(approvalRequest());
		await Promise.resolve();
		coordinator.resolvePending("noButtonClicked");
		await first;

		const second = coordinator.requestToolApproval(approvalRequest({ toolCallId: "call-2" }));
		await Promise.resolve();

		const timestamps = messages().map((message) => message.ts);
		expect(new Set(timestamps).size).toBe(timestamps.length);
		expect(timestamps.every((ts, index) => index === 0 || ts > (timestamps[index - 1] as number))).toBe(true);

		coordinator.resolvePending("yesButtonClicked");
		await second;
	});
});

describe("approvals through TaskService", () => {
	class FakeAgent implements AgentClient {
		sent: Array<[string, string]> = [];
		aborted: string[] = [];
		async startTask(): Promise<string> {
			return "sess-1";
		}
		async sendInput(sessionId: string, text: string): Promise<void> {
			this.sent.push([sessionId, text]);
		}
		async abortTask(sessionId: string): Promise<void> {
			this.aborted.push(sessionId);
		}
		async stopTask(): Promise<void> {}
		subscribe(): () => void {
			return () => {};
		}
	}

	function rpcSetup() {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} });
		const agent = new FakeAgent();
		bridge.attachAgent(agent);
		const call = (method: string, message: unknown = {}, requestId = `r-${method}`) =>
			router.handle({
				type: "grpc_request",
				grpc_request: { service: "TaskService", method, message, request_id: requestId, is_streaming: false },
			});
		return { frames, bridge, agent, call };
	}

	it("settles the pending approval from askResponse instead of sending it as input", async () => {
		const { bridge, agent, call } = rpcSetup();
		await call("newTask", { text: "do a thing" });

		const pending = bridge.interactions.requestToolApproval(approvalRequest());
		await Promise.resolve();

		await call("askResponse", { responseType: "yesButtonClicked" });

		await expect(pending).resolves.toEqual({ approved: true });
		// The approval decision went to the SDK callback, not into the transcript as a prompt.
		expect(agent.sent).toEqual([]);
	});

	it("routes a typed message to the agent while the approval stays open", async () => {
		const { bridge, agent, call } = rpcSetup();
		await call("newTask", { text: "do a thing" });

		const pending = bridge.interactions.requestToolApproval(approvalRequest());
		await Promise.resolve();

		await call("askResponse", { responseType: "messageResponse", text: "hold on" });

		expect(agent.sent).toEqual([["sess-1", "hold on"]]);
		expect(bridge.interactions.hasPending()).toBe(true);

		bridge.interactions.resolvePending("noButtonClicked");
		await expect(pending).resolves.toMatchObject({ approved: false });
	});

	it("releases a blocked approval when the task is cancelled", async () => {
		const { bridge, agent, call } = rpcSetup();
		await call("newTask", { text: "do a thing" });

		const pending = bridge.interactions.requestToolApproval(approvalRequest());
		await Promise.resolve();

		await call("cancelTask");

		await expect(pending).resolves.toMatchObject({ approved: false });
		expect(agent.aborted).toEqual(["sess-1"]);
	});
});

describe("host-owned rows", () => {
	it("exposes a pending approval so a transcript refresh cannot erase it", async () => {
		const { coordinator } = setup();
		const settled = coordinator.requestToolApproval(approvalRequest());

		expect(coordinator.hostRows()).toHaveLength(1);
		expect(coordinator.hostRows()[0]).toMatchObject({ type: "ask", ask: "tool" });

		coordinator.resolvePending("yesButtonClicked");
		await expect(settled).resolves.toEqual({ approved: true });
		// Approved: the transcript's own tool row supersedes the prompt.
		expect(coordinator.hostRows()).toHaveLength(0);
	});

	it("keeps rejection feedback as a host row, since the transcript never carries it", async () => {
		const { coordinator } = setup();
		const settled = coordinator.requestToolApproval(approvalRequest());
		coordinator.resolvePending("noButtonClicked", "use tabs instead");
		await settled;

		expect(coordinator.hostRows()).toHaveLength(1);
		expect(coordinator.hostRows()[0]).toMatchObject({ type: "say", say: "user_feedback", text: "use tabs instead" });
	});

	it("turns an answered question into a visible reply row", async () => {
		const { coordinator, messages } = setup();
		const answered = coordinator.askQuestion("Which target?", ["termux", "ssh"]);
		const askTs = coordinator.hostRows()[0]?.ts;

		coordinator.resolvePending("messageResponse", "termux");
		await expect(answered).resolves.toBe("termux");

		expect(coordinator.hostRows()).toHaveLength(1);
		expect(coordinator.hostRows()[0]).toMatchObject({ ts: askTs, type: "say", say: "user_feedback", text: "termux" });
		// The row the webview is looking at changed in place rather than gaining a duplicate.
		expect(messages().filter((row) => row.ts === askTs)).toHaveLength(1);
		expect(messages().at(-1)).toMatchObject({ say: "user_feedback", text: "termux" });
	});

	it("leaves a cancelled prompt on screen without buttons to press", async () => {
		const { coordinator, tracker, turnState } = setup();
		const settled = coordinator.requestToolApproval(approvalRequest());
		const askTs = coordinator.hostRows()[0]?.ts;
		expect(turnState()?.anchorTs).toBe(askTs);

		// What `cancelTask` does: settle the prompt, then move the phase off its anchor.
		coordinator.cancelPending("task cleared");
		tracker.turnAborted();
		await expect(settled).resolves.toMatchObject({ approved: false });

		// The row stays (the user should still see what was asked) and nothing anchors to it, so
		// the footer renders no Approve/Reject buttons.
		expect(coordinator.hostRows()).toHaveLength(1);
		expect(turnState()?.anchorTs).toBeUndefined();
	});
});

describe("AskCoordinator auto-approval", () => {
	/** The same coordinator as `setup()`, but answering from a fixed set of toggles. */
	function withToggles(approve: (toolName: string) => boolean) {
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const logs: string[] = [];
		const coordinator = new AskCoordinator({
			store,
			tracker,
			shouldAutoApprove: approve,
			log: (message) => logs.push(message),
		});
		return { store, coordinator, logs, messages: () => store.get().clineMessages as HostClineMessage[] };
	}

	it("runs a tool the user already allowed without putting a card on screen", async () => {
		const { coordinator, logs, messages } = withToggles((tool) => tool === "read_files");

		const result = await coordinator.requestToolApproval(approvalRequest({ toolName: "read_files" }));

		expect(result.approved).toBe(true);
		expect(coordinator.hasPending()).toBe(false);
		expect(messages()).toHaveLength(0);
		expect(logs.join("\n")).toContain("auto-approved by settings");
	});

	it("still prompts for a tool the user did not allow", async () => {
		const { coordinator, messages } = withToggles(() => false);

		const pending = coordinator.requestToolApproval(approvalRequest({ toolName: "write_to_file" }));

		// The card and its phase are published before the promise settles, so the footer has buttons to press.
		expect(coordinator.hasPending()).toBe(true);
		expect(messages()).toHaveLength(1);

		coordinator.cancelPending("test teardown");
		await expect(pending).resolves.toMatchObject({ approved: false });
	});

	it("re-asks on the next call, so a toggle flipped mid-conversation takes effect", async () => {
		let allowEdits = false;
		const { coordinator, messages } = withToggles((tool) => allowEdits && tool === "editor");

		const first = coordinator.requestToolApproval(approvalRequest({ toolName: "editor" }));
		expect(coordinator.hasPending()).toBe(true);
		coordinator.cancelPending("test teardown");
		await first;

		allowEdits = true;
		await expect(coordinator.requestToolApproval(approvalRequest({ toolName: "editor" }))).resolves.toMatchObject({
			approved: true,
		});
		expect(messages()).toHaveLength(1); // only the first call's card
	});
});

describe("AskCoordinator: a question the runtime abandoned", () => {
	it("routes the next message as a follow-up instead of answering a dead prompt", async () => {
		const { tracker, coordinator, messages, logs } = setup();
		let answered: string | undefined;
		void coordinator.askQuestion("Which file?").then((answer) => {
			answered = answer;
		});
		expect(tracker.current()).toBe("awaiting_followup");

		// The turn moved on without the prompt — a session closing while the app sat in the background is
		// how this shows up in the field. The footer no longer says an answer is owed.
		tracker.idle();
		await Promise.resolve();

		const consumed = coordinator.resolvePending("messageResponse", "the second one");
		await Promise.resolve();

		// The text is a follow-up: the caller keeps it and routes it to the agent rather than letting a
		// promise nobody awaits swallow it.
		expect(consumed).toBe(false);
		expect(coordinator.hasPending()).toBe(false);
		expect(answered).toBeUndefined();
		// And the abandoned card stops advertising an input nothing can satisfy.
		expect(messages().some((row) => row.ask === "followup")).toBe(false);
		expect(messages().some((row) => row.say === "text")).toBe(true);
		expect(logs.some((line) => line.includes("dropping a question"))).toBe(true);
	});

	it("still answers the question while the footer says one is owed", async () => {
		const { coordinator } = setup();
		let answered: string | undefined;
		void coordinator.askQuestion("Which file?").then((answer) => {
			answered = answer;
		});

		const consumed = coordinator.resolvePending("messageResponse", "the second one");
		await Promise.resolve();

		expect(consumed).toBe(true);
		expect(answered).toBe("the second one");
	});
});

describe("AskCoordinator: prompt ordering", () => {
	it("flushes live streamed rows before the card reaches the store", () => {
		// The webview pins a row where it first arrives and never moves it, so a card that reached the
		// screen before a streamed row would keep that row below it for the conversation. The flush
		// ships what is still streaming first; the stand-in below patches a row the way that flush
		// would, and it has to land ahead of the ask row.
		const { store, coordinator } = setup();
		const flushed: number[] = [];
		coordinator.attachStreamFlush(() => {
			flushed.push(1);
			store.patch({
				clineMessages: [
					...(store.get().clineMessages as HostClineMessage[]),
					{ ts: 5, type: "say", say: "text", text: "still streaming", partial: true },
				],
			});
		});

		void coordinator.askQuestion("what does the persistent notification actually say?");

		const rows = store.get().clineMessages as HostClineMessage[];
		expect(rows.map((row) => (row.type === "ask" ? "ask" : row.say))).toEqual(["text", "ask"]);
		expect(flushed).toHaveLength(1);
	});

	it("asks without a flush attached, so a host with no partial stream still prompts", () => {
		const { coordinator, messages } = setup();
		void coordinator.askQuestion("which file?");

		expect(messages().some((row) => row.ask === "followup")).toBe(true);
	});
});
