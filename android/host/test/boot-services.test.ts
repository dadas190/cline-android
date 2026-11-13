import { describe, expect, it } from "bun:test";
import { registerBootServices, type HostBridge } from "../src/rpc/boot-services";
import { RpcRouter } from "../src/rpc/router";
import type { HostInbound, HostOutbound } from "../src/protocol";

interface TestBridge {
	router: RpcRouter;
	frames: HostOutbound[];
	bridge: HostBridge;
}

function setup(): TestBridge {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	const bridge = registerBootServices(router, { platform: "android", workspaceRoot: "/sdcard/p" }, { warn: () => {} });
	return { router, frames, bridge };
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
