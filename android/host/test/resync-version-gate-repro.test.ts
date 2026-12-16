/**
 * Reproduction of the "tool calls went missing after coming back from background" bug, end to end
 * through the real host: `HostStateStore` deltas captured off the wire, an evicted-frame resume
 * simulated the way `MainActivity.onResume` plays it (flush the surviving queued frames, then ask
 * for the resync repair), and everything replayed through the webview's real replica reducer
 * (`messageReducer.ts`) — so what ends up asserted is what the webview would show.
 *
 * The chain the bug ran through:
 *  1. While the page is hidden, frames queue in `EarlyFrameQueue`; past its bounds (300 frames /
 *     8 MB — easy on a long turn) the oldest are evicted and `droppedCount` is raised.
 *  2. On resume the app replays the survivors — the page replica advances to the version of the
 *     newest frame it received, which is the store's current version — and then asks for
 *     `resyncFullTranscript` as the repair for the evicted frames.
 *  3. The page's reducer ignores a snapshot at or below the version it has already applied
 *     (`applyStateSnapshot`'s gate). A resync emitted at the store's *current* version therefore
 *     arrived at exactly the version the flush had just put the page on — and was ignored.
 *  4. Deltas never re-send a row whose change rode an evicted frame, so every row whose last
 *     change was evicted stayed missing for good. Tool-call rows are the visible casualty: they
 *     ship once, change rarely, and a turn that ended quietly while the app was hidden leaves no
 *     newer patch to outvote the gate — precisely the "long task ran in the background, came back,
 *     the tool calls are gone" report.
 *
 * The fix: the resync frame consumes a fresh `stateVersion`, so the repair always outvotes
 * whatever the flush replayed. These tests pin both the mechanism (the gate, with the real
 * reducer) and the reported symptom (a `read_file` row surviving an eviction + quiet turn).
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
import {
	applyStateSnapshot,
	createReplicaState,
	type ReplicaState,
} from "../../../apps/vscode/webview-ui/src/components/chat/chat-view/messageReducer";

/** One snapshot as it arrived on the wire, in the fields these tests read. */
type WireSnapshot = {
	epoch?: number;
	stateVersion?: number;
	mode?: string;
	clineMessages?: HostClineMessage[];
	turnState?: unknown;
};

const row = (ts: number, text: string): HostClineMessage => ({ ts, type: "say", say: "text", text });

/** Play one captured frame through the webview's replica reducer, the way ExtensionStateContext does. */
const applyFrame = (replica: ReplicaState, frame: WireSnapshot | undefined): ReplicaState =>
	applyStateSnapshot(
		replica,
		frame?.clineMessages ?? [],
		frame?.epoch ?? 0,
		frame?.stateVersion ?? 0,
		frame?.turnState as never,
	);

const rowTexts = (replica: ReplicaState): string[] => replica.messages.map((message) => message.text ?? "");

describe("the resync repair vs. the page's version gate", () => {
	it("outvotes the gate when the flushed frames already brought the page to the store's version", () => {
		const store = new HostStateStore();
		const frames: WireSnapshot[] = [];
		store.subscribe((json) => frames.push(JSON.parse(json) as WireSnapshot));

		store.patch({ clineMessages: [row(1, "a")] });
		// v2 carries b and c as a delta — the frame a queue eviction would take.
		store.patch({ clineMessages: [row(1, "a"), row(2, "b"), row(3, "c")] });
		// v3 touches nothing in the transcript, so it re-sends no rows: the page's newest frame
		// carries no transcript at all while the store's transcript holds three rows.
		store.patch({ mode: "act" });

		// The resume flush: the page receives every frame except the evicted one, and lands on the
		// store's current version (v3) — rows b and c only ever rode v2.
		let replica = createReplicaState();
		for (const index of [0, 2]) {
			replica = applyFrame(replica, frames[index]);
		}
		expect(rowTexts(replica)).toEqual(["a"]);

		// The repair the resume asks for next.
		const pageVersionBefore = frames.at(-1)?.stateVersion ?? 0;
		store.resyncFullTranscript();
		const resync = frames.at(-1);
		// The resync must outvote whatever the flush replayed; at the store's current version it
		// would be ignored exactly when the repair is needed (the turn went quiet, no newer patch).
		expect(resync?.stateVersion ?? 0).toBeGreaterThan(pageVersionBefore);
		replica = applyFrame(replica, resync);
		expect(rowTexts(replica)).toEqual(["a", "b", "c"]);
	});

	it("keeps versions monotonic across a resync: the next patch still deltas against it", () => {
		const store = new HostStateStore();
		const frames: WireSnapshot[] = [];
		store.subscribe((json) => frames.push(JSON.parse(json) as WireSnapshot));

		store.patch({ clineMessages: [row(1, "a")] });
		store.resyncFullTranscript();
		const afterResync = frames.at(-1)?.stateVersion ?? 0;
		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });

		// The consumed number is never reissued: the delta after a resync carries a strictly newer
		// version, so the page's gate accepts it (a collision here would silently drop every patch
		// that followed a repair).
		expect(frames.at(-1)?.stateVersion ?? 0).toBeGreaterThan(afterResync);
		expect(frames.at(-1)?.clineMessages?.map((message) => message.text)).toEqual(["b"]);
	});
describe("tool-call rows across a hidden-period eviction", () => {
	class FakeCore implements ClineCoreLike {
		/** Display projection the runtime holds for the session, like its per-session message file. */
		transcript: DisplayMessageLike[] = [];
		nextSessionId = "sess-1";
		private listener: ((event: CoreSessionEventLike) => void) | null = null;

		async start(_input: ClineCoreStartInputLike): Promise<{ sessionId: string }> {
			return { sessionId: this.nextSessionId };
		}
		send(_input: { sessionId: string; prompt: string; userImages?: string[]; userFiles?: string[] }): unknown {
			return undefined;
		}
		abort(): unknown {
			return undefined;
		}
		stop(_sessionId: string): unknown {
			return undefined;
		}
		subscribe(listener: (event: CoreSessionEventLike) => void): () => void {
			this.listener = listener;
			return () => {
				this.listener = null;
			};
		}
		async readDisplayMessages(_sessionId: string): Promise<readonly DisplayMessageLike[]> {
			return this.transcript;
		}
		async readMessages(_sessionId: string): Promise<readonly unknown[]> {
			return [];
		}
		emit(event: CoreSessionEventLike): void {
			this.listener?.(event);
		}
	}

	const harness = () => {
		const core = new FakeCore();
		const store = new HostStateStore({ platform: "android" });
		const tracker = new TurnTracker(store);
		const frames: WireSnapshot[] = [];
		const agent = createClineCoreAgent({
			core,
			store,
			tracker,
			buildConfig: () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }),
			publishPartial: () => 0,
		});
		store.subscribe((json) => frames.push(JSON.parse(json) as WireSnapshot));
		return { core, store, agent, frames };
	};

	const carries = (frame: WireSnapshot | undefined, needle: string): boolean =>
		(frame?.clineMessages ?? []).some((message) => (message.text ?? "").includes(needle));

	it("a read_file row whose only delta frame was evicted comes back with the resync repair", async () => {
		const { core, store, agent, frames } = harness();
		core.transcript = [
			{
				message: {
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "read_file", input: { path: "/a.ts" } }],
				},
			},
			// The result row is deliberately not rendered (the adapter logs one warning about it),
			// so nothing after the tool row changes its content — later projections re-stamp `seq`
			// only, which the delta diff must not count as a change.
			{ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "file body" }] } },
		];

		await agent.startTask({ text: "read the file" });
		await agent.flush();

		// The frame whose only job was to carry the tool row out: the one a queue eviction takes.
		const firstCarried = frames.findIndex((frame) => carries(frame, "/a.ts"));
		expect(firstCarried).toBeGreaterThanOrEqual(0);
		// …and it really is a one-ride row: no later frame re-sends it.
		expect(frames.slice(firstCarried + 1).some((frame) => carries(frame, "/a.ts"))).toBe(false);

		// The resume flush: the page receives every frame except the evicted one, landing on the
		// store's current version — the exact state that made the old resync get ignored.
		let replica = createReplicaState();
		frames.forEach((frame, index) => {
			if (index !== firstCarried) {
				replica = applyFrame(replica, frame);
			}
		});
		const pageVersionBefore = frames.at(-1)?.stateVersion ?? 0;
		expect(rowTexts(replica)).toContain("read the file");
		// The lost row, before the repair: the reported symptom — the turn's tool call is gone
		// from the transcript while everything else is on screen.
		expect(replica.messages.some((message) => (message.text ?? "").includes("/a.ts"))).toBe(false);

		// The repair the resume asks for, and the fix's contract: the resync frame outvotes the
		// version the flush put the page on, so the reducer accepts it and the row comes back.
		store.resyncFullTranscript();
		const resync = frames.at(-1);
		expect(resync?.stateVersion ?? 0).toBeGreaterThan(pageVersionBefore);
		replica = applyFrame(replica, resync);
		expect(replica.messages.some((message) => (message.text ?? "").includes("/a.ts"))).toBe(true);
		// Everything the flush delivered is still on screen — the repair merges, it never resets.
		expect(rowTexts(replica)).toContain("read the file");
	});
});
});