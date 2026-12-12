/**
 * The settings screens: what a write is allowed to change, and what survives a restart.
 *
 * `StateService/updateSettings` is the request behind nearly every toggle in the webview's settings UI, and it
 * was not registered at all — so each toggle rejected with "No handler for StateService/updateSettings" and the
 * screen was read-only. Two failure modes this pins, both of which are invisible when you only test the happy
 * path:
 *
 *  - **Blanking.** proto3 optional fields are omitted when unset. A handler that copied the request wholesale
 *    into state would clear every setting the save did not mention.
 *  - **Silent drops.** A key the host has nowhere to put must be logged, and a value it cannot parse must be
 *    refused rather than stored — otherwise the toggle moves, the RPC answers Empty, and the next snapshot puts
 *    it back, which is indistinguishable from the settings screen being ignored.
 */

import { describe, expect, it } from "bun:test";
import type { AgentClient, AgentEvent, StartTaskInput } from "../src/agent/agent-client";
import type { TurnTracker } from "../src/agent/turn-tracker";
import { registerBootServices, type BootServiceHooks } from "../src/rpc/boot-services";
import { HostStateStore, sanitizeUserSettings, type HostExtensionState } from "../src/rpc/host-state";
import { RpcRouter } from "../src/rpc/router";
import type { HostOutbound } from "../src/protocol";

class FakeAgent implements AgentClient {
	started: StartTaskInput[] = [];
	/** Every `reseedForModeSwitch` the mode switch handed the agent, oldest first. */
	reseeds: Array<{
		notice?: { from?: "plan" | "act"; to?: "plan" | "act" };
		continuation?: { text?: string; images?: string[]; files?: string[] };
	}> = [];
	/** When set, every rebuild rejects — standing in for a runtime that refused the switch. */
	reseedFails = false;

	async reseedForModeSwitch(
		notice?: { from: "plan" | "act"; to: "plan" | "act" },
		continuation?: { text?: string; images?: string[]; files?: string[] },
	): Promise<boolean> {
		this.reseeds.push({ ...(notice ? { notice } : {}), ...(continuation ? { continuation } : {}) });
		if (this.reseedFails) {
			throw new Error("the runtime refused the rebuild");
		}
		// The real agent hands the continuation to the rebuilt session and reports the hand-off.
		return continuation !== undefined;
	}
	async startTask(input: StartTaskInput): Promise<string> {
		this.started.push(input);
		return `sess-${this.started.length}`;
	}
	async sendInput(): Promise<void> {}
	async abortTask(): Promise<void> {}
	async stopTask(): Promise<void> {}
	subscribe(_listener: (event: AgentEvent) => void): () => void {
		return () => {};
	}
}

interface Harness {
	store: HostStateStore;
	/** The bridge's turn tracker — the toggle reads the resting phase off it to decide auto-continue. */
	tracker: TurnTracker;
	frames: HostOutbound[];
	/** Each `settings.json` write, oldest first. */
	persisted: Record<string, unknown>[];
	warnings: string[];
	/** The agent attached to the bridge, so a test can see what a mode switch started. */
	agent: FakeAgent;
	call(method: string, message?: unknown, service?: string): Promise<void>;
	/** The response payload of the last call to `method`, or its error text. */
	result(method: string): { payload?: any; error?: string };
}

function setup(options: { hooks?: BootServiceHooks; agent?: boolean } = {}): Harness {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	const persisted: Record<string, unknown>[] = [];
	const warnings: string[] = [];
	const bridge = registerBootServices(
		router,
		{ platform: "android", workspaceRoot: "/sdcard/p" },
		{ warn: (message) => warnings.push(message) },
		{ persistSettings: (settings) => persisted.push({ ...settings }), ...options.hooks },
	);
	const agent = new FakeAgent();
	if (options.agent !== false) {
		bridge.attachAgent(agent);
	}
	const call = (method: string, message: unknown = {}, service = "StateService") =>
		router.handle({
			type: "grpc_request",
			grpc_request: { service, method, message, request_id: `r-${method}`, is_streaming: false },
		});
	return {
		store: bridge.store,
		tracker: bridge.tracker,
		frames,
		persisted,
		warnings,
		agent,
		call,
		result: (method: string) => {
			const frame = frames.find((candidate) => candidate.grpc_response.request_id === `r-${method}`);
			const response = frame?.grpc_response as { message?: unknown; error?: string } | undefined;
			return { payload: response?.message, error: response?.error };
		},
	};
}

describe("StateService/updateSettings", () => {
	it("applies the settings a toggle actually sent", async () => {
		const { store, call } = setup();

		await call("updateSettings", { preferredLanguage: "Deutsch", terminalReuseEnabled: false });

		expect(store.get().preferredLanguage).toBe("Deutsch");
		expect(store.get().terminalReuseEnabled).toBe(false);
	});

	it("leaves every setting the request did not carry alone", async () => {
		const { store, call } = setup();
		const before = store.get();

		await call("updateSettings", { preferredLanguage: "Español" });

		const after = store.get();
		// The whole point of the per-key table: a save that names one setting must not blank the other twenty.
		for (const key of Object.keys(before) as Array<keyof HostExtensionState>) {
			if (String(key) === "preferredLanguage" || String(key) === "stateVersion") {
				continue;
			}
			expect(after[key]).toEqual(before[key]);
		}
	});

	it("reads enums in whichever spelling the frame carried", async () => {
		const { store, call } = setup();

		await call("updateSettings", { mode: 1, mcpDisplayMode: "MARKDOWN" });
		expect(store.get().mode).toBe("act");
		expect(store.get().mcpDisplayMode).toBe("markdown");

		await call("updateSettings", { mode: "PLAN", mcpDisplayMode: 1 });
		expect(store.get().mode).toBe("plan");
		expect(store.get().mcpDisplayMode).toBe("plain");
	});

	it("refuses a value it cannot parse instead of storing it", async () => {
		const { store, call, warnings } = setup();

		await call("updateSettings", { compactionStrategy: "sideways", shellIntegrationTimeout: "soon" });

		// Refused, so the shipped default stands: agentic, the SDK's and the desktop's default too.
		expect(store.get().compactionStrategy).toBe("agentic");
		expect(store.get().shellIntegrationTimeout).toBe(4000);
		expect(warnings.join("\n")).toContain("nowhere to put");
	});

	it("writes a boolean into the wrapper shape the state keeps it in", async () => {
		const { store, call } = setup();

		await call("updateSettings", { worktreesEnabled: true });

		expect(store.get().worktreesEnabled).toEqual({ user: true, featureFlag: false });
	});

	it("merges a partial browser settings update rather than replacing the object", async () => {
		const { store, call } = setup();

		await call("updateSettings", { browserSettings: { disableToolUse: false } });

		const settings = store.get().browserSettings;
		expect(settings.disableToolUse).toBe(false);
		// The page sent one field; the viewport and remote-host defaults must survive it.
		expect(settings.viewport).toEqual({ width: 900, height: 600 });
		expect(settings.remoteBrowserEnabled).toBe(false);
	});

	it("persists the preference slice so a restart keeps it", async () => {
		const { call, persisted } = setup();

		await call("updateSettings", { preferredLanguage: "Français" });

		expect(persisted).toHaveLength(1);
		expect(persisted[0]?.preferredLanguage).toBe("Français");
	});

	it("never lets a settings write carry the transcript or the host's own availability flags", async () => {
		const { call, persisted } = setup();

		await call("updateSettings", { webSearchEnabled: true });

		const written = (persisted[0] ?? {}) as Record<string, unknown>;
		expect(Object.keys(written)).toContain("webSearchEnabled");
		for (const forbidden of ["clineMessages", "turnState", "cloudSessionsAvailable", "stateVersion"]) {
			expect(written[forbidden]).toBeUndefined();
		}
	});

	it("routes provider config through the provider store, and fails loudly when there is none", async () => {
		const withoutStore = setup();
		await withoutStore.call("updateSettings", { apiConfiguration: { actModeApiProvider: "openai" } });
		expect(withoutStore.result("updateSettings").error).toContain("no provider settings store");

		const saved: unknown[] = [];
		const withStore = setup({
			hooks: {
				providerSettings: {
					save: (patch) => {
						saved.push(patch);
						return { configured: true, providerId: "openai", modelId: "gpt-5" };
					},
				},
			},
		});
		await withStore.call("updateSettings", { apiConfiguration: { actModeApiProvider: "openai" } });

		expect(saved).toHaveLength(1);
		expect(withStore.result("updateSettings").error).toBeUndefined();
	});

	it("answers Empty for a request that carried nothing, without writing", async () => {
		const { call, persisted, result } = setup();

		await call("updateSettings", {});

		expect(result("updateSettings").payload).toEqual({});
		expect(persisted).toHaveLength(0);
	});
});

describe("StateService/togglePlanActModeProto", () => {
	it("moves mode, which nothing else on this host could", async () => {
		const { store, call, persisted } = setup();
		expect(store.get().mode).toBe("act");

		await call("togglePlanActModeProto", { mode: 0 });

		expect(store.get().mode).toBe("plan");
		expect(persisted.at(-1)?.mode).toBe("plan");
	});

	it("switches into Plan from the frame the page really sends", async () => {
		// `PLAN` is the proto3 zero value, so protobufjs leaves the field out: a tap on "Plan" puts exactly this on
		// the wire. It used to come back as an error frame the composer swallows without a word, which reads on
		// screen as a button that does nothing.
		const { store, call, result, persisted } = setup();

		await call("togglePlanActModeProto", { chatContent: {} });

		expect(result("togglePlanActModeProto").error).toBeUndefined();
		expect(result("togglePlanActModeProto").payload).toEqual({ value: false });
		expect(store.get().mode).toBe("plan");
		expect(persisted.at(-1)?.mode).toBe("plan");
	});

	it("reports that it sent nothing when the composer was empty", async () => {
		const { call, result, agent } = setup();

		await call("togglePlanActModeProto", { mode: 1, chatContent: {} });

		expect(result("togglePlanActModeProto").payload).toEqual({ value: false });
		expect(agent.started).toHaveLength(0);
	});

	it("switches mode without spending a draft the tap carried", async () => {
		const harness = setup();

		await harness.call("togglePlanActModeProto", {
			mode: 0,
			chatContent: { message: "plan the fix", images: ["img.png"], files: ["a.ts"] },
		});

		// A mode switch is not a send. The desktop only starts a task with the draft when it auto-continues
		// into Act over a presented plan; every other switch leaves the composer alone, and the page is built
		// for that — ChatTextArea clears the draft only when this RPC answers `value: true` (see
		// `chat-textarea-mode-toggle.ts`). Starting the task here instead submitted the user's half-typed
		// prompt the moment they reached for the mode switch.
		expect(harness.result("togglePlanActModeProto").payload).toEqual({ value: false });
		expect(harness.store.get().mode).toBe("plan");
		expect(harness.agent.started).toHaveLength(0);
		// The dropped draft is at least named in the log, the way `updateSettings` names keys it cannot store.
		expect(harness.warnings.join("\n")).toContain("draft");
	});

	it("rebuilds the live session for the new mode, carrying the switch as a notice", async () => {
		const harness = setup();

		await harness.call("togglePlanActModeProto", { mode: 0 });

		// A session's mode is fixed at start — system prompt, tool preset and plan-mode guard all
		// come from the start config — so the switch rebuilds the live session for the new mode
		// (the desktop's `SdkModeCoordinator` does the same), and the next user message lands on a
		// session that actually runs the mode the chip shows.
		expect(harness.agent.reseeds).toEqual([{ notice: { from: "act", to: "plan" } }]);
		expect(harness.store.get().mode).toBe("plan");
	});

	it("rolls the mode back when the rebuild fails", async () => {
		const harness = setup();
		harness.agent.reseedFails = true;

		await harness.call("togglePlanActModeProto", { mode: 0 });

		// The session still has the old mode's tools; a toggle that disagrees with them is worse than
		// one that refused, so the setting goes back — and the RPC still answers, the page keeping its
		// draft either way.
		expect(harness.store.get().mode).toBe("act");
		expect(harness.result("togglePlanActModeProto").error).toBeUndefined();
		expect(harness.result("togglePlanActModeProto").payload).toEqual({ value: false });
		expect(harness.warnings.join("\n")).toContain("left the live session on act");
	});

	it("does not rebuild for a switch to the mode already showing", async () => {
		const harness = setup();

		await harness.call("togglePlanActModeProto", { mode: 1 });

		// act -> act: nothing to rebuild, and rebuilding would abort a running turn for a switch that
		// changes nothing.
		expect(harness.agent.reseeds).toEqual([]);
		expect(harness.store.get().mode).toBe("act");
	});

	it("spends the composer's draft on the switch into Act over a presented plan", async () => {
		const harness = setup();
		// A plan was presented and the turn closed on it: the transcript's latest completion-shaped row
		// is the plan-mode one, and nothing is running. The store starts on act, so put it on plan
		// first — the switch under test is the one back into act.
		harness.store.patch({ mode: "plan" });
		harness.tracker.idle();
		harness.store.patch({
			clineMessages: [{ ts: 1, type: "say", say: "plan_completion_result", text: "1. Do the thing." }],
		});

		await harness.call("togglePlanActModeProto", { mode: 1, chatContent: { message: "go ahead with it" } });

		// The switch is the approval: the rebuilt session is handed the draft as its first turn…
		expect(harness.agent.reseeds).toEqual([
			{ notice: { from: "plan", to: "act" }, continuation: { text: "go ahead with it" } },
		]);
		// …and `value: true` is the page's "consumed": ChatTextArea clears the draft it just sent.
		expect(harness.result("togglePlanActModeProto").payload).toEqual({ value: true });
	});

	it("leaves the draft alone when the switch is into Plan, plan presented or not", async () => {
		const harness = setup();
		// The desktop only auto-continues into Act — a switch into Plan rebuilds and waits, the draft
		// staying in the composer.
		harness.tracker.idle();
		harness.store.patch({
			clineMessages: [{ ts: 1, type: "say", say: "plan_completion_result", text: "1. Do the thing." }],
		});

		await harness.call("togglePlanActModeProto", { mode: 0, chatContent: { message: "half-typed" } });

		expect(harness.agent.reseeds).toEqual([{ notice: { from: "act", to: "plan" } }]);
		expect(harness.result("togglePlanActModeProto").payload).toEqual({ value: false });
		// The dropped draft is at least named in the log, the way `updateSettings` names keys it cannot store.
		expect(harness.warnings.join("\n")).toContain("draft");
	});

	it("does not auto-continue over a stale plan the conversation has moved past", async () => {
		const harness = setup();
		harness.store.patch({ mode: "plan" });
		harness.tracker.idle();
		// The latest completion-shaped row is the act one: a round trip back to act must not continue
		// work on a plan the conversation has since moved past (the desktop's guard).
		harness.store.patch({
			clineMessages: [
				{ ts: 1, type: "say", say: "plan_completion_result", text: "1. Do the thing." },
				{ ts: 2, type: "say", say: "completion_result", text: "Done." },
			],
		});

		await harness.call("togglePlanActModeProto", { mode: 1, chatContent: { message: "go" } });

		expect(harness.agent.reseeds).toEqual([{ notice: { from: "plan", to: "act" } }]);
		expect(harness.result("togglePlanActModeProto").payload).toEqual({ value: false });
	});

	it("rejects a mode it cannot use rather than guessing", async () => {
		const { store, call, result } = setup();

		await call("togglePlanActModeProto", { mode: "sideways" });

		expect(result("togglePlanActModeProto").error).toContain("cannot use");
		expect(store.get().mode).toBe("act");
	});
});

describe("dismissals and favorites", () => {
	it("remembers a dismissed banner so the next launch does not show it again", async () => {
		const { store, call, persisted } = setup();

		await call("updateInfoBannerVersion", { value: 7 });
		await call("updateModelBannerVersion", { value: 3 });
		await call("updateCliBannerVersion", { value: 2 });

		expect(store.get().lastDismissedInfoBannerVersion).toBe(7);
		expect(store.get().lastDismissedModelBannerVersion).toBe(3);
		expect(store.get().lastDismissedCliBannerVersion).toBe(2);
		expect(persisted.at(-1)?.lastDismissedInfoBannerVersion).toBe(7);
	});

	it("toggles a favorited model on and off", async () => {
		const { store, call } = setup();

		await call("toggleFavoriteModel", { value: "gpt-5" });
		expect(store.get().favoritedModelIds).toEqual(["gpt-5"]);

		await call("toggleFavoriteModel", { value: "gpt-5" });
		expect(store.get().favoritedModelIds).toEqual([]);
	});

	it("refuses to favorite nothing", async () => {
		const { call, result } = setup();

		await call("toggleFavoriteModel", {});

		expect(result("toggleFavoriteModel").error).toContain("model id");
	});
});

describe("restoring settings from disk", () => {
	it("applies what the file holds over the shipped defaults", () => {
		const router = new RpcRouter(() => {});
		const bridge = registerBootServices(
			router,
			{ platform: "android", settings: { mode: "plan", preferredLanguage: "Italian", webSearchEnabled: true } },
			{ warn: () => {} },
		);

		expect(bridge.store.get().mode).toBe("plan");
		expect(bridge.store.get().preferredLanguage).toBe("Italian");
		expect(bridge.store.get().webSearchEnabled).toBe(true);
	});

	it("drops keys a hand-edited file has no business setting", () => {
		const restored = sanitizeUserSettings({
			mode: "plan",
			clineMessages: [{ ts: 1 }],
			turnState: { phase: "streaming" },
			cloudSessionsAvailable: true,
		}) as Record<string, unknown>;

		expect(restored.mode).toBe("plan");
		// These are the ones that would do real damage if they came off a file into state.
		expect(restored.clineMessages).toBeUndefined();
		expect(restored.turnState).toBeUndefined();
		expect(restored.cloudSessionsAvailable).toBeUndefined();
	});

	it("treats a file that is not an object as absent", () => {
		expect(sanitizeUserSettings(undefined)).toEqual({});
		expect(sanitizeUserSettings("nonsense")).toEqual({});
		expect(sanitizeUserSettings([])).toEqual({});
	});
});
