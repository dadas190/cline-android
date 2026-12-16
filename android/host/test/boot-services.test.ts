import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerBootServices, type HostBridge } from "../src/rpc/boot-services";
import { RpcRouter } from "../src/rpc/router";
import type { HostInbound, HostOutbound } from "../src/protocol";
import type { AgentClient, AgentEvent, StartTaskInput } from "../src/agent/agent-client";
import type { HostClineMessage } from "../src/agent/display-mapping";
import type { ClineAccountBridge, HostAuthUser } from "../src/rpc/services/account-service";

const here = dirname(fileURLToPath(import.meta.url));

interface TestBridge {
	router: RpcRouter;
	frames: HostOutbound[];
	bridge: HostBridge;
}

function setup(persistWelcomeCompleted?: (completed: boolean) => void): TestBridge {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	const bridge = registerBootServices(
		router,
		{ platform: "android", workspaceRoot: "/sdcard/p" },
		{ warn: () => {} },
		{ ...(persistWelcomeCompleted ? { persistWelcomeCompleted } : {}) },
	);
	return { router, frames, bridge };
}

/** The same host with a stored answer to "has this device been set up". */
function seeded(welcomeViewCompleted: boolean): HostBridge {
	const router = new RpcRouter(() => {});
	return registerBootServices(router, { platform: "android", welcomeViewCompleted }, { warn: () => {} });
}

/** Streams never resolve until cancelled, so they are fired and drained with a tick. */
function openStream(router: RpcRouter, service: string, method: string, requestId = "sub-1"): Promise<void> {
	const inbound: HostInbound = {
		type: "grpc_request",
		grpc_request: { service, method, message: {}, request_id: requestId, is_streaming: true },
	};
	return router.handle(inbound);
}

function call(router: RpcRouter, service: string, method: string, message: unknown = {}, requestId = "u-1"): Promise<void> {
	return router.handle({
		type: "grpc_request",
		grpc_request: { service, method, message, request_id: requestId, is_streaming: false },
	});
}

function cancel(router: RpcRouter, requestId: string): Promise<void> {
	return router.handle({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: requestId } });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Payloads of the frames sent for `requestId`, ignoring the close frame. */
function payloads(frames: HostOutbound[], requestId: string): any[] {
	return frames
		.filter((frame) => frame.grpc_response.request_id === requestId && frame.grpc_response.message !== undefined)
		.map((frame) => frame.grpc_response.message);
}

describe("boot services: StateService.subscribeToState", () => {
	it("sends the current snapshot immediately, still open", async () => {
		const { router, frames } = setup();

		const pending = openStream(router, "StateService", "subscribeToState");
		await tick();

		expect(frames).toHaveLength(1);
		expect(frames[0]?.grpc_response.is_streaming).toBe(true);
		const state = JSON.parse(payloads(frames, "sub-1")[0].stateJson);
		expect(state.platform).toBe("android");
		expect(state.workspaceRoots[0].path).toBe("/sdcard/p");

		await cancel(router, "sub-1");
		await pending;
	});

	it("pushes a new snapshot when host state changes", async () => {
		const { router, frames, bridge } = setup();

		const pending = openStream(router, "StateService", "subscribeToState");
		await tick();
		bridge.store.patch({ mode: "plan" });
		await tick();

		const snapshots = payloads(frames, "sub-1").map((message) => JSON.parse(message.stateJson));
		expect(snapshots.map((state) => state.mode)).toEqual(["act", "plan"]);
		expect(snapshots[1].stateVersion).toBe(1);

		await cancel(router, "sub-1");
		await pending;
	});

	it("stops pushing and releases the subscription after cancel", async () => {
		const { router, frames, bridge } = setup();

		const pending = openStream(router, "StateService", "subscribeToState");
		await tick();
		await cancel(router, "sub-1");
		await pending;

		bridge.store.patch({ mode: "plan" });
		await tick();

		expect(frames.filter((frame) => frame.grpc_response.request_id === "sub-1")).toHaveLength(1);
	});

	it("drops the previous page's emitter when a new page re-subscribes (renderer death never cancels)", async () => {
		// A WebView rebuild after renderer-process death leaves the dead page unable to send
		// grpc_request_cancel for its streams. Without the router's replacement, the old
		// SnapshotEmitter survives: every state patch is serialized twice and one copy is
		// delivered to a page that no longer exists — the per-patch heap cost the delta
		// snapshots exist to avoid, multiplied by every rebuild since the leak began.
		const { router, frames, bridge } = setup();

		// The old page subscribes; its renderer then dies — no cancel ever arrives.
		const pendingOld = openStream(router, "StateService", "subscribeToState", "page-old");
		await tick();
		// The rebuilt page subscribes under a new request id.
		const pendingNew = openStream(router, "StateService", "subscribeToState", "page-new");
		await tick();

		bridge.store.patch({ mode: "plan" });
		await tick();

		// Each page got exactly one registration snapshot; only the live page got the patch —
		// the dead page's emitter was released when the new registration replaced it.
		expect(payloads(frames, "page-old")).toHaveLength(1);
		expect(payloads(frames, "page-new")).toHaveLength(2);
		const latest = JSON.parse(payloads(frames, "page-new")[1].stateJson);
		expect(latest.mode).toBe("plan");

		await cancel(router, "page-new");
		await pendingNew;
		await pendingOld;
	});
});

describe("boot services: StateService unary", () => {
	it("getLatestState returns the snapshot as JSON", async () => {
		const { router, frames, bridge } = setup();
		bridge.store.patch({ mode: "plan" });

		await call(router, "StateService", "getLatestState");

		expect(frames[0]?.grpc_response.error).toBeUndefined();
		expect(JSON.parse((frames[0]?.grpc_response.message as any).stateJson).mode).toBe("plan");
	});

	it("setWelcomeViewCompleted records onboarding progress", async () => {
		const { router, bridge } = setup();

		await call(router, "StateService", "setWelcomeViewCompleted", { value: true });

		expect(bridge.store.get().welcomeViewCompleted).toBe(true);
	});

	it("setWelcomeViewCompleted writes through, so a restart keeps it", async () => {
		const written: boolean[] = [];
		const { router, bridge } = setup((completed) => written.push(completed));

		await call(router, "StateService", "setWelcomeViewCompleted", { value: true });

		// Patching only the in-memory store was the original bug: the next launch re-seeded false and opened
		// onboarding over an already configured app.
		expect(written).toEqual([true]);
		expect(bridge.store.get().welcomeViewCompleted).toBe(true);
	});

	it("a failed welcome write does not fail the RPC", async () => {
		const { router, frames, bridge } = setup(() => {
			throw new Error("no host state directory");
		});

		await call(router, "StateService", "setWelcomeViewCompleted", { value: true });

		// The page has already moved on to the chat; an error frame there would read as a crash.
		expect(frames[0]?.grpc_response.error).toBeUndefined();
		expect(bridge.store.get().welcomeViewCompleted).toBe(true);
	});

	it("seeds a device that finished onboarding as not needing it", () => {
		const state = seeded(true).store.get();

		expect(state.welcomeViewCompleted).toBe(true);
		// The webview reads both flags, so they cannot disagree about whether this device is new.
		expect(state.isNewUser).toBe(false);
	});

	it("seeds an untouched device as needing onboarding", () => {
		const state = seeded(false).store.get();

		expect(state.welcomeViewCompleted).toBe(false);
		expect(state.isNewUser).toBe(true);
	});

	it("updateAutoApprovalSettings merges only the flags the request carries", async () => {
		const { router, bridge } = setup();

		await call(router, "StateService", "updateAutoApprovalSettings", {
			version: 2,
			enableNotifications: false,
			actions: { editFiles: true },
		});

		const settings = bridge.store.get().autoApprovalSettings;
		expect(settings.version).toBe(2);
		expect(settings.enableNotifications).toBe(false);
		expect(settings.actions.editFiles).toBe(true);
		// Untouched flags keep their conservative default.
		expect(settings.actions.executeSafeCommands).toBe(false);
	});

	it("ships an auto-approval version the webview will adopt rather than ignore", () => {
		// The webview keeps its own bundled defaults and takes incoming settings only when
		// `incomingVersion > currentVersion` (ExtensionStateContext.tsx:442). At the desktop's version 1, these
		// stricter defaults lost every comparison: the AutoApproveBar rendered the desktop's permissive set —
		// "Read, Edit, Web Fetch, MCP" — while this host held `editFiles: false` and prompted for each edit.
		const bundled = readFileSync(join(here, "../../../apps/vscode/src/shared/AutoApprovalSettings.ts"), "utf8");
		const bundledVersion = Number(bundled.match(/\bversion:\s*(\d+)/)?.[1]);

		expect(Number.isFinite(bundledVersion)).toBe(true);
		const { bridge } = setup();
		expect(bridge.store.get().autoApprovalSettings.version).toBeGreaterThan(bundledVersion);
	});

	it("writes an auto-approval change through, so the next launch starts from it", async () => {
		const saved: any[] = [];
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			persistAutoApprovalSettings: (settings) => saved.push({ ...settings }),
		});

		await call(router, "StateService", "updateAutoApprovalSettings", { version: 3, actions: { editFiles: true } });

		expect(saved.length).toBe(1);
		expect(saved[0].actions.editFiles).toBe(true);
		// The version the webview sent is what gets stored — it is also what that page compares the next snapshot
		// against, so a number invented here would make future updates lose.
		expect(saved[0].version).toBe(3);
	});

	it("restores stored auto-approval settings over the shipped defaults", () => {
		const router = new RpcRouter(() => {});
		const bridge = registerBootServices(
			router,
			{ platform: "android", autoApprovalSettings: { version: 7, actions: { editFiles: true } } },
			{ warn: () => {} },
		);

		const settings = bridge.store.get().autoApprovalSettings;
		expect(settings.version).toBe(7);
		expect(settings.actions.editFiles).toBe(true);
		// A file written before a field existed must not switch the fields it never mentioned off.
		expect(settings.actions.readFiles).toBe(true);
		expect(settings.actions.executeSafeCommands).toBe(false);
	});

	it("answers the toggle even when the write-through fails", async () => {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			persistAutoApprovalSettings: () => {
				throw new Error("disk full");
			},
		});

		await call(router, "StateService", "updateAutoApprovalSettings", { version: 4, actions: { useMcp: true } });

		// The toggle is live regardless; only its survival past a restart needed the file. An error frame here
		// would tell the user their tap failed when it did not.
		expect(frames[0]?.grpc_response.error).toBeUndefined();
		expect(bridge.store.get().autoApprovalSettings.actions.useMcp).toBe(true);
	});
});

describe("boot services: UiService", () => {
	it("answers initializeWebview without an error", async () => {
		const { router, frames } = setup();

		await call(router, "UiService", "initializeWebview");

		expect(frames[0]?.grpc_response.error).toBeUndefined();
		expect(frames[0]?.grpc_response.message).toEqual({});
	});

	it("forwards a navigation event to an open subscription", async () => {
		const { router, frames, bridge } = setup();

		const pending = openStream(router, "UiService", "subscribeToHistoryButtonClicked");
		await tick();
		expect(frames).toHaveLength(0);

		bridge.events.emit("historyButtonClicked");
		await tick();

		expect(payloads(frames, "sub-1")).toEqual([{}]);
		expect(frames[0]?.grpc_response.is_streaming).toBe(true);

		await cancel(router, "sub-1");
		await pending;
	});

	it("carries text into the composer and raises the page for the app", async () => {
		const { router, frames, bridge } = setup();

		// Both streams are opened by the page on every boot. Without a handler each launch logged
		// "No streaming handler for UiService/…" and the feature silently did nothing.
		const addPending = openStream(router, "UiService", "subscribeToAddToInput", "sub-add");
		await tick();
		bridge.events.emit("addToInput", "@file:app.ts");
		await tick();
		expect(payloads(frames, "sub-add")).toEqual([{ value: "@file:app.ts" }]);
		await cancel(router, "sub-add");
		await addPending;

		const showPending = openStream(router, "UiService", "subscribeToShowWebview", "sub-show");
		await tick();
		bridge.events.emit("showWebview", true);
		await tick();
		expect(payloads(frames, "sub-show")).toEqual([{ preserveEditorFocus: true }]);
		await cancel(router, "sub-show");
		await showPending;

		// A cancelled subscription leaves nothing behind to receive the next event.
		expect(bridge.events.emit("addToInput", "ignored")).toBe(0);
	});

	it("keeps parked streams open instead of answering with an error", async () => {
		const { router, frames } = setup();

		const pending = openStream(router, "UiService", "subscribeToPartialMessage");
		await tick();

		expect(frames).toHaveLength(0);

		await cancel(router, "sub-1");
		await pending;
		expect(frames).toHaveLength(0);
	});
});

describe("boot services: ModelsService provider settings save", () => {
	function setupWithWriter(writer?: {
		save(patch: any): any;
		current?(): any;
	}, listings?: () => Promise<any[]>): TestBridge {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			...(writer ? { providerSettings: writer } : {}),
			...(listings ? { providerListings: listings } : {}),
		});
		return { router, frames, bridge };
	}

	const openAiSave = {
		apiConfiguration: {
			options: {
				actModeApiProvider: "openai-compatible",
				actModeOpenAiModelId: "qwen3-32b",
				openAiBaseUrl: "http://10.0.2.2:8000/v1",
			},
			secrets: { openAiApiKey: "sk-test" },
		},
	};

	it("maps the webview's field names onto the host selection and answers with Empty", async () => {
		const saved: any[] = [];
		const { router, frames } = setupWithWriter({
			save: (patch) => {
				saved.push(patch);
				return { providerId: "openai-compatible", configured: true, credential: "provided" };
			},
			current: () => ({
				providerId: "openai-compatible",
				modelId: "qwen3-32b",
				apiKey: "sk-test",
				baseUrl: "http://10.0.2.2:8000/v1",
			}),
		});

		await call(router, "ModelsService", "updateApiConfigurationProto", openAiSave);

		expect(saved[0]).toEqual({
			providerId: "openai-compatible",
			modelId: "qwen3-32b",
			apiKey: "sk-test",
			baseUrl: "http://10.0.2.2:8000/v1",
		});
		expect(payloads(frames, "u-1")).toEqual([{}]);
		expect(frames[0]?.grpc_response.error).toBeUndefined();
	});

	it("publishes what is stored so the settings panel shows the saved values", async () => {
		const { router, bridge } = setupWithWriter({
			save: () => ({ providerId: "openai-compatible", configured: true }),
			current: () => ({ providerId: "openai-compatible", modelId: "llama-3.3-70b", baseUrl: "http://192.168.1.9:11434/v1" }),
		});

		await call(router, "ModelsService", "updateApiConfigurationProto", openAiSave);

		const published = JSON.parse(bridge.store.snapshotJson()).apiConfiguration;
		expect(published.actModeApiModelId).toBe("llama-3.3-70b");
		expect(published.openAiBaseUrl).toBe("http://192.168.1.9:11434/v1");
	});

	it("reads plan-mode fields when the session is in plan mode", async () => {
		const saved: any[] = [];
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const bridge = registerBootServices(
			router,
			{ platform: "android", mode: "plan" },
			{ warn: () => {} },
			{
				providerSettings: {
					save: (patch) => {
						saved.push(patch);
						return { providerId: "anthropic", configured: true };
					},
				},
			},
		);
		expect(bridge.store.get().mode).toBe("plan");

		await call(router, "ModelsService", "updateApiConfigurationProto", {
			apiConfiguration: { options: { planModeApiProvider: "anthropic", planModeApiModelId: "claude-sonnet-4-5" } },
		});

		expect(saved[0]).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-4-5" });
	});

	it("accepts the `updates` envelope shape used by updateApiConfiguration", async () => {
		const saved: any[] = [];
		const { router } = setupWithWriter({
			save: (patch) => {
				saved.push(patch);
				return { providerId: "openai", configured: true };
			},
		});

		await call(router, "ModelsService", "updateApiConfiguration", { updates: openAiSave.apiConfiguration });

		expect(saved[0].providerId).toBe("openai-compatible");
		expect(saved[0].modelId).toBe("qwen3-32b");
	});

	it("fails the call rather than reporting a save when nothing can be stored", async () => {
		const { router, frames } = setupWithWriter({ save: () => undefined });

		await call(router, "ModelsService", "updateApiConfigurationProto", openAiSave);

		expect(frames[0]?.grpc_response.error).toContain("not saved");
	});

	it("fails with a clear message when the host has no settings store at all", async () => {
		const { router, frames } = setupWithWriter(undefined);

		await call(router, "ModelsService", "updateApiConfigurationProto", openAiSave);

		expect(frames[0]?.grpc_response.error).toContain("no provider settings store");
	});

	it("rejects a request that carries neither a provider nor a model", async () => {
		const saved: any[] = [];
		const { router, frames } = setupWithWriter({
			save: (patch) => {
				saved.push(patch);
				return { providerId: "x", configured: true };
			},
		});

		await call(router, "ModelsService", "updateApiConfigurationProto", { apiConfiguration: { options: {} } });

		expect(saved).toHaveLength(0);
		expect(frames[0]?.grpc_response.error).toContain("no provider or model");
	});

	it("accepts the flat config a provider tap sends, filling that provider's default model", async () => {
		// Captured off a device: choosing Google Gemini arrives as exactly this — no `options`/`secrets` wrapper, and no
		// model, because the picker has not asked for one. Refusing it left the dropdown snapping back to its default.
		const saved: any[] = [];
		const { router, frames } = setupWithWriter(
			{
				save: (patch) => {
					saved.push(patch);
					return { providerId: "gemini", modelId: "gemini-4-argon", configured: true, credential: "none" };
				},
			},
			async () => [{ id: "gemini", name: "Google Gemini", defaultModelId: "gemini-4-argon" }],
		);

		await call(router, "ModelsService", "updateApiConfigurationProto", {
			apiConfiguration: { planModeApiProvider: "gemini", actModeApiProvider: "gemini" },
		});

		expect(saved[0]).toEqual({ providerId: "gemini", modelId: "gemini-4-argon" });
		expect(frames[0]?.grpc_response.error).toBeUndefined();
	});

	it("publishes the tapped provider so the panel renders its credential field", async () => {
		const { router, bridge } = setupWithWriter(
			{ save: () => ({ providerId: "gemini", configured: true }) },
			async () => [{ id: "gemini", name: "Google Gemini", defaultModelId: "gemini-4-argon" }],
		);

		await call(router, "ModelsService", "updateApiConfigurationProto", { apiConfiguration: { actModeApiProvider: "gemini" } });

		const published = JSON.parse(bridge.store.snapshotJson()).apiConfiguration;
		expect(published.actModeApiProvider).toBe("gemini");
		expect(published.actModeApiModelId).toBe("gemini-4-argon");
	});

	it("keeps a stored model rather than overwriting it with the registry default", async () => {
		const saved: any[] = [];
		const { router } = setupWithWriter(
			{
				save: (patch) => {
					saved.push(patch);
					return { providerId: "gemini", configured: true };
				},
				current: () => ({ providerId: "openai-compatible", modelId: "qwen3-32b" }),
			},
			async () => [{ id: "gemini", name: "Google Gemini", defaultModelId: "gemini-4-argon" }],
		);

		await call(router, "ModelsService", "updateApiConfigurationProto", { apiConfiguration: { actModeApiProvider: "gemini" } });

		expect(saved[0]).toEqual({ providerId: "gemini" });
	});
});

describe("boot services: the AutoApproveBar drives approvals", () => {
	it("prompts only for tools whose toggle is off, and follows a flip made mid-conversation", async () => {
		const { router, bridge } = setup();
		const { store, interactions } = bridge;
		const rows = () => (store.get().clineMessages as unknown[]).length;
		const askEdit = () =>
			interactions.requestToolApproval({
				toolCallId: "call-1",
				toolName: "editor",
				input: { path: "app.ts", old_text: "a", new_text: "b" },
				policy: { autoApprove: false },
			});

		// Android ships with Edit off, so an edit is confirmed.
		const before = rows();
		const prompted = askEdit();
		expect(interactions.hasPending()).toBe(true);
		expect(rows()).toBe(before + 1);
		interactions.cancelPending("test teardown");
		await prompted;

		// The bar's Edit toggle, sent exactly as the webview sends it. No restart, no new session.
		await call(router, "StateService", "updateAutoApprovalSettings", { version: 2, actions: { editFiles: true } });
		const held = rows();
		await expect(askEdit()).resolves.toMatchObject({ approved: true });
		expect(interactions.hasPending()).toBe(false);
		expect(rows()).toBe(held);

		// And flipping it back off prompts again — the decision is per call, not per session.
		await call(router, "StateService", "updateAutoApprovalSettings", { version: 3, actions: { editFiles: false } });
		const reprompted = askEdit();
		expect(interactions.hasPending()).toBe(true);
		interactions.cancelPending("test teardown");
		await reprompted;
	});
});

/**
 * A sign-in that succeeds is also the end of onboarding — the desktop host treats it that way in
 * `SdkAuthService.markWelcomeViewCompleted`. Android has no other writer for that flag, so a build without this wiring
 * leaves the phone spinning on "Almost there!" over an app that is signed in and working, which is what a real device
 * did: Google approved the code, the token landed, and the screen never moved.
 */
describe("boot services: a completed sign-in ends onboarding", () => {
	const APPROVED: HostAuthUser = { uid: "user_1", email: "dev@example.com" };

	/** The WorkOS halves with approval handed back immediately — what the browser eventually does. */
	function bridgeThatApproves(): ClineAccountBridge {
		return {
			async start() {
				return {
					deviceCode: "device-secret",
					userCode: "ABCD-EFGH",
					verificationUri: "https://auth.cline.example/activate",
					expiresInSeconds: 60,
					pollIntervalSeconds: 0,
				};
			},
			complete: async () => APPROVED,
			read: () => null,
			clear: () => false,
		};
	}

	it("closes the welcome view when the browser approves, and writes it down", async () => {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const written: boolean[] = [];
		registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			clineAccount: bridgeThatApproves(),
			persistWelcomeCompleted: (completed) => written.push(completed),
		});

		const pending = openStream(router, "StateService", "subscribeToState");
		await tick();
		const welcomeFlags = () => payloads(frames, "sub-1").map((state) => JSON.parse(state.stateJson).welcomeViewCompleted);
		expect(welcomeFlags()[0]).toBe(false);

		await call(router, "AccountService", "accountLoginClicked");
		await tick();

		expect(welcomeFlags().at(-1)).toBe(true);
		// Both halves or neither: the snapshot alone means the next launch opens onboarding again.
		expect(written).toEqual([true]);
		await cancel(router, "sub-1");
		await pending;
	});

	it("still publishes the account when the welcome write fails", async () => {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			clineAccount: bridgeThatApproves(),
			persistWelcomeCompleted: () => {
				throw new Error("no host state directory");
			},
		});

		const auth = openStream(router, "AccountService", "subscribeToAuthStatusUpdate", "auth-1");
		await tick();
		await call(router, "AccountService", "accountLoginClicked");
		await tick();

		// The user is signed in whatever the flag file does, and an error frame on the tap they already
		// succeeded with would read as a failed login.
		expect(frames.some((frame) => frame.grpc_response.error)).toBe(false);
		const states = payloads(frames, "auth-1");
		expect(states[states.length - 1]).toEqual({ user: APPROVED });
		await cancel(router, "auth-1");
		await auth;
	});
});

/* ---------------------------------------------------------------------------
 * SlashService/condense — the manual compaction button
 *
 * The webview's `/compact` (alias `/smol`) and the task header's compact button send this RPC; before
 * the handler existed it answered "No handler for SlashService/condense" and the page only console-logged
 * it, so compaction read as a dead button on the phone. The adapter owns the compaction itself (and its
 * refusal rows); this seam only has to resolve the target the way `SdkCompactionCoordinator` does.
 * ------------------------------------------------------------------------- */

/** The smallest agent the condense and provider-save handlers can drive. */
class CompactionFakeAgent implements AgentClient {
	compacted: Array<string | undefined> = [];
	liveSessionId: string | null = null;
	failCompact = false;
	/** How many times a saved provider selection was pushed into the live session. */
	appliedProviderSelection = 0;
	failProviderApply = false;

	async startTask(_input: StartTaskInput): Promise<string> {
		this.liveSessionId = "sess-1";
		return this.liveSessionId;
	}
	currentSessionId(): string | null {
		return this.liveSessionId;
	}
	async sendInput(): Promise<void> {}
	async abortTask(): Promise<void> {}
	async stopTask(): Promise<void> {}
	async applyProviderSelectionToActiveSession(): Promise<boolean> {
		if (this.failProviderApply) {
			throw new Error("live session update exploded");
		}
		this.appliedProviderSelection += 1;
		return true;
	}
	subscribe(_listener: (event: AgentEvent) => void): () => void {
		return () => {};
	}
	async readSessionTranscript(): Promise<readonly HostClineMessage[]> {
		return [];
	}
	async compactConversation(targetSessionId?: string): Promise<void> {
		if (this.failCompact) {
			throw new Error("compaction exploded");
		}
		this.compacted.push(targetSessionId);
	}
}

describe("boot services: SlashService/condense", () => {
	it("compacts the live session when that is what is on screen", async () => {
		const { router, bridge } = setup();
		const agent = new CompactionFakeAgent();
		bridge.attachAgent(agent);

		await call(router, "SlashService", "condense");

		expect(agent.compacted).toEqual([undefined]);
	});

	it("prefers the stored conversation opened from history over the live session id", async () => {
		const { router, bridge } = setup();
		const agent = new CompactionFakeAgent();
		bridge.attachAgent(agent);
		// Opening a task from history records it as the conversation on screen; the adapter's live id can
		// still name the *previous* conversation, so the stored one must win — the desktop's order too.
		await call(router, "TaskService", "showTaskWithId", { value: "stored-9" });

		await call(router, "SlashService", "condense");

		expect(agent.compacted).toEqual(["stored-9"]);
	});

	it("answers an error frame when the agent cannot compact at all", async () => {
		const { router, frames } = setup();

		await call(router, "SlashService", "condense");

		// No agent attached: the page shows the error rather than a silent no-op.
		expect(frames[0]?.grpc_response.error).toContain("SlashService/condense");
	});

	it("surfaces a compaction that exploded as an error frame, not a hang", async () => {
		const { router, frames, bridge } = setup();
		const agent = new CompactionFakeAgent();
		agent.failCompact = true;
		bridge.attachAgent(agent);

		await call(router, "SlashService", "condense");

		expect(frames[0]?.grpc_response.error).toContain("compaction exploded");
	});
});

/* ---------------------------------------------------------------------------
 * Provider save -> the live session
 *
 * A session snapshots its provider config at start and `send` carries none, so saving a
 * provider/model mid-conversation has to push the selection into the live session — otherwise the
 * change only takes effect after the chat is closed and reopened. The desktop does the same
 * in-place update (`SdkController.updateActiveSessionModel`).
 * ------------------------------------------------------------------------- */

describe("boot services: provider save reaches the live session", () => {
	const setupWithAgent = (agent?: CompactionFakeAgent): TestBridge => {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			providerSettings: {
				save: () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-5", configured: true }),
				current: () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }),
			},
		});
		if (agent) {
			bridge.attachAgent(agent);
		}
		return { router, frames, bridge };
	};

	it("tells the live session to adopt the selection when a model is committed", async () => {
		const agent = new CompactionFakeAgent();
		const { router } = setupWithAgent(agent);

		await call(router, "ModelsService", "commitModelSelection", {
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
		});

		expect(agent.appliedProviderSelection).toBe(1);
	});

	it("tells the live session to adopt the selection when settings are saved", async () => {
		const agent = new CompactionFakeAgent();
		const { router } = setupWithAgent(agent);

		await call(router, "ModelsService", "updateApiConfigurationProto", {
			apiConfiguration: { actModeApiProvider: "anthropic", actModeApiModelId: "claude-sonnet-4-5" },
		});

		expect(agent.appliedProviderSelection).toBe(1);
	});

	it("still resolves the save when the live update fails", async () => {
		const agent = new CompactionFakeAgent();
		agent.failProviderApply = true;
		const { router, frames } = setupWithAgent(agent);

		await call(router, "ModelsService", "commitModelSelection", {
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
		});

		// The selection is stored by this point; a live update that fails is logged, not a failed
		// save — the next session start snapshots the stored selection anyway.
		expect(frames[0]?.grpc_response.error).toBeUndefined();
		expect(agent.appliedProviderSelection).toBe(0);
	});

	it("saves without complaint when no agent is attached", async () => {
		const { router, frames } = setupWithAgent();

		await call(router, "ModelsService", "commitModelSelection", {
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
		});

		expect(frames[0]?.grpc_response.error).toBeUndefined();
	});
});
