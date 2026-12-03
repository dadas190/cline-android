import { describe, expect, it } from "bun:test";
import type { HostClineMessage } from "../src/agent/display-mapping";
import { PartialMessageBus } from "../src/agent/partial-bus";
import { registerBootServices } from "../src/rpc/boot-services";
import { RpcRouter } from "../src/rpc/router";
import type { HostInbound, HostOutbound } from "../src/protocol";

const row = (text: string, overrides: Partial<HostClineMessage> = {}): HostClineMessage => ({
	ts: 100,
	type: "say",
	say: "text",
	text,
	partial: true,
	epoch: 3,
	seq: 7,
	...overrides,
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("PartialMessageBus", () => {
	it("reports nobody listening until a subscription opens", () => {
		const bus = new PartialMessageBus();

		expect(bus.publish([row("a")])).toBe(0);
		expect(bus.subscriberCount).toBe(0);
	});

	it("fans every row out to each subscriber, oldest first", () => {
		const bus = new PartialMessageBus();
		const seen: string[] = [];
		bus.subscribe((message) => seen.push(`1:${message.text}`));
		bus.subscribe((message) => seen.push(`2:${message.text}`));

		expect(bus.publish([row("a"), row("b")])).toBe(2);
		expect(seen).toEqual(["1:a", "1:b", "2:a", "2:b"]);
	});

	it("stops delivering once a subscription closes", () => {
		const bus = new PartialMessageBus();
		const seen: string[] = [];
		const unsubscribe = bus.subscribe((message) => seen.push(String(message.text)));

		bus.publish([row("a")]);
		unsubscribe();
		bus.publish([row("b")]);

		expect(seen).toEqual(["a"]);
		expect(bus.subscriberCount).toBe(0);
	});
});

describe("UiService.subscribeToPartialMessage", () => {
	function setup() {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} });
		return { router, frames, bridge };
	}

	const openStream = (router: RpcRouter, requestId = "sub-partial") =>
		router.handle({
			type: "grpc_request",
			grpc_request: {
				service: "UiService",
				method: "subscribeToPartialMessage",
				message: {},
				request_id: requestId,
				is_streaming: true,
			},
		});

	const cancel = (router: RpcRouter, requestId = "sub-partial"): Promise<void> =>
		router.handle({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: requestId } });

	const payloads = (frames: HostOutbound[], requestId: string) =>
		frames
			.filter((frame) => frame.grpc_response.request_id === requestId && frame.grpc_response.message !== undefined)
			.map((frame) => frame.grpc_response.message);

	it("carries each published row to the webview as its own frame", async () => {
		const { router, frames, bridge } = setup();
		const pending = openStream(router);
		await tick();

		bridge.partialMessages.publish([row("Hel"), row("Hello")]);
		await tick();

		// One frame per row: the webview merges these into its replica by `ts`, so shipping the whole
		// transcript per update is what this channel exists to avoid. The frames are proto JSON rather than
		// the host's own row shape — see `agent/partial-wire.ts`.
		expect(payloads(frames, "sub-partial")).toEqual([
			{ ts: 100, type: "SAY", say: "TEXT", text: "Hel", partial: true, seq: 7, epoch: 3 },
			{ ts: 100, type: "SAY", say: "TEXT", text: "Hello", partial: true, seq: 7, epoch: 3 },
		]);

		await cancel(router);
		await pending;
	});

	it("releases the subscriber when the webview closes the stream", async () => {
		const { router, bridge } = setup();
		const pending = openStream(router);
		await tick();
		expect(bridge.partialMessages.subscriberCount).toBe(1);

		await cancel(router);
		await pending;

		// Otherwise the adapter would keep publishing into a dead page and never fall back to snapshots.
		expect(bridge.partialMessages.subscriberCount).toBe(0);
	});

	it("answers an inbound request shape the webview actually sends", async () => {
		const { router, frames, bridge } = setup();
		const inbound: HostInbound = {
			type: "grpc_request",
			grpc_request: {
				service: "cline.UiService",
				method: "subscribeToPartialMessage",
				message: {},
				request_id: "sub-qualified",
				is_streaming: true,
			},
		};

		const pending = router.handle(inbound);
		await tick();
		bridge.partialMessages.publish([row("hi")]);
		await tick();

		expect(payloads(frames, "sub-qualified")).toEqual([
			{ ts: 100, type: "SAY", say: "TEXT", text: "hi", partial: true, seq: 7, epoch: 3 },
		]);
		expect(frames.some((frame) => frame.grpc_response.error !== undefined)).toBe(false);

		await cancel(router, "sub-qualified");
		await pending;
	});

	it("keeps a reasoning row's kind across the wire", async () => {
		const { router, frames, bridge } = setup();
		const pending = openStream(router, "sub-reasoning");
		await tick();

		bridge.partialMessages.publish([row("counting to ten", { say: "reasoning" })]);
		await tick();

		// The bug this pins: the frame used to carry `say: "reasoning"`, which the page's generated decoder maps to
		// UNRECOGNIZED and its converter then drops, so ChatRow rendered thinking as ordinary reply text until the next
		// state snapshot replaced the row. A frame has to name the kind in proto JSON for the block to stream as one.
		expect(payloads(frames, "sub-reasoning")).toEqual([
			{ ts: 100, type: "SAY", say: "REASONING", text: "counting to ten", partial: true, seq: 7, epoch: 3 },
		]);

		await cancel(router, "sub-reasoning");
		await pending;
	});
});
