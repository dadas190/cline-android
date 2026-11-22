/**
 * The OAuth redirect receiver: the promise side of a socket Kotlin holds.
 *
 * **What is being pinned here.** Core drives a browser sign-in and then waits for `waitForCallback()`; on a phone the only thing
 * that can answer is `McpOAuthListener.kt`, because libuv never runs in this isolate and `node:http` binds nothing. The seam
 * between them is three calls and one global, and each way to get it wrong is invisible on a laptop: bind without reporting the
 * port (core registers a redirect URI nobody is listening on), settle an id Kotlin never heard of (the user approves in Chrome
 * and the row spins until its five-minute timeout), or let Kotlin's watchdog sit *below* the JS wait (a sign-in that was about
 * to succeed loses its listener mid-flow).
 *
 * **What these tests deliberately do not cover:** the protocol. Discovery, dynamic registration, PKCE, the state check and the
 * token exchange are core's (`authorizeMcpServerOAuth`) and are covered in `sdk/packages/core`. Here there is a fake app that
 * answers with a port and delivers a payload, which is all the real app does.
 */

import { describe, expect, test } from "bun:test";
import { OAuthCallbackListeners, type OAuthListenerNative } from "../src/mcp/oauth-listener";

interface FakeApp {
	listeners: OAuthCallbackListeners;
	/** Every `open` call, in order, with the JSON Kotlin was handed. */
	opened: { id: string; request: Record<string, unknown> }[];
	/** The id Kotlin was given for flow `index`; throws when a test expected a bind that never happened. */
	id(index?: number): string;
	/** What Kotlin was asked to bind for flow `index`. */
	request(index?: number): Record<string, unknown>;
	/** Ids the JS side released. */
	closed: string[];
	/** Refuse to bind, the way a work-profile VPN that owns loopback does. */
	refuseWith?: string;
	/** Answer something unparseable, as an app build with a different bridge would. */
	garbageAnswer?: boolean;
}

function fakeApp(overrides: { refuseWith?: string; garbageAnswer?: boolean } = {}): FakeApp {
	const opened: FakeApp["opened"] = [];
	const closed: string[] = [];
	let port = 1456;
	const native: OAuthListenerNative = {
		open: (id, json) => {
			let request: Record<string, unknown> = {};
			try {
				request = JSON.parse(json) as Record<string, unknown>;
			} catch {
				// A bridge that cannot be read is what `garbageAnswer` below simulates from the other side.
			}
			opened.push({ id, request });
			if (overrides.refuseWith) {
				return JSON.stringify({ error: overrides.refuseWith });
			}
			if (overrides.garbageAnswer) {
				return "not json at all";
			}
			// Kotlin picks the first free port and reports which one it got; the caller does not choose.
			return JSON.stringify({ port: port++ });
		},
		close: (id) => {
			closed.push(id);
		},
	};
	const at = (index: number) => {
		const entry = opened[index];
		if (!entry) {
			throw new Error(`no sign-in listener was opened at index ${index}`);
		}
		return entry;
	};
	return {
		listeners: new OAuthCallbackListeners(native, () => {}),
		opened,
		closed,
		id: (index = 0) => at(index).id,
		request: (index = 0) => at(index).request,
		...overrides,
	};
}

/** Let the awaited promise's microtasks run without a real wait. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("binding the receiver", () => {
	test("reports the port Kotlin chose, because that port goes into the redirect URI", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/mcp/oauth/callback" });

		expect(receiver.callbackUrl).toBe("http://127.0.0.1:1456/mcp/oauth/callback");
		expect(app.opened).toHaveLength(1);
		expect(app.request().callbackPath).toBe("/mcp/oauth/callback");
	});

	test("passes the expected state down, so Kotlin can refuse a callback that is not this flow's", async () => {
		const app = fakeApp();
		await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x", expectedState: "abc123" });

		expect(app.request().expectedState).toBe("abc123");
	});

	test("leaves the state out when core did not supply one, rather than sending an empty match rule", async () => {
		const app = fakeApp();
		await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" });

		expect("expectedState" in app.request()).toBe(false);
	});

	test("keeps Kotlin's watchdog above the JS wait, so a flow is never left without its socket", async () => {
		const app = fakeApp();
		await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x", timeoutMs: 30_000 });

		const kotlinTimeout = app.request().timeoutMs as number;
		expect(kotlinTimeout).toBeGreaterThan(30_000);
		expect(kotlinTimeout).toBeLessThanOrEqual(15 * 60_000);
	});

	test("a refusal to bind becomes the sentence on the row, not a receiver that cannot receive", async () => {
		const app = fakeApp({ refuseWith: "Could not bind a loopback port." });

		await expect(app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" })).rejects.toThrow(
			"Could not bind a loopback port.",
		);
		// Released even though nothing bound, so Kotlin is not left holding a half-open id.
		expect(app.closed).toEqual([app.id()]);
	});

	test("an answer with no port is an error too — a redirect URI cannot be built from nothing", async () => {
		const app = fakeApp({ garbageAnswer: true });

		await expect(app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" })).rejects.toThrow();
	});
});

describe("delivering the redirect", () => {
	test("hands the waiting flow the code, state and provider as a payload core can consume", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/mcp/oauth/callback" });
		const waiting = receiver.waitForCallback();

		app.listeners.settle(app.id(), JSON.stringify({ code: "code-1", state: "st-1", provider: "p-1" }));

		const payload = await waiting;
		expect(payload?.code).toBe("code-1");
		expect(payload?.state).toBe("st-1");
		expect(payload?.provider).toBe("p-1");
		// Core reads `url` for its own state check, so the query has to be rebuilt onto the callback URL, not left empty.
		expect(payload?.url.searchParams.get("code")).toBe("code-1");
		expect(payload?.url.pathname).toBe("/mcp/oauth/callback");
	});

	test("a provider's refusal settles immediately instead of waiting out the timeout", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" });
		const waiting = receiver.waitForCallback();

		app.listeners.settle(app.id(), JSON.stringify({ error: "access_denied" }));

		expect((await waiting)?.error).toBe("access_denied");
	});

	test("an unreadable payload still settles the flow, with the reason", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" });
		const waiting = receiver.waitForCallback();

		app.listeners.settle(app.id(), "{not json");

		expect((await waiting)?.error).toContain("malformed callback");
	});

	test("a callback for a flow that was never bound is logged and dropped, not thrown into a Javet callback", async () => {
		const logs: string[] = [];
		const listeners = new OAuthCallbackListeners(
			{ open: () => JSON.stringify({ port: 1456 }), close: () => {} },
			(message) => logs.push(message),
		);

		expect(() => listeners.settle("mcp-oauth-9", JSON.stringify({ code: "late" }))).not.toThrow();
		expect(logs.some((line) => line.includes("unknown listener"))).toBe(true);
	});

	test("a wait already settled gets the same answer again rather than hanging", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" });
		app.listeners.settle(app.id(), JSON.stringify({ code: "first" }));
		await tick();

		expect((await receiver.waitForCallback())?.code).toBe("first");
	});

	test("two sign-ins in flight keep separate sockets and separate outcomes", async () => {
		const app = fakeApp();
		const first = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" });
		const second = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/y" });

		app.listeners.settle(app.id(1), JSON.stringify({ code: "b" }));

		expect((await second.waitForCallback())?.code).toBe("b");
		first.cancelWait();
		expect(await first.waitForCallback()).toBeNull();
	});
});

describe("giving up", () => {
	test("a timeout releases the port and resolves null, which core reports as a sign-in that did not finish", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x", timeoutMs: 20 });

		expect(await receiver.waitForCallback()).toBeNull();
		expect(app.closed).toEqual([app.id()]);
	});

	test("cancelWait settles a wait that is already running", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x", timeoutMs: 60_000 });
		const waiting = receiver.waitForCallback();

		receiver.cancelWait();

		expect(await waiting).toBeNull();
		expect(app.closed).toEqual([app.id()]);
	});

	test("dispose closes every outstanding flow, which is what the runtime's teardown needs", async () => {
		const app = fakeApp();
		const first = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x", timeoutMs: 60_000 });
		await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/y", timeoutMs: 60_000 });

		app.listeners.dispose();

		expect(await first.waitForCallback()).toBeNull();
		expect(app.closed).toHaveLength(2);
	});

	test("releasing a finished flow twice is harmless — Kotlin's own close is idempotent", async () => {
		const app = fakeApp();
		const receiver = await app.listeners.startCallbackServer({ ports: [1456], callbackPath: "/x" });
		app.listeners.settle(app.id(), JSON.stringify({ code: "ok" }));
		await tick();

		receiver.close();
		receiver.close();

		expect(app.closed.length).toBeGreaterThanOrEqual(1);
	});
});
