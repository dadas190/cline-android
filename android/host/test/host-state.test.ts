import { describe, expect, it } from "bun:test";
import { HostStateStore } from "../src/rpc/host-state";

describe("HostStateStore", () => {
	it("seeds a complete snapshot so the webview's wholesale setState keeps every field", () => {
		const store = new HostStateStore({ platform: "android", workspaceRoot: "/sdcard/proj" });
		const state = store.get();

		expect(state.platform).toBe("android");
		expect(state.workspaceRoots).toEqual([{ path: "/sdcard/proj", id: "/sdcard/proj" }]);
		// Fields the UI reads unguarded; undefined here would blank a whole panel.
		for (const key of [
			"clineMessages",
			"taskHistory",
			"queuedPrompts",
			"autoApprovalSettings",
			"browserSettings",
			"mode",
			"mcpDisplayMode",
			"workspaceRoots",
			"multiRootSetting",
			"worktreesEnabled",
			"remoteConfigSettings",
			"favoritedModelIds",
		]) {
			expect(state[key], key).toBeDefined();
		}
	});

	it("seeds context protection on, with the agentic strategy the SDK and desktop default to", () => {
		const state = new HostStateStore().get();

		// `createContextCompactionPrepareTurn` and `readCompactionStrategyGlobally()` both default to
		// agentic; basic is the lossy deterministic fold (tool results and all but the three newest
		// assistant answers are dropped) and stays an explicit choice. A regression here ships basic as
		// the default again, and long conversations forget their own work and repeat it.
		expect(state.useAutoCondense).toBe(true);
		expect(state.compactionStrategy).toBe("agentic");
	});

	it("defaults to conservative auto-approval: reads yes, edits and commands no", () => {
		const actions = new HostStateStore().get().autoApprovalSettings.actions;

		expect(actions.readFiles).toBe(true);
		expect(actions.editFiles).toBe(false);
		expect(actions.executeSafeCommands).toBe(false);
		expect(actions.useBrowser).toBe(false);
	});

	it("bumps stateVersion on every patch and stamps the epoch once", () => {
		const store = new HostStateStore();

		expect(store.patch({ mode: "plan" })).toBe(1);
		expect(store.patch({ mode: "act" })).toBe(2);

		const state = store.get();
		expect(state.stateVersion).toBe(2);
		expect(state.epoch).toBe(1);
	});

	it("notifies subscribers with the serialized snapshot and stops after unsubscribe", () => {
		const store = new HostStateStore();
		const seen: string[] = [];
		const unsubscribe = store.subscribe((json) => seen.push(json));

		store.patch({ mode: "plan" });
		unsubscribe();
		store.patch({ mode: "act" });

		expect(seen).toHaveLength(1);
		expect(JSON.parse(seen[0] as string).mode).toBe("plan");
	});

	it("hands out copies so callers cannot mutate stored state through get()", () => {
		const store = new HostStateStore();
		const leaked = store.get();
		leaked.mode = "plan";
		(leaked.clineMessages as unknown[]).push({ ts: 1 });

		expect(store.get().mode).toBe("act");
		expect(store.get().clineMessages).toEqual([]);
	});
});

/**
 * The transcript delta contract (`SnapshotEmitter`): a subscriber is handed the whole conversation
 * once — on registration, by `subscribeToState` — and only the rows it has not seen since then on
 * every patch after. The webview's replica merges snapshots by `ts` and never truncates
 * (`messageReducer.ts`), so omitting unchanged rows changes nothing on screen; shipping all of them
 * per patch is what turned a long chat into 20-50 MB frames and an `OutOfMemoryError` in
 * `deliverFrame` on a 256 MB heap. These tests pin each of the emitter's three paths and the two
 * invariants the webview side relies on: a raised fence ships everything, and a row with no `ts`
 * has no identity to diff against, so it ships every time.
 */
describe("HostStateStore transcript deltas", () => {
	/** One snapshot as it arrived on the wire, in the fields these tests read. */
	type WireSnapshot = {
		epoch?: number;
		stateVersion?: number;
		mode?: string;
		clineMessages?: Array<{ text?: string; seq?: number; epoch?: number }>;
	};

	const row = (ts: number, text: string) => ({ ts, type: "say", say: "text", text });
	const texts = (snapshot: WireSnapshot | undefined): Array<string | undefined> =>
		(snapshot?.clineMessages ?? []).map((message) => message.text);

	const subscriber = (store: HostStateStore): WireSnapshot[] => {
		const seen: WireSnapshot[] = [];
		store.subscribe((json) => seen.push(JSON.parse(json) as WireSnapshot));
		return seen;
	};

	it("sends an empty transcript delta for a patch that does not touch the transcript", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });
		store.patch({ mode: "plan" });

		expect(seen).toHaveLength(2);
		expect(texts(seen[0])).toEqual(["a", "b"]);
		// The mode flip is the common mid-turn patch — a `turnState` change rides the same path. It
		// used to re-serialize the whole conversation; it now carries the transcript delta empty and
		// every other field still complete, because the page applies those with a wholesale setState.
		expect(texts(seen[1])).toEqual([]);
		expect(seen[1]?.mode).toBe("plan");
		expect(seen[1]?.stateVersion).toBe(2);
	});

	it("sends only the rows a transcript patch changed or added", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });
		store.patch({ clineMessages: [row(1, "a"), row(2, "b"), row(3, "c")] });

		expect(texts(seen[0])).toEqual(["a", "b"]);
		expect(texts(seen[1])).toEqual(["c"]);
	});

	it("resends a row whose content changed under the same ts, and not one that is identical", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });
		// A tool row completing, a retag: the replica keys on `ts`, so the changed copy has to go out
		// for the page to update the row in place — an unchanged row must not ride along.
		store.patch({ clineMessages: [row(1, "a — edited"), row(2, "b")] });

		expect(texts(seen[1])).toEqual(["a — edited"]);
	});

	it("ships nothing when a re-projection only re-stamped `seq` on unchanged rows", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		const projected = (seq: number) => [
			{ ...row(1, "a"), seq },
			{ ...row(2, "b"), seq: seq + 1 },
		];
		store.patch({ clineMessages: projected(1) });
		// `display-mapping` re-stamps every row's `seq` on every projection pass (the adapter's shared
		// monotonic counter), so an unchanged transcript still arrives with every row's serialization
		// different. The 12-16 device log carried 83 of these wholesale-sized ~11 MB "deltas" in seven
		// minutes on a 5,400-row conversation — one per agent event, and the lag a long chat felt.
		// `seq` is freshness, not content, so the diff must not count it.
		store.patch({ clineMessages: projected(50) });

		expect(texts(seen[1])).toEqual([]);
	});

	it("ships a changed row with its fresh seq even when untouched rows re-stamped theirs too", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		store.patch({ clineMessages: [{ ...row(1, "a"), seq: 1 }, { ...row(2, "b"), seq: 2 }] });
		store.patch({ clineMessages: [{ ...row(1, "a"), seq: 3 }, { ...row(2, "b!"), seq: 4 }] });

		// The page picks between copies of a `ts` by seq (higher wins), so the shipped copy has to
		// carry the fresh value — that is what lets it outrank any partial still on the page. The
		// `epoch` is the store's row fence, stamped because the test rows arrive unfenced.
		expect(seen[1]?.clineMessages).toEqual([{ ...row(2, "b!"), seq: 4, epoch: 1 }]);
	});

	it("sends the whole transcript when the epoch is raised, even rows the subscriber already saw", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });
		// Opening a task from history or starting a new one: `beginTranscript` raises the fence and
		// the page replaces its replica wholesale with the snapshot (`resetTo`) — a delta here would
		// reset the conversation to only the changed rows. Row 1 is content-identical to one the
		// subscriber already has and must still ride, because the replica it lands in is new.
		store.beginTranscript({ clineMessages: [row(1, "a"), row(9, "new task")] });

		const fenced = seen.at(-1);
		expect(fenced?.epoch).toBe(2);
		expect(texts(fenced)).toEqual(["a", "new task"]);
		// The baseline is rebuilt from the wholesale emission, so the next patch diffs against it.
		store.patch({ clineMessages: [row(1, "a"), row(9, "new task"), row(10, "c")] });
		expect(texts(seen.at(-1))).toEqual(["c"]);
	});

	it("keeps a baseline per subscriber, so a late joiner diffs against what its page was seeded with", () => {
		const store = new HostStateStore();
		const seenA = subscriber(store);

		store.patch({ clineMessages: [row(1, "a")] });
		// B joins with the transcript already holding row 1 — its baseline is seeded from the current
		// state at subscribe, matching the full registration emit `subscribeToState` makes.
		subscriber(store);
		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });

		expect(texts(seenA[0])).toEqual(["a"]);
		expect(texts(seenA.at(-1))).toEqual(["b"]);
	});

	it("sends a row with no ts every time, because it has no identity to diff against", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		store.patch({ clineMessages: [{ text: "unstamped" }] });
		store.patch({ clineMessages: [{ text: "unstamped" }] });

		// The reducer keys rows on `ts`; one without it can never be matched to what the page holds,
		// so dropping it from a delta risks losing it for good. Shipping it twice is the safe half.
		expect(texts(seen[1])).toEqual(["unstamped"]);
	});

	it("re-sends the whole transcript on resync, and diffs against it afterwards", () => {
		const store = new HostStateStore();
		const seen = subscriber(store);

		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });
		// The repair a resume needs when the hidden-period queue evicted frames: deltas never resend,
		// so a missed row change would stick — the resync hands over everything, baseline included,
		// and the page merges by `ts` into what it already holds.
		store.resyncFullTranscript();

		expect(texts(seen.at(-1))).toEqual(["a", "b"]);
		// The baseline was rebuilt by the resync, so the next patch is still a delta — a stale row
		// already on the page must not ride along as if unseen.
		store.patch({ clineMessages: [row(1, "a"), row(2, "b"), row(3, "c")] });
		expect(texts(seen.at(-1))).toEqual(["c"]);
	});

	it("keeps snapshotJson whole, for the registration emit and getLatestState", () => {
		const store = new HostStateStore();
		store.patch({ clineMessages: [row(1, "a"), row(2, "b")] });

		expect(JSON.parse(store.snapshotJson()).clineMessages).toHaveLength(2);
	});
});
