import { describe, expect, it } from "bun:test";
import { buildAndroidToolPolicies, buildCoreCreateOptions, createAndroidAgent, type CoreCreateOptions } from "../src/agent/core-factory";
import { AskCoordinator } from "../src/agent/approvals";
import type { ClineCoreLike, ClineCoreStartInputLike, CoreSessionEventLike } from "../src/agent/cline-core-adapter";
import type { RemoteToolExecutors } from "../src/exec/tool-executors";
import { HostStateStore } from "../src/rpc/host-state";
import { TurnTracker } from "../src/agent/turn-tracker";
import type { DisplayMessageLike } from "../src/agent/display-mapping";

class FakeCore implements ClineCoreLike {
	startInputs: ClineCoreStartInputLike[] = [];
	private listener: ((event: CoreSessionEventLike) => void) | null = null;
	unsubscribed = 0;

	async start(input: ClineCoreStartInputLike): Promise<{ sessionId: string }> {
		this.startInputs.push(input);
		return { sessionId: "sess-1" };
	}
	send(): unknown {
		return undefined;
	}
	abort(): unknown {
		return undefined;
	}
	stop(): unknown {
		return undefined;
	}
	subscribe(listener: (event: CoreSessionEventLike) => void): () => void {
		this.listener = listener;
		return () => {
			this.unsubscribed += 1;
			this.listener = null;
		};
	}
	async readDisplayMessages(): Promise<readonly DisplayMessageLike[]> {
		return [];
	}
	emit(event: CoreSessionEventLike): void {
		this.listener?.(event);
	}
}

function setup() {
	const store = new HostStateStore({ platform: "android" });
	const tracker = new TurnTracker(store);
	const interactions = new AskCoordinator({ store, tracker });
	const executors: RemoteToolExecutors = {
		readFile: async () => "contents",
		search: async () => "matches",
		bash: async () => "output",
		editor: async () => "Edited x",
	};
	return { store, tracker, interactions, executors };
}

describe("buildAndroidToolPolicies", () => {
	it("denies auto-approval by default because the SDK default is allow", () => {
		expect(buildAndroidToolPolicies()["*"]).toEqual({ autoApprove: false });
	});

	it("asks about read-only tools too, so the AutoApproveBar's Read toggle is what decides", () => {
		// Reads used to be auto-approved here by policy, which made the bar's toggles decorative: they could
		// not turn reads off, and a flip mid-conversation could not take effect either (`toolPolicies` are read
		// once, at session start). The wildcard now sends every call to `isToolAutoApproved`.
		const policies = buildAndroidToolPolicies({ webFetch: true });
		for (const tool of ["read_files", "search_codebase", "fetch_web_content", "editor", "run_commands"]) {
			expect(policies[tool]).toBeUndefined();
		}
	});

	it("disables fetch_web_content unless a bridged executor was supplied", () => {
		// The alternative is the SDK's built-in, whose global fetch never settles here: every call would cost
		// 30 seconds and then fail. An absent tool is better than a fake one.
		expect(buildAndroidToolPolicies().fetch_web_content).toEqual({ enabled: false, autoApprove: false });
		expect(buildAndroidToolPolicies({ webFetch: false }).fetch_web_content?.enabled).toBe(false);
	});

	it("disables apply_patch unless a patch engine was supplied", () => {
		// With no engine the SDK's built-in runs, and its `node:fs` writes land in the app's own private dir instead of
		// the workspace. This is not merely cosmetic either: routing turns `editor` off for GPT/Codex/OpenAI models in
		// favour of apply_patch (`model-tool-routing.ts`), so a host offering neither leaves those models with no way to
		// write a file — which is why `exec/patch-fs.ts` exists and the policy only applies when it is not wired up.
		expect(buildAndroidToolPolicies({ webFetch: true }).apply_patch).toEqual({
			enabled: false,
			autoApprove: false,
		});
		expect(buildAndroidToolPolicies({ applyPatch: true }).apply_patch).toBeUndefined();
	});
});

describe("buildCoreCreateOptions", () => {
	it("targets the local runtime and names the client", () => {
		const { interactions, executors } = setup();
		const options = buildCoreCreateOptions({ executors, interactions });
		expect(options.backendMode).toBe("local");
		expect(options.clientName).toBe("cline-android");
	});

	it("derives the web-fetch policy from whether the executors can actually fetch", () => {
		const { interactions, executors } = setup();
		expect(
			buildCoreCreateOptions({ executors, interactions }).toolPolicies.fetch_web_content?.enabled,
		).toBe(false);

		// With a bridged executor the tool exists, and no policy entry means the wildcard asks this host —
		// which then honors the Web Fetch toggle rather than a decision baked in at session start.
		const bridged: RemoteToolExecutors = { ...executors, webFetch: async () => "fetched" };
		expect(buildCoreCreateOptions({ executors: bridged, interactions }).toolPolicies.fetch_web_content).toBeUndefined();
	});

	it("derives the patch policy from whether an apply_patch executor is wired up", () => {
		const { interactions, executors } = setup();
		expect(buildCoreCreateOptions({ executors, interactions }).toolPolicies.apply_patch?.enabled).toBe(false);

		// The engine comes from the core bundle over a target-backed filesystem; once it is here, no policy entry means
		// the wildcard asks this host — so the Edit toggle decides, as it does for `editor`.
		const patched: RemoteToolExecutors = { ...executors, applyPatch: async () => "Successfully applied patch" };
		expect(buildCoreCreateOptions({ executors: patched, interactions }).toolPolicies.apply_patch).toBeUndefined();
	});


	it("hands the SDK the bridge's own approval handler, so replies settle the row", async () => {
		const { store, interactions, executors } = setup();
		const options = buildCoreCreateOptions({ executors, interactions });

		const pending = options.capabilities.requestToolApproval({
			toolCallId: "tc-1",
			toolName: "editor",
			input: { path: "a.ts" },
			policy: { autoApprove: false },
		});
		const rows = store.get().clineMessages as Array<{ type?: string; ask?: string }>;
		expect(rows.at(-1)).toMatchObject({ type: "ask", ask: "tool" });

		expect(interactions.resolvePending("yesButtonClicked")).toBe(true);
		await expect(pending).resolves.toEqual({ approved: true });
	});

	it("auto-approves a tool whose policy says so, without emitting a row", async () => {
		const { store, interactions, executors } = setup();
		const options = buildCoreCreateOptions({ executors, interactions });

		await expect(
			options.capabilities.requestToolApproval({
				toolCallId: "tc-1",
				toolName: "read_files",
				input: {},
				policy: { autoApprove: true },
			}),
		).resolves.toEqual({ approved: true });
		expect(store.get().clineMessages).toHaveLength(0);
	});

	it("auto-approves from the bridge's toggles when the policy says to ask", async () => {
		// Reads are no longer listed in `toolPolicies`, so nothing short of a settings check stops a card
		// appearing here — and a settings check is what lets the AutoApproveBar change its mind mid-task.
		const { store, tracker, executors } = setup();
		const interactions = new AskCoordinator({ store, tracker, shouldAutoApprove: (tool) => tool === "read_files" });
		const options = buildCoreCreateOptions({ executors, interactions });

		await expect(
			options.capabilities.requestToolApproval({
				toolCallId: "tc-2",
				toolName: "read_files",
				input: {},
				policy: options.toolPolicies["*"] ?? {},
			}),
		).resolves.toEqual({ approved: true });
		expect(store.get().clineMessages).toHaveLength(0);
	});

	it("registers the ask_question executor from the same coordinator", async () => {
		const { interactions, executors } = setup();
		const options = buildCoreCreateOptions({ executors, interactions });
		const askQuestion = options.capabilities.toolExecutors.askQuestion;

		const answered = askQuestion("Which one?", ["a", "b"]);
		interactions.resolvePending("messageResponse", "b");
		await expect(answered).resolves.toBe("b");
	});

	it("keeps the remote executors alongside it", () => {
		const { interactions, executors } = setup();
		const options = buildCoreCreateOptions({ executors, interactions });
		expect(options.capabilities.toolExecutors.bash).toBe(executors.bash);
		expect(options.capabilities.toolExecutors.editor).toBe(executors.editor);
	});

	it("forwards core logs to the host sink and omits a logger when there is none", () => {
		const { interactions, executors } = setup();
		const lines: string[] = [];
		const withSink = buildCoreCreateOptions({ executors, interactions, log: (message) => lines.push(message) });
		withSink.logger?.log("hello");
		withSink.logger?.debug("quiet");
		withSink.logger?.error?.("boom");
		expect(lines).toEqual(["hello", "[debug] quiet", "[error] boom"]);

		const withoutSink = buildCoreCreateOptions({ executors, interactions });
		expect("logger" in withoutSink).toBe(false);
	});

	it("carries the SDK's structured log metadata onto the sink line", () => {
		// The SDK logs its compaction diagnostics as `debug(message, metadata)`; a sink that only took the
		// message turned every one of them into a label with no numbers, which is why compaction could run
		// badly on a device and be impossible to diagnose from its logs.
		const { interactions, executors } = setup();
		const lines: string[] = [];
		const withSink = buildCoreCreateOptions({ executors, interactions, log: (message) => lines.push(message) });
		withSink.logger?.log("Context compaction completed", { strategy: "agentic", tokensSaved: 1200 });
		withSink.logger?.debug("Context compaction diagnostics", { requestInputTokens: 9000 });
		withSink.logger?.error?.("Failed to persist session compaction state", { error: new Error("disk full") });
		expect(lines[0]).toBe('Context compaction completed {"strategy":"agentic","tokensSaved":1200}');
		expect(lines[1]).toBe('[debug] Context compaction diagnostics {"requestInputTokens":9000}');
		expect(lines[2]).toContain("[error] Failed to persist session compaction state");
		expect(lines[2]).toContain("disk full");

		// A cyclic metadata object must not throw into the SDK's logging call.
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => withSink.logger?.debug("cyclic", cyclic)).not.toThrow();
	});

	it("lets a caller override a policy without dropping the wildcard", () => {
		const { interactions, executors } = setup();
		const options = buildCoreCreateOptions({
			executors,
			interactions,
			toolPolicies: { run_commands: { autoApprove: true } },
		});
		expect(options.toolPolicies["*"]).toEqual({ autoApprove: false });
		expect(options.toolPolicies.run_commands).toEqual({ autoApprove: true });
	});
});

describe("createAndroidAgent", () => {
	function bridgeOf(deps: ReturnType<typeof setup>) {
		const attached: unknown[] = [];
		return {
			attached,
			bridge: {
				store: deps.store,
				tracker: deps.tracker,
				interactions: deps.interactions,
				attachAgent: (agent: unknown) => attached.push(agent),
			},
		};
	}

	it("creates the core with the built options and attaches the resulting agent", async () => {
		const deps = setup();
		const { bridge, attached } = bridgeOf(deps);
		const core = new FakeCore();
		const seen: CoreCreateOptions[] = [];

		const created = await createAndroidAgent({
			newCore: async (options) => {
				seen.push(options);
				return core;
			},
			bridge,
			executors: deps.executors,
			buildConfig: () => ({ providerId: "anthropic" }),
		});

		expect(seen[0]?.capabilities.toolExecutors.askQuestion).toBeTypeOf("function");
		expect(attached).toHaveLength(1);
		expect(created.core).toBe(core);

		await created.agent.startTask({ text: "go" });
		expect(core.startInputs[0]).toMatchObject({ config: { providerId: "anthropic" }, prompt: "go" });
	});

	it("passes the bridge's session-adoption callback through to the adapter", async () => {
		const deps = setup();
		const { bridge } = bridgeOf(deps);
		const core = new FakeCore();
		const adopted: string[] = [];
		// The turn's first envelope reveals the session while `start` is still in flight — the moment
		// the adapter adopts the id. The boot layer's callback must reach it, or the session on screen
		// would only be published when the turn ends (the delete button grayed out for the first turn).
		const original = core.start.bind(core);
		core.start = async (input: Parameters<typeof original>[0]) => {
			const result = original(input);
			core.emit({ type: "status", payload: { sessionId: "sess-1", status: "running" } });
			return result;
		};
		const created = await createAndroidAgent({
			newCore: async () => core,
			bridge: { ...bridge, onSessionIdAdopted: (sessionId: string) => adopted.push(sessionId) },
			executors: deps.executors,
		});

		await created.agent.startTask({ text: "go" });
		expect(adopted).toEqual(["sess-1"]);

		await created.dispose();
	});

	it("re-publishes normalized host events and detaches on dispose", async () => {
		const deps = setup();
		const { bridge, attached } = bridgeOf(deps);
		const core = new FakeCore();
		const created = await createAndroidAgent({ newCore: async () => core, bridge, executors: deps.executors });

		const received: string[] = [];
		const stop = created.subscribe((event) => received.push(event.type));
		// The SDK emits `{ type, payload }` envelopes; subscribers must see host vocabulary.
		core.emit({ type: "ended", payload: { sessionId: "sess-1", reason: "completed", ts: 1 } });
		expect(received).toEqual(["ended"]);

		await created.dispose();
		stop();
		expect(core.unsubscribed).toBe(1);
		expect(attached.at(-1)).toBeNull();
	});
});
