/**
 * Tests for the webview RPC router, checked against what
 * `webview-ui/src/services/grpc-client-base.ts` actually expects.
 */

import { describe, expect, test } from "bun:test";
import { RpcRouter, untilAborted } from "../src/rpc/router";
import type { HostInbound, HostOutbound } from "../src/protocol";

function collect() {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	return { frames, router };
}

function request(isStreaming = false, method = "doThing"): HostInbound {
	return {
		type: "grpc_request",
		grpc_request: {
			service: "TestService",
			method,
			message: { value: 1 },
			request_id: "req-1",
			is_streaming: isStreaming,
		},
	};
}

describe("RpcRouter unary", () => {
	test("answers a unary call with one message frame", async () => {
		const { frames, router } = collect();
		router.registerUnary("TestService", "doThing", (message) => ({ echo: message.value + 1 }));

		await router.handle(request());

		expect(frames).toHaveLength(1);
		expect(frames[0]?.grpc_response).toEqual({ request_id: "req-1", message: { echo: 2 } });
	});

	test("reports an unknown method as an error that closes the listener", async () => {
		const { frames, router } = collect();

		await router.handle(request());

		expect(frames[0]?.grpc_response.error).toContain("No handler for TestService/doThing");
		expect(frames[0]?.grpc_response.is_streaming).toBe(false);
	});

	test("converts a thrown error into an error frame", async () => {
		const { frames, router } = collect();
		router.registerUnary("TestService", "doThing", () => {
			throw new Error("target exploded");
		});

		await router.handle(request());

		expect(frames[0]?.grpc_response.error).toBe("target exploded");
	});
});

describe("fully-qualified service names", () => {
	// The generated webview client sends `package.Service` (`cline.StateService`) because every proto
	// in `proto/` declares `package cline;`, while registrations are bare. The router normalizes so one
	// registration answers both — this only surfaced on a device, where every page request failed.
	const qualified = (service: string, method: string, streaming: boolean): HostInbound => ({
		type: "grpc_request",
		grpc_request: { service, method, message: {}, request_id: "req-q", is_streaming: streaming },
	});

	test("a unary call addressed as cline.X hits the bare registration", async () => {
		const { frames, router } = collect();
		router.registerUnary("StateService", "getLatestState", () => ({ stateJson: "{}" }));

		await router.handle(qualified("cline.StateService", "getLatestState", false));

		expect(frames[0]?.grpc_response.error).toBeUndefined();
		expect(frames[0]?.grpc_response.message).toEqual({ stateJson: "{}" });
	});

	test("a stream addressed as cline.X hits the bare registration", async () => {
		const { frames, router } = collect();
		router.registerStream("StateService", "subscribeToState", (_message, emit) => {
			emit({ stateJson: "{}" });
		});

		await router.handle(qualified("cline.StateService", "subscribeToState", true));

		expect(frames[0]?.grpc_response.error).toBeUndefined();
		expect(frames[0]?.grpc_response.message).toEqual({ stateJson: "{}" });
	});
});


describe("RpcRouter streams", () => {
	test("delivers each payload immediately and closes with the flag off", async () => {
		const { frames, router } = collect();
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		router.registerStream("TestService", "subscribe", async (_message, emit) => {
			emit({ n: 1 });
			emit({ n: 2 });
			await gate;
		});

		const pending = router.handle(request(true, "subscribe"));
		await Promise.resolve();

		// Live delivery: both payloads reached the webview before the handler finished.
		expect(frames.map((frame) => frame.grpc_response.message)).toEqual([{ n: 1 }, { n: 2 }]);
		expect(frames.every((frame) => frame.grpc_response.is_streaming === true)).toBe(true);

		release?.();
		await pending;

		const close = frames.at(-1)?.grpc_response;
		expect(close?.is_streaming).toBe(false);
		expect(close?.message).toEqual({});
		expect(close?.error).toBeUndefined();
	});

	test("stops emitting once the webview cancels", async () => {
		const { frames, router } = collect();
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		router.registerStream("TestService", "subscribe", async (_message, emit, context) => {
			emit({ n: 1 });
			await gate;
			if (!context.signal.aborted) {
				emit({ n: 2 });
			}
		});

		const pending = router.handle(request(true, "subscribe"));
		await Promise.resolve();
		await router.handle({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: "req-1" } });
		release?.();
		await pending;

		// No close frame either: the client already detached its listener.
		expect(frames.map((frame) => frame.grpc_response.message)).toEqual([{ n: 1 }]);
	});

	test("reports a stream failure as an error frame that detaches the listener", async () => {
		const { frames, router } = collect();
		router.registerStream("TestService", "subscribe", (_message, emit) => {
			emit({ n: 1 });
			throw new Error("stream broke");
		});

		await router.handle(request(true, "subscribe"));

		expect(frames.at(-1)?.grpc_response.error).toBe("stream broke");
		expect(frames.at(-1)?.grpc_response.is_streaming).toBe(false);
	});

	test("ignores cancellation for an unknown request id", async () => {
		const { router, frames } = collect();
		let threw = false;
		try {
			await router.handle({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: "nope" } });
		} catch {
			threw = true;
		}
		expect(threw).toBe(false);
		expect(frames).toHaveLength(0);
	});

	test("a re-registered stream aborts the previous registration of the same key", async () => {
		// One page at a time: a second registration under the same stream name is a new page
		// (the old renderer died without cancelling). The old handler must be torn down —
		// otherwise it keeps its subscription alive forever and every rebuild stacks another
		// emitter that serializes and delivers to a page that no longer exists.
		const { frames, router } = collect();
		let oldSawAbort = false;
		let oldCleanupRan = false;
		router.registerStream("TestService", "subscribe", async (_message, emit, context) => {
			emit({ who: "old" });
			try {
				await untilAborted(context.signal);
			} finally {
				oldCleanupRan = true;
				oldSawAbort = context.signal.aborted;
			}
		});

		const pendingOld = router.handle({
			type: "grpc_request",
			grpc_request: { service: "TestService", method: "subscribe", message: {}, request_id: "req-old", is_streaming: true },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		const pendingNew = router.handle({
			type: "grpc_request",
			grpc_request: { service: "TestService", method: "subscribe", message: {}, request_id: "req-new", is_streaming: true },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(oldSawAbort).toBe(true);
		expect(oldCleanupRan).toBe(true);

		// The old stream emitted only its registration payload and got no close frame
		// (aborted streams end silently); the new one is live under its own request id.
		const oldFrames = frames.filter((f) => f.grpc_response.request_id === "req-old");
		expect(oldFrames.map((f) => f.grpc_response.message)).toEqual([{ who: "old" }]);
		expect(oldFrames.every((f) => f.grpc_response.is_streaming === true)).toBe(true);

		// Clean up: cancelling the new stream ends both pending handlers.
		await router.handle({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: "req-new" } });
		await pendingNew;
		await pendingOld;
	});
});
