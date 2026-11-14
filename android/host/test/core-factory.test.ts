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

	it("auto-approves only read-only tools", () => {
		const policies = buildAndroidToolPolicies();
		expect(policies.read_files).toEqual({ enabled: true, autoApprove: true });
		expect(policies.search_codebase?.autoApprove).toBe(true);
		expect(policies.fetch_web_content?.autoApprove).toBe(true);
		// Anything that can touch the workspace or run code gets no entry, so the wildcard asks.
		for (const tool of ["editor", "apply_patch", "run_commands", "mcp__server__tool"]) {
			expect(policies[tool]).toBeUndefined();
		}
	});
});

describe("buildCoreCreateOptions", () => {
	it("targets the local runtime and names the client", () => {
		const { interactions, executors } = setup();
		const options = buildCoreCreateOptions({ executors, interactions });
		expect(options.backendMode).toBe("local");
		expect(options.clientName).toBe("cline-android");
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

	it("auto-approves a read-only tool without emitting a row", async () => {
		const { store, interactions, executors } = setup();
		const options = buildCoreCreateOptions({ executors, interactions });
		const policies = buildAndroidToolPolicies();

		await expect(
			options.capabilities.requestToolApproval({
				toolCallId: "tc-1",
				toolName: "read_files",
				input: {},
				policy: policies.read_files ?? {},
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
