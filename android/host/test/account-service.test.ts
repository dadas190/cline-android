/**
 * Cline account sign-in over the phone's RPC bridge.
 *
 * The flow is driven through `registerBootServices` rather than the class directly, because the bug this feature
 * can ship with is a wiring bug: a method nobody registered, an auth stream that never opens, or a token that
 * lands after the page stopped listening. The WorkOS halves are faked — what they really do (device-code request,
 * poll, token exchange) is the SDK's, shared with the CLI and desktop.
 */

import { describe, expect, it } from "bun:test";
import { registerBootServices } from "../src/rpc/boot-services";
import { RpcRouter } from "../src/rpc/router";
import type { HostInbound, HostOutbound } from "../src/protocol";
import {
	AccountService,
	type ClineAccountBridge,
	type HostAuthState,
	type HostAuthUser,
	type HostDeviceAuth,
} from "../src/rpc/services/account-service";

const LOGIN_URL = "https://auth.cline.example/activate?user_code=ABCD-EFGH";

const DEVICE: HostDeviceAuth = {
	deviceCode: "device-secret",
	userCode: "ABCD-EFGH",
	verificationUri: "https://auth.cline.example/activate",
	verificationUriComplete: LOGIN_URL,
	expiresInSeconds: 300,
	pollIntervalSeconds: 5,
};

const USER: HostAuthUser = { uid: "user_1", email: "dev@example.com", displayName: "Dev" };

interface FakeBridge extends ClineAccountBridge {
	startCalls: number;
	completeCalls: number;
	cleared: number;
	/** Resolve (or reject) the pending completion — what happens when the user finishes in the browser. */
	settle: (result: HostAuthUser | null | Error) => void;
	stored: HostAuthUser | null;
}

/** The shape the SDK's `ClineOAuthTokenError` crosses the bundle boundary with: a message plus the OAuth code. */
function deviceError(code: string, message: string): Error & { errorCode: string } {
	return Object.assign(new Error(message), { errorCode: code });
}

function fakeBridge(
	options: {
		stored?: HostAuthUser | null;
		startError?: string;
		/** Errors the completion poll throws, in order, before it falls back to waiting on `settle`. */
		completeFailures?: unknown[];
		/** What every call after `completeFailures` throws: a network that never comes back within the test's window. */
		alwaysFails?: unknown;
	} = {},
): FakeBridge {
	const failures = [...(options.completeFailures ?? [])];
	let settle!: (result: HostAuthUser | null | Error) => void;
	const completion = new Promise<HostAuthUser | null>((resolve, reject) => {
		settle = (result) => (result instanceof Error ? reject(result) : resolve(result));
	});
	// One object, mutated by its own methods: spreading counters in would hand back the value at construction time.
	const bridge: FakeBridge = {
		startCalls: 0,
		completeCalls: 0,
		cleared: 0,
		stored: options.stored ?? null,
		settle,
		async start() {
			bridge.startCalls++;
			if (options.startError) throw new Error(options.startError);
			return DEVICE;
		},
		complete: async () => {
			bridge.completeCalls++;
			const failure = failures.shift();
			if (failure !== undefined) throw failure;
			if (options.alwaysFails !== undefined) throw options.alwaysFails;
			return completion;
		},
		read: () => bridge.stored,
		clear: () => {
			const had = bridge.stored !== null;
			bridge.stored = null;
			bridge.cleared++;
			return had;
		},
	};
	bridge.settle = settle;
	return bridge;
}

interface TestHost {
	router: RpcRouter;
	frames: HostOutbound[];
	opened: string[];
}

function setup(bridge: ClineAccountBridge | undefined): TestHost {
	const frames: HostOutbound[] = [];
	const opened: string[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
		...(bridge ? { clineAccount: bridge } : {}),
		openExternal: (url: string) => {
			opened.push(url);
		},
	});
	return { router, frames, opened };
}

function call(router: RpcRouter, method: string, message: unknown = {}, requestId = "u-1"): Promise<void> {
	return router.handle({
		type: "grpc_request",
		grpc_request: { service: "AccountService", method, message, request_id: requestId, is_streaming: false },
	});
}

function openAuthStream(router: RpcRouter, requestId = "auth-1"): Promise<void> {
	const inbound: HostInbound = {
		type: "grpc_request",
		grpc_request: {
			service: "AccountService",
			method: "subscribeToAuthStatusUpdate",
			message: {},
			request_id: requestId,
			is_streaming: true,
		},
	};
	return router.handle(inbound);
}

function cancel(router: RpcRouter, requestId: string): Promise<void> {
	return router.handle({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: requestId } });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function payloads(frames: HostOutbound[], requestId: string): any[] {
	return frames
		.filter((frame) => frame.grpc_response.request_id === requestId && frame.grpc_response.message !== undefined)
		.map((frame) => frame.grpc_response.message);
}

/** The `value` of the `String` a unary AccountService call answered. */
async function answerOf(host: TestHost, method: string): Promise<string> {
	await call(host.router, method);
	return String(payloads(host.frames, "u-1")[0]?.value ?? "");
}

describe("AccountService.accountLoginClicked", () => {
	it("asks for a code, opens the browser at it, and answers with what to type", async () => {
		const bridge = fakeBridge();
		const host = setup(bridge);

		const answer = await answerOf(host, "accountLoginClicked");

		expect(bridge.startCalls).toBe(1);
		expect(answer).toContain("ABCD-EFGH");
		// The prefilled link is the one to open: it saves the user from typing the code on a phone keyboard.
		expect(host.opened).toEqual([LOGIN_URL]);
	});

	it("reopens the outstanding code on a second tap instead of asking WorkOS again", async () => {
		const bridge = fakeBridge();
		const host = setup(bridge);

		await answerOf(host, "accountLoginClicked");
		await answerOf(host, "accountLoginClicked");

		expect(bridge.startCalls).toBe(1);
		expect(host.opened).toEqual([LOGIN_URL, LOGIN_URL]);
	});

	it("says so when the device-code request fails, and lets the next tap retry", async () => {
		const bridge = fakeBridge({ startError: "fetch is not allowed" });
		const host = setup(bridge);

		const answer = await answerOf(host, "accountLoginClicked");

		expect(answer).toContain("Sign-in failed");
		expect(answer).toContain("fetch is not allowed");

		const retry = fakeBridge();
		const second = setup(retry);
		await answerOf(second, "accountLoginClicked");
		expect(retry.startCalls).toBe(1);
	});

	it("puts a failed sign-in on the auth stream so no view is left holding a live code", async () => {
		const bridge = fakeBridge({ startError: "no route to host" });
		const host = setup(bridge);
		const pending = openAuthStream(host.router);
		await tick();
		expect(payloads(host.frames, "auth-1")).toEqual([{}]);

		await answerOf(host, "accountLoginClicked");
		await tick();

		const streamed = payloads(host.frames, "auth-1");
		expect(String(streamed[streamed.length - 1]?.signInError ?? "")).toContain("no route to host");
		await cancel(host.router, "auth-1");
		await pending;

		// A view that opens afterwards has to start out telling the truth as well, not only the streams that happened
		// to be open when the request died.
		const late = setup(fakeBridge({ startError: "no route to host" }));
		await answerOf(late, "accountLoginClicked");
		const latePending = openAuthStream(late.router);
		await tick();
		expect(String(payloads(late.frames, "auth-1")[0]?.signInError ?? "")).toContain("no route to host");
		await cancel(late.router, "auth-1");
		await latePending;
	});

	it("starts nothing when a device is already signed in", async () => {
		const bridge = fakeBridge({ stored: USER });
		const host = setup(bridge);

		const answer = await answerOf(host, "accountLoginClicked");

		expect(bridge.startCalls).toBe(0);
		expect(host.opened).toEqual([]);
		expect(answer).toContain("dev@example.com");
	});

	it("answers a build with no account bridge instead of throwing", async () => {
		const host = setup(undefined);

		const answer = await answerOf(host, "accountLoginClicked");

		expect(answer.length).toBeGreaterThan(0);
		expect(host.frames.some((frame) => frame.grpc_response.error)).toBe(false);
	});
});

describe("AccountService.subscribeToAuthStatusUpdate", () => {
	it("publishes the signed-in user to an open stream when the browser approves", async () => {
		const bridge = fakeBridge();
		const host = setup(bridge);

		const pending = openAuthStream(host.router);
		await tick();
		expect(payloads(host.frames, "auth-1")).toEqual([{}]);

		await answerOf(host, "accountLoginClicked");
		bridge.stored = USER;
		bridge.settle(USER);
		await tick();

		const states = payloads(host.frames, "auth-1");
		expect(states[states.length - 1]).toEqual({ user: USER });
		// Still open: the page keeps this subscription for the whole session.
		expect(host.frames[host.frames.length - 1]?.grpc_response.is_streaming).toBe(true);
		await cancel(host.router, "auth-1");
		await pending;
	});

	it("sends the stored account first, so a returning user is signed in at boot", async () => {
		const host = setup(fakeBridge({ stored: USER }));

		const pending = openAuthStream(host.router);
		await tick();

		expect(payloads(host.frames, "auth-1")).toEqual([{ user: USER }]);
		await cancel(host.router, "auth-1");
		await pending;
	});

	it("stays open and silent with no bridge, so the page keeps its signed-out defaults", async () => {
		const host = setup(undefined);

		const pending = openAuthStream(host.router);
		await tick();

		expect(payloads(host.frames, "auth-1")).toEqual([{}]);
		expect(host.frames.some((frame) => frame.grpc_response.error)).toBe(false);
		await cancel(host.router, "auth-1");
		await pending;
	});

	it("drops the user from every open stream on sign-out", async () => {
		const bridge = fakeBridge({ stored: USER });
		const host = setup(bridge);

		const pending = openAuthStream(host.router);
		await tick();

		await call(host.router, "accountLogoutClicked");
		await tick();

		expect(bridge.cleared).toBe(1);
		const states = payloads(host.frames, "auth-1");
		expect(states[0]).toEqual({ user: USER });
		expect(states[states.length - 1]).toEqual({});
		await cancel(host.router, "auth-1");
		await pending;
	});

	it("keeps the code retryable when the browser never approves", async () => {
		const bridge = fakeBridge();
		const host = setup(bridge);

		await answerOf(host, "accountLoginClicked");
		// A final answer per RFC 8628: polling cannot undo it, so the flow ends at once rather than retrying.
		bridge.settle(deviceError("expired_token", "The device code is invalid, expired, or revoked"));
		await tick();

		// The failed flow released the pending code, so the next tap gets a fresh one rather than reopening a dead link.
		await answerOf(host, "accountLoginClicked");
		expect(bridge.startCalls).toBe(2);
	});
});

describe("the completion poll", () => {
	/** The service on its own: the retry timing is its own concern, and boot-services wires it with the real defaults. */
	function direct(bridge: ClineAccountBridge, logs: string[]): AccountService {
		return new AccountService({
			bridge,
			log: (_level, message) => logs.push(message),
			pollRetryDelayMs: 0,
		});
	}

	it("keeps polling after a dropped connection and still signs in", async () => {
		const logs: string[] = [];
		// Exactly what the emulator did on the first real attempt: DNS died mid-poll while the code was still live.
		const bridge = fakeBridge({
			completeFailures: [new Error("UnknownHostException: Unable to resolve host api.workos.com")],
		});
		const service = direct(bridge, logs);

		const states: HostAuthState[] = [];
		const controller = new AbortController();
		const stream = service.subscribe((state) => states.push(state), controller.signal);

		await service.loginClicked();
		bridge.stored = USER;
		bridge.settle(USER);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(bridge.completeCalls).toBe(2);
		expect(logs.some((line) => line.includes("poll attempt 1 failed"))).toBe(true);
		expect(states[states.length - 1]).toEqual({ user: USER });

		controller.abort();
		await stream;
	});

	it("gives up on the code rather than polling a refusal", async () => {
		const logs: string[] = [];
		const bridge = fakeBridge({ completeFailures: [deviceError("access_denied", "The user denied the request")] });
		const service = direct(bridge, logs);

		await service.loginClicked();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(bridge.completeCalls).toBe(1);
		expect(logs.some((line) => line.includes("sign-in did not complete"))).toBe(true);
		// The dead code was released, so the next tap asks WorkOS for a new one instead of reopening it.
		await service.loginClicked();
		expect(bridge.startCalls).toBe(2);
	});

	it("does not give up after a handful of failures, so an approval minutes later is still noticed", async () => {
		const logs: string[] = [];
		// Exactly the phone's second attempt: DNS blipped over and over while the user was still working in the browser.
		// Four tries was the whole budget, so the poll had already stopped by the time the approval landed — the code
		// stayed on screen and nothing ever asked WorkOS again.
		const dropped = () => new Error("UnknownHostException: Unable to resolve host api.workos.com");
		const bridge = fakeBridge({
			completeFailures: [dropped(), dropped(), dropped(), dropped(), dropped(), dropped()],
		});
		const service = new AccountService({ bridge, log: (_level, m) => logs.push(m), pollRetryDelayMs: 1 });

		await service.loginClicked();
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(bridge.completeCalls).toBeGreaterThanOrEqual(6);

		// Still polling, so approving now is seen — which is the entire point of bounding by window instead of tries.
		bridge.settle(USER);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(service.user?.email).toBe(USER.email);
	});

	it("gives up when the code's own window ends and releases it for a fresh tap", async () => {
		const logs: string[] = [];
		const bridge = fakeBridge({ alwaysFails: new Error("Socket closed") });
		const service = new AccountService({
			bridge,
			log: (_level, m) => logs.push(m),
			pollRetryDelayMs: 1,
			pollWindowMs: 30,
		});

		await service.loginClicked();
		await new Promise((resolve) => setTimeout(resolve, 150));

		expect(bridge.completeCalls).toBeGreaterThan(1);
		expect(logs.some((line) => line.includes("not approved within"))).toBe(true);
		// The dead code was released, so the next tap asks WorkOS for a new one instead of reopening it.
		await service.loginClicked();
		expect(bridge.startCalls).toBe(2);
	});
});

/**
 * What the page is told when a sign-in ends without an account. The phone shows the device code itself while it waits,
 * so a dead flow has to be announced: until this existed the screen kept offering a spent code and approving it in the
 * browser did something nothing on the phone would ever report — which is how a real sign-in was lost, with the user
 * staring at a code that matched the one in their browser and nothing happening.
 */
describe("telling the page a sign-in died", () => {
	function direct(bridge: ClineAccountBridge, logs: string[], options: { pollWindowMs?: number } = {}): AccountService {
		return new AccountService({ bridge, log: (_level, message) => logs.push(message), pollRetryDelayMs: 0, ...options });
	}

	it("replaces a refused code with the reason, and replays it to a page that opens later", async () => {
		const logs: string[] = [];
		const bridge = fakeBridge({ completeFailures: [deviceError("access_denied", "The user denied the request")] });
		const service = direct(bridge, logs);

		const states: HostAuthState[] = [];
		const controller = new AbortController();
		const stream = service.subscribe((state) => states.push(state), controller.signal);

		await service.loginClicked();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(states[states.length - 1]).toEqual({ signInError: expect.stringMatching(/declined/i) });

		// A page that mounts afterwards must not start out offering the dead code either.
		const later: HostAuthState[] = [];
		service.subscribe((state) => later.push(state), new AbortController().signal);
		expect(later[0]).toEqual({ signInError: expect.stringMatching(/declined/i) });

		controller.abort();
		await stream;
	});

	it("says the code expired when the approval window runs out", async () => {
		const logs: string[] = [];
		const bridge = fakeBridge({ alwaysFails: new Error("UnknownHostException: api.workos.com") });
		const service = direct(bridge, logs, { pollWindowMs: 30 });

		const states: HostAuthState[] = [];
		const controller = new AbortController();
		const stream = service.subscribe((state) => states.push(state), controller.signal);

		await service.loginClicked();
		await new Promise((resolve) => setTimeout(resolve, 150));

		expect(states[states.length - 1]).toEqual({ signInError: expect.stringMatching(/expired/i) });
		controller.abort();
		await stream;
	});

	it("clears the failure once a later attempt signs in", async () => {
		const logs: string[] = [];
		const bridge = fakeBridge({ completeFailures: [deviceError("access_denied", "The user denied the request")] });
		const service = direct(bridge, logs);

		const states: HostAuthState[] = [];
		const controller = new AbortController();
		const stream = service.subscribe((state) => states.push(state), controller.signal);

		await service.loginClicked();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(states[states.length - 1]?.signInError).toBeDefined();

		// The refusal released the code, so this tap mints a fresh one; approving it publishes the account with no
		// failure attached, rather than the stale "declined" sitting under a signed-in header.
		await service.loginClicked();
		bridge.stored = USER;
		bridge.settle(USER);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(states[states.length - 1]).toEqual({ user: USER });
		controller.abort();
		await stream;
	});
});

/**
 * What the host is told when a sign-in lands. The phone's onboarding waits on this: `boot-services.ts` uses it to
 * close the welcome view, because nothing else on Android writes that flag and the browser cannot move the screen by
 * itself. A hook that throws must not cost the user their account — they are signed in whatever the flag does.
 */
describe("reporting a finished sign-in to the host", () => {
	it("hands the account over once, before publishing it", async () => {
		const bridge = fakeBridge();
		const seen: string[] = [];
		const states: HostAuthState[] = [];
		const service = new AccountService({
			bridge,
			log: () => {},
			onSignedIn: (user) => seen.push(user.uid),
		});

		const controller = new AbortController();
		const stream = service.subscribe((state) => states.push(state), controller.signal);
		await service.loginClicked();
		bridge.settle(USER);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(seen).toEqual([USER.uid]);
		expect(states[states.length - 1]).toEqual({ user: USER });
		controller.abort();
		await stream;
	});

	it("publishes the account even when the host's hook throws", async () => {
		const bridge = fakeBridge();
		const logs: string[] = [];
		const states: HostAuthState[] = [];
		const service = new AccountService({
			bridge,
			log: (_level, message) => logs.push(message),
			onSignedIn: () => {
				throw new Error("no host state directory");
			},
		});

		const controller = new AbortController();
		const stream = service.subscribe((state) => states.push(state), controller.signal);
		await service.loginClicked();
		bridge.settle(USER);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(states[states.length - 1]).toEqual({ user: USER });
		expect(service.user?.email).toBe(USER.email);
		expect(logs.some((line) => line.includes("no host state directory"))).toBe(true);
		controller.abort();
		await stream;
	});
});

