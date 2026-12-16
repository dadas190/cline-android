/**
 * End-to-end reproduction of the "Reset Chat leaves the old exchange on screen" bug: the host's
 * real `TaskService` + real adapter, captured snapshots and partials replayed through the webview's
 * real replica reducer (`messageReducer.ts`), so what ends up on screen is what the webview shows.
 *
 * Variant B adds a straggler: the session being replaced emits one late envelope (its turn boundary
 * arriving after the fence was raised) while `editAndRegenerate` is still awaiting `readMessages` —
 * before `retireActiveSession` has unsubscribed it. That read then republishes the *old* conversation
 * into the *new* epoch, and a same-epoch webview merge never truncates, so the dropped half stays.
 */

import { describe, expect, it } from "bun:test";
import {
	createClineCoreAgent,
	type ClineCoreLike,
	type ClineCoreStartInputLike,
	type CoreSessionEventLike,
} from "../src/agent/cline-core-adapter";
import type { DisplayMessageLike, HostClineMessage } from "../src/agent/display-mapping";
import { HostStateStore } from "../src/rpc/host-state";
import { TurnTracker } from "../src/agent/turn-tracker";
import { TaskService } from "../src/rpc/services/task-service";
import {
	applyMessage,
	applyStateSnapshot,
	createReplicaState,
	type ReplicaState,
} from "../../../apps/vscode/webview-ui/src/components/chat/chat-view/messageReducer";

const userRow = (id: string, content: string): DisplayMessageLike => ({ message: { role: "user", content, id } });
const assistantRow = (id: string, content: string): DisplayMessageLike => ({
	message: { role: "assistant", content, id },
});

const FIRST_USER = "Hi, how are you?";
const FIRST_ANSWER = "I'm doing well!";
const OLD_SECOND = "I want to buy an ice cream";
const OLD_ANSWER = "Ice cream reply";
const EDITED_SECOND = "I want to buy a house";
const NEW_ANSWER = "House reply";

class FakeCore implements ClineCoreLike {
	startInputs: ClineCoreStartInputLike[] = [];
	sent: Array<{ sessionId: string; prompt: string }> = [];
	stopped: string[] = [];
	/** Display projection per session, like the runtime's per-session message file. */
	displays = new Map<string, DisplayMessageLike[]>();
	/** Canonical (model-facing) history per session. */
	canonical = new Map<string, readonly unknown[]>();
	nextSessionId = "sess-1";
	private listener: ((event: CoreSessionEventLike) => void) | null = null;
	/** Fires inside `readMessages` before it resolves: a straggler envelope from the old session. */
	onReadMessages: ((sessionId: string) => void) | null = null;
	/** Fires inside `send` before it resolves: the rebuilt session's reply landing. */
	onSend: ((input: { sessionId: string; prompt: string }) => void) | null = null;

	async start(input: ClineCoreStartInputLike): Promise<{ sessionId: string }> {
		this.startInputs.push(input);
		return { sessionId: this.nextSessionId };
	}
	send(input: { sessionId: string; prompt: string; userImages?: string[]; userFiles?: string[] }): unknown {
		this.sent.push(input);
		this.onSend?.(input);
		return undefined;
	}
	abort(): unknown {
		return undefined;
	}
	stop(sessionId: string): unknown {
		this.stopped.push(sessionId);
		return undefined;
	}
	subscribe(listener: (event: CoreSessionEventLike) => void): () => void {
		this.listener = listener;
		return () => {
			this.listener = null;
		};
	}
	async readDisplayMessages(sessionId: string): Promise<readonly DisplayMessageLike[]> {
		return this.displays.get(sessionId) ?? [];
	}
	async readMessages(sessionId: string): Promise<readonly unknown[]> {
		this.onReadMessages?.(sessionId);
		return this.canonical.get(sessionId) ?? [];
	}
	emit(event: CoreSessionEventLike): void {
		this.listener?.(event);
	}
}

type WireItem = { kind: "snapshot"; json: string } | { kind: "partial"; row: HostClineMessage };

function setupHarness() {
	const core = new FakeCore();
	const store = new HostStateStore({ platform: "android" });
	const tracker = new TurnTracker(store);
	const wire: WireItem[] = [];
	const agent = createClineCoreAgent({
		core,
		store,
		tracker,
		buildConfig: () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }),
		publishPartial: (rows) => {
			for (const row of rows) {
				wire.push({ kind: "partial", row });
			}
			return rows.length;
		},
	});
	store.subscribe((json) => wire.push({ kind: "snapshot", json }));
	const task = new TaskService({
		store,
		tracker,
		getAgent: () => agent,
		openedSessionId: () => null,
		onSessionChange: () => {},
		log: () => {},
	});
	return { core, store, tracker, agent, task, wire };
}

/** The conversation the runtime holds before the edit: first exchange projected, second one about to run. */
function seedOldConversation(core: FakeCore): void {
	// Only the first exchange is on screen when the second follow-up goes out; `core.onSend` grows
	// the display the way a running turn does, and the canonical history carries both exchanges so
	// the edit's ordinal -> canonical mapping has the real shape to cut against.
	core.displays.set("sess-1", [userRow("u1", FIRST_USER), assistantRow("a1", FIRST_ANSWER)]);
	core.canonical.set("sess-1", [
		{ role: "user", content: FIRST_USER, id: "u1" },
		{ role: "assistant", content: FIRST_ANSWER, id: "a1" },
		{ role: "user", content: OLD_SECOND, id: "u2" },
		{ role: "assistant", content: OLD_ANSWER, id: "a2" },
	]);
}

/**
 * True when a snapshot at the fenced epoch still carries the half the edit dropped — the host
 * republished the replaced conversation into the new epoch, which a same-epoch webview merge
 * keeps on screen for good.
 */
function wireRepublishesDroppedHalf(wire: WireItem[]): boolean {
	return wire.some((item) => {
		if (item.kind !== "snapshot") {
			return false;
		}
		const state = JSON.parse(item.json) as { clineMessages?: HostClineMessage[]; epoch?: number };
		return (
			(state.epoch ?? 0) >= 2 && (state.clineMessages ?? []).some((row) => row.text === OLD_SECOND)
		);
	});
}

/**
 * True when the snapshot that raises the fence carries no transcript — the welcome-screen flash an
 * edit used to cause. With no rows left the chat renders the base screen (welcome + history)
 * until the rebuild's first publish lands, which reads as a redirect. The fence carries the kept
 * prefix instead, so a fenced snapshot is never empty.
 *
 * The filter is the *first* fenced snapshot, not "any snapshot at the fenced epoch": the host now
 * diffs the transcript per subscriber (see `SnapshotEmitter` in `host-state.ts`), so a later
 * same-epoch snapshot may legitimately carry an empty delta — the reducer merges that into rows the
 * page already holds and nothing flashes. The one snapshot that replaces the replica wholesale is
 * the one raising the fence, so that is the one whose emptiness is the bug.
 */
function wireFencesToEmpty(wire: WireItem[]): boolean {
	const fenced = firstFencedSnapshot(wire);
	return fenced !== undefined && (fenced.clineMessages ?? []).length === 0;
}

/** The first snapshot past the fence: what the screen holds the instant the edit lands. */
function firstFencedSnapshot(
	wire: WireItem[],
): { clineMessages?: HostClineMessage[]; epoch?: number } | undefined {
	for (const item of wire) {
		if (item.kind !== "snapshot") {
			continue;
		}
		const state = JSON.parse(item.json) as { clineMessages?: HostClineMessage[]; epoch?: number };
		if ((state.epoch ?? 0) >= 2) {
			return state;
		}
	}
	return undefined;
}

/** Play the captured wire through the webview's replica reducer, the way ExtensionStateContext does. */
function replay(wire: WireItem[]): ReplicaState {
	let replica = createReplicaState();
	for (const item of wire) {
		if (item.kind === "snapshot") {
			const state = JSON.parse(item.json) as {
				clineMessages?: HostClineMessage[];
				epoch?: number;
				stateVersion?: number;
				turnState?: unknown;
			};
			replica = applyStateSnapshot(
				replica,
				state.clineMessages ?? [],
				state.epoch ?? 0,
				state.stateVersion ?? 0,
				state.turnState as never,
			);
		} else {
			replica = applyMessage(replica, item.row);
		}
	}
	return replica;
}

/**
 * Drives a whole conversation through the real host — two exchanges, then "Reset Chat" on the
 * second user message — and replays everything the host published through the webview's reducer.
 * `straggler`, when given, fires inside `readMessages`: after TaskService raised the fence but
 * before `retireActiveSession` has unsubscribed the session being replaced.
 */
async function runConversation(
	straggler?: (core: FakeCore) => void,
): Promise<{ replica: ReplicaState; wire: WireItem[] }> {
	const { core, store, agent, task, wire } = setupHarness();
	seedOldConversation(core);

	await agent.startTask({ text: FIRST_USER });
	// The follow-up's turn lands in the display and closes on an idle boundary, the way the runtime
	// ends an interactive turn; the settle's read is what projects it.
	core.onSend = (input) => {
		core.displays.set(input.sessionId, [
			userRow("u1", FIRST_USER),
			assistantRow("a1", FIRST_ANSWER),
			userRow("u2", input.prompt),
			assistantRow("a2", OLD_ANSWER),
		]);
		core.emit({ type: "status", payload: { sessionId: input.sessionId, status: "idle" } });
	};
	await agent.sendInput("sess-1", OLD_SECOND);
	await agent.flush();

	const rows = store.get().clineMessages as HostClineMessage[];
	const edited = rows.find((row) => row.text === OLD_SECOND);
	if (!edited) {
		throw new Error("the seeded conversation never put the second message on screen");
	}

	// The rebuilt session seeds from the surviving prefix; the edited text goes in as the follow-up
	// that produces the regenerated half and closes on its own idle boundary.
	core.nextSessionId = "sess-2";
	core.onSend = (input) => {
		core.displays.set(input.sessionId, [
			userRow("u1", FIRST_USER),
			assistantRow("a1", FIRST_ANSWER),
			userRow("u2b", input.prompt),
			assistantRow("a2b", NEW_ANSWER),
		]);
		core.emit({ type: "status", payload: { sessionId: input.sessionId, status: "idle" } });
	};
	straggler?.(core);

	await task.editMessageAndRegenerate({ messageTs: edited.ts, text: EDITED_SECOND });
	await agent.flush();
	return { replica: replay(wire), wire };
}

describe("Reset Chat: what the webview ends up showing", () => {
	it("shows only the rebuilt conversation when nothing straggles", async () => {
		const { replica, wire } = await runConversation();
		const texts = replica.messages.map((row) => row.text ?? "");

		expect(texts).toContain(EDITED_SECOND);
		expect(texts).toContain(NEW_ANSWER);
		expect(texts).not.toContain(OLD_SECOND);
		expect(texts).not.toContain(OLD_ANSWER);
		expect(wireRepublishesDroppedHalf(wire)).toBe(false);
		// The fence must not empty the transcript: an empty fenced snapshot renders the welcome
		// screen (base screen + history preview) until the rebuild's first publish lands — the
		// redirect an edit used to flash. The kept prefix rides the fence instead.
		expect(wireFencesToEmpty(wire)).toBe(false);
		const fenceTexts = (firstFencedSnapshot(wire)?.clineMessages ?? []).map((row) => row.text ?? "");
		expect(fenceTexts).toContain(FIRST_USER);
		expect(fenceTexts).not.toContain(OLD_SECOND);
		// The edited row must be on screen before any of the reply: the gap an edit used to show —
		// the conversation ending at the previous answer while the rebuild warms up — is exactly the
		// window between the fence and the row, and the row is minted before the session starts.
		const serialized = (item: WireItem): string =>
			item.kind === "partial" ? (item.row.text ?? "") : item.json;
		const firstSeen = (needle: string): number =>
			wire.findIndex((item) => serialized(item).includes(needle));
		expect(firstSeen(EDITED_SECOND)).toBeGreaterThanOrEqual(0);
		expect(firstSeen(EDITED_SECOND)).toBeLessThan(firstSeen(NEW_ANSWER));
	});

	it("keeps the dropped half on screen when a notice from the old session lands mid-edit", async () => {
		const { replica, wire } = await runConversation((core) => {
			// The session being replaced emits one late envelope while `editAndRegenerate` is still
			// awaiting `readMessages` — the window where the adapter still names it and is still
			// subscribed to it. A status notice mints an info row through `publishEventRows`, which
			// republishes the whole projection with no session or epoch guard of its own.
			core.onReadMessages = (sessionId) => {
				core.emit({
					type: "agent_event",
					payload: {
						sessionId,
						ts: 1,
						event: { type: "notice", noticeType: "status", message: "some-future-status" },
					},
				});
			};
		});
		// The straggler must not survive the fence: the rebuilt conversation alone reaches the screen.
		// (Before the ordering fix this pinned the bug: the notice republished the old transcript at the
		// new epoch through `publishEventRows`, and a same-epoch webview merge never truncates, so the
		// replaced exchange stayed on screen for good.)
		const texts = replica.messages.map((row) => row.text ?? "");
		expect(texts).toContain(EDITED_SECOND);
		expect(texts).toContain(NEW_ANSWER);
		expect(texts).not.toContain(OLD_SECOND);
		expect(texts).not.toContain(OLD_ANSWER);
		expect(wireRepublishesDroppedHalf(wire)).toBe(false);
		expect(wireFencesToEmpty(wire)).toBe(false);
	});
});