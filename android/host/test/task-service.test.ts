import { describe, expect, it } from "bun:test";
import type { AgentClient, AgentEvent, EditAndRegenerateInput, StartTaskInput } from "../src/agent/agent-client";
import { registerBootServices } from "../src/rpc/boot-services";
import { HostStateStore } from "../src/rpc/host-state";
import { RpcRouter } from "../src/rpc/router";
import type { HostOutbound } from "../src/protocol";

class FakeAgent implements AgentClient {
	started: StartTaskInput[] = [];
	sent: Array<[string, string]> = [];
	aborted: string[] = [];
	stopped: string[] = [];
	failNextStart: Error | null = null;
	failNextSend: Error | null = null;
	/** Makes the next `abortTask` reject, the way a runtime that has gone away would. */
	failNextAbort: Error | null = null;
	/**
	 * Holds the next `startTask` open with no session id, the way `core.start()` does through its warm-up
	 * after the previous conversation has been retired. [releaseStart] lets it finish.
	 */
	deferNextStart = false;
	private startGate?: () => void;
	/** Whether the runtime can reopen a stored conversation. Off by default; a fixture opts in to
	/** prove a follow-up survives the session behind it dying. */
	canContinue = false;
	continued: Array<[string, string]> = [];
	/** The attachments handed over with each `sendInput`, positionally parallel to `sent`. */
	sentAttachments: Array<{ images?: string[]; files?: string[] } | undefined> = [];
	/** The attachments handed over with each `continueStoredSession`, positionally parallel to `continued`. */
	continuedAttachments: Array<{ images?: string[]; files?: string[] } | undefined> = [];
	/** `editMessageAndRegenerate` inputs, in call order. */
	edits: EditAndRegenerateInput[] = [];
	failNextEdit: Error | null = null;
	/**
	 * An instance field rather than a prototype method, so a test can `delete` it to stand in for an
	 * agent without edit support — the port declares `editAndRegenerate` optional for exactly that.
	 */
	editAndRegenerate = async (input: EditAndRegenerateInput): Promise<string> => {
		if (this.failNextEdit) {
			const error = this.failNextEdit;
			this.failNextEdit = null;
			throw error;
		}
		this.edits.push(input);
		// The rebuilt conversation is a new session, adopted the way a fresh `startTask` id is.
		this.liveSessionId = `sess-edited-${this.edits.length}`;
		return this.liveSessionId;
	};
	/** What the agent knows mid-turn, before `startTask` resolves. */
	liveSessionId: string | null = null;
	/** The footer at the moment input was handed over — pins *when* the phase gets stamped. */
	observePhase?: () => unknown;
	phaseAtSend: unknown;

	async startTask(input: StartTaskInput): Promise<string> {
		if (this.failNextStart) {
			const error = this.failNextStart;
			this.failNextStart = null;
			throw error;
		}
		this.started.push(input);
		if (this.deferNextStart) {
			this.deferNextStart = false;
			// The conversation behind it is gone and this one has reported nothing yet: exactly the window
			// where `core.start()` has not resolved and no envelope has revealed an id.
			this.liveSessionId = null;
			await new Promise<void>((resolve) => {
				this.startGate = resolve;
			});
			this.startGate = undefined;
		}
		this.liveSessionId = `sess-${this.started.length}`;
		return this.liveSessionId;
	}
	/** Lets a `deferNextStart` task finish, as its turn ending would. */
	releaseStart(): void {
		this.startGate?.();
	}
	currentSessionId(): string | null {
		return this.liveSessionId;
	}
	async sendInput(sessionId: string, text: string, attachments?: { images?: string[]; files?: string[] }): Promise<void> {
		if (this.failNextSend) {
			const error = this.failNextSend;
			this.failNextSend = null;
			throw error;
		}
		this.phaseAtSend = this.observePhase?.();
		this.sent.push([sessionId, text]);
		this.sentAttachments.push(attachments);
	}
	async continueStoredSession(id: string, text: string, attachments?: { images?: string[]; files?: string[] }): Promise<string> {
		if (!this.canContinue) {
			throw new Error(`no stored session ${id}`);
		}
		this.continued.push([id, text]);
		this.continuedAttachments.push(attachments);
		return `sess-reopened-${this.continued.length}`;
	}
	async abortTask(sessionId: string): Promise<void> {
		if (this.failNextAbort) {
			const error = this.failNextAbort;
			this.failNextAbort = null;
			throw error;
		}
		this.aborted.push(sessionId);
	}
	async stopTask(sessionId: string): Promise<void> {
		this.stopped.push(sessionId);
	}
	subscribe(_listener: (event: AgentEvent) => void): () => void {
		return () => {};
	}
}

function setup(withAgent = true) {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} });
	const agent = new FakeAgent();
	if (withAgent) {
		bridge.attachAgent(agent);
	}
	agent.observePhase = () => (bridge.store.get().turnState as { phase?: string } | undefined)?.phase;
	const call = (method: string, message: unknown = {}, requestId = `r-${method}`) =>
		router.handle({
			type: "grpc_request",
			grpc_request: { service: "TaskService", method, message, request_id: requestId, is_streaming: false },
		});
	return { router, frames, bridge, agent, call };
}

const frameFor = (frames: HostOutbound[], requestId: string) =>
	frames.find((frame) => frame.grpc_response.request_id === requestId)?.grpc_response;

describe("TaskService.newTask", () => {
	it("fails loudly instead of pretending when no agent is attached", async () => {
		const { frames, call } = setup(false);

		await call("newTask", { text: "hi" });

		expect(frameFor(frames, "r-newTask")?.error).toInclude("No agent client attached");
	});

	it("starts a session and puts the turn into streaming", async () => {
		const { frames, bridge, agent, call } = setup();

		await call("newTask", { text: "add a login form", images: ["data:image/png;base64,x"] });

		expect(frameFor(frames, "r-newTask")?.message).toEqual({ value: "sess-1" });
		expect(agent.started[0]?.text).toBe("add a login form");
		expect(bridge.store.get().turnState).toEqual({ phase: "streaming", seq: 1 });
	});

	it("marks the turn failed when the agent cannot start", async () => {
		const { bridge, agent, call } = setup();
		agent.failNextStart = new Error("provider unavailable");

		await call("newTask", { text: "hi" });

		expect(bridge.store.get().turnState).toMatchObject({ phase: "error" });
	});

	it("refuses cloud execution rather than silently running locally", async () => {
		const { frames, agent, call } = setup();

		await call("newTask", { text: "hi", executionTarget: "cloud" });

		expect(frameFor(frames, "r-newTask")?.error).toInclude("Cloud execution is not available");
		expect(agent.started).toHaveLength(0);
	});

	it("rejects an empty prompt without touching the agent", async () => {
		const { frames, agent, call } = setup();

		await call("newTask", { text: "   " });

		expect(frameFor(frames, "r-newTask")?.error).toInclude("non-empty text");
		expect(agent.started).toHaveLength(0);
	});
});

describe("TaskService lifecycle", () => {
	it("cancel aborts the session and offers Resume", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });

		await call("cancelTask");

		expect(agent.aborted).toEqual(["sess-1"]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "resumable" });
	});

	it("hands Cancel to the agent even when no session id is known yet", async () => {
		const { bridge, agent, call } = setup();

		await call("cancelTask");

		// `newTask` resolves its id only when the turn ends, so a Cancel pressed early has nothing to abort.
		// The empty id is how the adapter learns to hold the intent and fire it on the first envelope; not
		// calling through at all let the run continue behind a Resume footer and overwrite that phase.
		expect(agent.aborted).toEqual([""]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "resumable" });
	});

	it("cancels the session the agent is on, not the one the previous task left cached", async () => {
		const { agent, call } = setup();
		await call("newTask", { text: "first" });
		// A second task is under way. `newTask` has not resolved — its turn is still running — so the
		// service's cache still names the conversation that finished, while the agent has already adopted
		// the new one from its first event. Aborting the cached id reaches a session the runtime has
		// retired, and `core.abort` answers an id it does not hold with a silent no-op: Cancel moved the
		// footer and left the run going, which is what a phone showed.
		agent.liveSessionId = "sess-2";

		await call("cancelTask");

		expect(agent.aborted).toEqual(["sess-2"]);
	});

	it("holds the cancel for a task that has not reported a session id yet", async () => {
		const { agent, call } = setup();
		await call("newTask", { text: "first" });
		// The second task is in its warm-up: the previous conversation has been retired, `core.start()` has
		// not resolved, and no envelope has revealed an id yet.
		agent.deferNextStart = true;
		const starting = call("newTask", { text: "second" });
		// Let `newTask` actually reach `startTask` and park on the gate before cancelling: `router.handle`
		// awaits the service, so one tick is not enough to know the warm-up window has been entered.
		for (let i = 0; i < 50 && agent.started.length < 2; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		expect(agent.started).toHaveLength(2);

		await call("cancelTask");

		// Empty is what makes the adapter remember the cancel and fire it on the first event. Handing it the
		// retired id instead made `core.abort` a silent no-op, so the new session started unopposed.
		expect(agent.aborted).toEqual([""]);

		agent.releaseStart();
		await starting;
	});

	it("settles the footer and says so when the abort itself fails", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });
		agent.failNextAbort = new Error("runtime went away");

		await call("cancelTask");

		// A rejected `cancelTask` is swallowed by the page and the phase never moved off streaming, so the
		// Cancel button stayed up over a turn nobody could stop — and every later tap hit the same
		// failure. The footer has to settle, and the transcript has to carry the reason.
		expect(bridge.store.get().turnState).toMatchObject({ phase: "resumable" });
		expect(
			(bridge.store.get().clineMessages as Array<{ text?: string }>).map((row) => row.text).join("\n"),
		).toInclude("runtime went away");
	});


	it("clears the transcript and goes idle", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });
		bridge.store.patch({ clineMessages: [{ ts: 1 }] });

		await call("clearTask");

		expect(agent.stopped).toEqual(["sess-1"]);
		expect(bridge.store.get().clineMessages).toEqual([]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "idle" });
	});

	it("routes an approval response back into the running session", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });

		await call("askResponse", { responseType: "yesButtonClicked", text: "" });

		expect(agent.sent).toEqual([["sess-1", ""]]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "streaming" });
	});

	it("rejects an ask response when there is no session", async () => {
		const { frames, call } = setup();

		await call("askResponse", { responseType: "yesButtonClicked" });

		expect(frameFor(frames, "r-askResponse")?.error).toInclude("no active session");
	});

	it("routes a follow-up into the session the agent is already on", async () => {
		const { bridge, agent, call } = setup();
		// The first turn is still in flight — `newTask` resolves only when it ends, so TaskService has not
		// stored an id yet. The agent learned one from its events, and that is what a follow-up needs.
		agent.liveSessionId = "sess-mid-turn";

		await call("askResponse", { responseType: "messageResponse", text: "and then?" });

		expect(agent.sent).toEqual([["sess-mid-turn", "and then?"]]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "streaming" });
	});

	it("hands a follow-up's attachments to the agent with the text", async () => {
		const { agent, call } = setup();
		agent.liveSessionId = "sess-mid-turn";

		await call("askResponse", {
			responseType: "messageResponse",
			text: "look at this",
			images: ["data:image/png;base64,QUJD"],
			files: [".cline/uploads/notes.txt"],
		});

		// The row the agent puts on screen for the message carries the attachments, and that row is
		// what confirms the page's optimistic copy of the submission — dropping them here leaves the
		// copy on screen as a second copy of the prompt for the rest of the conversation.
		expect(agent.sent).toEqual([["sess-mid-turn", "look at this"]]);
		expect(agent.sentAttachments).toEqual([
			{ images: ["data:image/png;base64,QUJD"], files: [".cline/uploads/notes.txt"] },
		]);
	});

	it("fails visibly when a follow-up cannot be delivered", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });
		agent.failNextSend = new Error("session not found");

		await call("askResponse", { responseType: "messageResponse", text: "again" }, "r-fail");

		expect(frameFor(frames, "r-fail")?.error).toInclude("session not found");
		// The webview swallows a rejected ask response, so the phase is the only thing the user can see.
		expect(bridge.store.get().turnState).toMatchObject({ phase: "error" });
	});

	it("keeps turn seq strictly increasing so the webview never drops a phase", async () => {
		const { bridge, call } = setup();

		await call("newTask", { text: "hi" });
		const afterStart = bridge.store.get().turnState as { seq: number };
		await call("cancelTask");
		const afterCancel = bridge.store.get().turnState as { seq: number };
		await call("clearTask");
		const afterClear = bridge.store.get().turnState as { seq: number };

		expect(afterStart.seq).toBeLessThan(afterCancel.seq);
		expect(afterCancel.seq).toBeLessThan(afterClear.seq);
	});

	it("stamps streaming before handing a follow-up over, not after its turn ends", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });
		// The reply finished while the user read it, so the footer already left streaming.
		bridge.tracker.turnCompleted();

		await call("askResponse", { responseType: "messageResponse", text: "again" });

		// `core.send` runs an interactive turn to completion before resolving (`runTurn` →
		// `completeInteractiveTurn`). Stamping the phase after that await wrote `streaming` over the
		// boundary the turn itself reported, and nothing flipped it back: Thinking… + Cancel forever.
		expect(agent.phaseAtSend).toBe("streaming");
	});

	it("leaves a pending approval's footer alone when a message is typed into it", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });
		let decision: boolean | undefined;
		void bridge.interactions
			.requestToolApproval({ toolCallId: "t1", toolName: "execute_command", input: { command: "ls" } })
			.then((result) => {
				decision = result.approved;
			});

		await call("askResponse", { responseType: "messageResponse", text: "the second file" });

		// A typed message is not an approval decision: it routes as a follow-up while the card stays open.
		expect(agent.sent).toEqual([["sess-1", "the second file"]]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "awaiting_approval" });
		expect(decision).toBeUndefined();
	});

	it("settles an unanswered question before starting the next task", async () => {
		const { bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		let rejection: string | undefined;
		void bridge.interactions.askQuestion("which one?").catch((error: Error) => {
			rejection = error.message;
		});

		await call("newTask", { text: "second" });

		// The agent loop blocks on that prompt and stopping its session waits for it, so starting a new task
		// over an unanswered ask used to wedge here: transcript cleared, no request sent, nothing shown.
		expect(rejection).toInclude("new task");
		expect(agent.started.map((input) => input.text)).toEqual(["first", "second"]);

		// The prompt's row belonged to the conversation being left behind; host-owned rows are appended
		// after the transcript, so a settled card would otherwise reappear at the end of the new one.
		const rows = bridge.store.get().clineMessages as Array<{ ask?: string }>;
		expect(rows.every((row) => row.ask === undefined)).toBe(true);
	});
});

describe("TaskService.askResponse over a conversation whose session died", () => {
	it("reopens the conversation instead of dropping the follow-up", async () => {
		// The app was backgrounded and its session went away with it (Android reclaimed the process, or
		// the runtime closed the session along with its turn). Nothing tells the page, so the transcript
		// stays on screen with a composer pointed at a dead id — and every message typed into it came
		// back as a rejection the webview swallows. Reopening under that id is what closing the chat and
		// opening it again achieved by hand, so the host does it itself.
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "hi" });
		agent.canContinue = true;
		agent.failNextSend = new Error("session not found");

		await call("askResponse", { responseType: "messageResponse", text: "and then?" }, "r-reopen");

		expect(agent.continued).toEqual([["sess-1", "and then?"]]);
		expect(frameFor(frames, "r-reopen")?.error).toBeUndefined();
		expect(bridge.store.get().turnState).toMatchObject({ phase: "streaming" });
	});

	it("reopens the conversation with its attachments, not just its text", async () => {
		const { agent, call } = setup();
		await call("newTask", { text: "hi" });
		agent.canContinue = true;
		agent.failNextSend = new Error("session not found");

		await call("askResponse", {
			responseType: "messageResponse",
			text: "and then?",
			images: ["data:image/png;base64,QUJD"],
			files: [".cline/uploads/notes.txt"],
		});

		expect(agent.continued).toEqual([["sess-1", "and then?"]]);
		expect(agent.continuedAttachments).toEqual([
			{ images: ["data:image/png;base64,QUJD"], files: [".cline/uploads/notes.txt"] },
		]);
	});

	it("does not reopen a conversation just to deliver an approval press", async () => {
		// An approval carries no message; restarting the conversation would run the agent over old ground
		// to answer a prompt that no longer exists. That one still fails visibly.
		const { frames, agent, call } = setup();
		await call("newTask", { text: "hi" });
		agent.canContinue = true;
		agent.failNextSend = new Error("session not found");

		await call("askResponse", { responseType: "yesButtonClicked" }, "r-approve");

		expect(agent.continued).toEqual([]);
		expect(frameFor(frames, "r-approve")?.error).toInclude("session not found");
	});
});

describe("TaskService.editMessageAndRegenerate", () => {
	/** A transcript shaped the way the projection emits it: a task, an answer, a follow-up, another answer. */
	const seedTranscript = (store: HostStateStore): void => {
		store.beginTranscript({
			clineMessages: [
				{ ts: 100, type: "say", say: "task", text: "first" },
				{ ts: 101, type: "say", say: "text", text: "answer one" },
				{ ts: 102, type: "say", say: "user_feedback", text: "second" },
				{ ts: 103, type: "say", say: "text", text: "answer two" },
			],
			queuedPrompts: [],
		});
	};

	it("rewinds to the edited message and regenerates from it", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);

		await call(
			"editMessageAndRegenerate",
			{ messageTs: 102, text: "second (edited)", images: ["data:image/png;base64,x"] },
			"r-edit",
		);

		expect(frameFor(frames, "r-edit")?.error).toBeUndefined();
		// The ordinal is what the webview counted over visible user rows: the task row is 1, this is 2.
		expect(agent.edits).toEqual([
			{ sessionId: "sess-1", userOrdinal: 2, text: "second (edited)", images: ["data:image/png;base64,x"] },
		]);
		// The rebuilt conversation is the live session now, and the transcript was fenced for it:
		// the fence carries the kept prefix — the rows before the edited one — rather than an empty
		// list, because an empty snapshot resets the webview to the welcome screen until the
		// rebuild's first publish lands (the redirect an edit used to flash). The dropped rows are
		// still gone rather than lingering beneath the rebuild; the fake agent publishes nothing,
		// so the prefix is what remains on screen until the rebuild catches up.
		expect(bridge.tasks.currentSessionId()).toBe("sess-edited-1");
		expect(
			(bridge.store.get().clineMessages as Array<Record<string, unknown>>).map((row) => row.text),
		).toEqual(["first", "answer one"]);
		expect(bridge.store.get().turnState).toMatchObject({ phase: "streaming" });
	});

	it("counts the task row as the first user message", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);

		await call("editMessageAndRegenerate", { messageTs: 100, text: "first (edited)" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toBeUndefined();
		expect(agent.edits[0]).toMatchObject({ sessionId: "sess-1", userOrdinal: 1, text: "first (edited)" });
	});

	it("accepts the string spelling of the int64 messageTs", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);

		// proto JSON permits int64 as a string; the generated client may round it or stringify it.
		await call("editMessageAndRegenerate", { messageTs: "102", text: "second (edited)" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toBeUndefined();
		expect(agent.edits[0]).toMatchObject({ sessionId: "sess-1", userOrdinal: 2 });
	});

	it("refuses to edit a row that is not a user message", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);

		await call("editMessageAndRegenerate", { messageTs: 101, text: "edited answer" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toInclude("Only user messages can be edited");
		expect(agent.edits).toHaveLength(0);
	});

	it("rejects a timestamp that matches no message", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);

		await call("editMessageAndRegenerate", { messageTs: 999, text: "x" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toInclude("not found");
		expect(agent.edits).toHaveLength(0);
	});

	it("rejects an empty edit without touching the agent", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);

		await call("editMessageAndRegenerate", { messageTs: 102, text: "   " }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toInclude("cannot be empty");
		expect(agent.edits).toHaveLength(0);
	});

	it("refuses a workspace restore this host has no checkpoints for", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);

		await call("editMessageAndRegenerate", { messageTs: 102, text: "x", restoreWorkspace: true }, "r-edit");

		// This host keeps no shadow-git repository, so there is no workspace state to restore — the
		// desktop's own sentence for a message without a checkpoint, and the editor's Reset Code
		// button is already disabled by `CheckpointsService/checkpointExistsForMessage` answering false.
		expect(frameFor(frames, "r-edit")?.error).toInclude("No workspace checkpoint is available");
		expect(agent.edits).toHaveLength(0);
	});

	it("fails loudly instead of pretending when no agent is attached", async () => {
		const { frames, bridge, call } = setup(false);
		seedTranscript(bridge.store);

		await call("editMessageAndRegenerate", { messageTs: 102, text: "x" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toInclude("No agent client attached");
	});

	it("an agent without edit support says so instead of doing nothing", async () => {
		const { frames, agent, call } = setup();
		await call("newTask", { text: "first" });
		// The port declares `editAndRegenerate` optional; a build whose agent lacks it must answer
		// with a sentence rather than a success that regenerated nothing.
		delete (agent as { editAndRegenerate?: unknown }).editAndRegenerate;

		await call("editMessageAndRegenerate", { messageTs: 102, text: "x" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toInclude("no edit support");
	});

	it("fails when there is no conversation to regenerate from", async () => {
		const { frames, bridge, call } = setup();
		// Rows on screen, but no session ever started and none opened from history: nothing to rebuild.
		seedTranscript(bridge.store);

		await call("editMessageAndRegenerate", { messageTs: 102, text: "x" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toInclude("no conversation to regenerate from");
	});

	it("settles an unanswered question before rebuilding the conversation", async () => {
		const { bridge, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);
		let rejection: string | undefined;
		void bridge.interactions.askQuestion("which one?").catch((error: Error) => {
			rejection = error.message;
		});

		await call("editMessageAndRegenerate", { messageTs: 102, text: "second (edited)" }, "r-edit");

		// The agent loop blocks on that prompt and stopping its session waits for it — the same rule
		// `newTask` follows — and the prompt's row belonged to the conversation being rebuilt.
		expect(rejection).toInclude("Superseded by an edited message");
		const rows = bridge.store.get().clineMessages as Array<{ ask?: string }>;
		expect(rows.every((row) => row.ask === undefined)).toBe(true);
	});

	it("marks the turn failed and says why when the rebuild cannot run", async () => {
		const { frames, bridge, agent, call } = setup();
		await call("newTask", { text: "first" });
		seedTranscript(bridge.store);
		agent.failNextEdit = new Error("provider unavailable");

		await call("editMessageAndRegenerate", { messageTs: 102, text: "second (edited)" }, "r-edit");

		expect(frameFor(frames, "r-edit")?.error).toInclude("provider unavailable");
		expect(bridge.store.get().turnState).toMatchObject({ phase: "error" });
		// The transcript was already fenced for the rebuild, so the reason has to land as a row —
		// the webview swallows the rejected RPC's error text.
		expect(
			(bridge.store.get().clineMessages as Array<{ text?: string }>).map((row) => row.text).join("\n"),
		).toInclude("could not be edited");
		expect(bridge.tasks.currentSessionId()).toBeNull();
	});
});
