/**
 * The OAuth redirect receiver, bound by the app because JavaScript here cannot bind one.
 *
 * **Why this exists.** An MCP server that wants a sign-in answers `401`, and core's `authorizeMcpServerOAuth` runs the
 * browser flow: discovery, dynamic client registration, PKCE, then it waits for the browser to be redirected to
 * `http://127.0.0.1:<port>/mcp/oauth/callback?code=…&state=…`. Every other host listens with `node:http`. This runtime is a
 * Javet isolate — libuv never runs, so `http.createServer().listen()` binds nothing and the flow would sit until its
 * five-minute timeout while the user stares at a browser page that cannot connect. Kotlin has real threads, so
 * `McpOAuthListener.kt` binds the socket and posts the query parameters back through `__clineSettleMcpOAuth`.
 *
 * **What stays in core:** discovery, registration, PKCE, the state value, the token exchange, and where tokens are written.
 * This file only moves bytes between a socket and a promise, and mirrors the response rules of core's own server — 404 off
 * the callback path (a favicon probe must not end a flow), 400 without settling when the code is missing or the state does
 * not match, success HTML then close once it settles — so a provider sees the same behaviour here as on a desktop.
 *
 * **No `@cline/core` import.** The shapes below are structural copies of core's `LocalOAuthServer` / `OAuthCallbackPayload`.
 * That keeps this file in the default project — unit-testable with plain bun, no SDK dist and no device — while
 * `core-runtime.ts` (the one file allowed to name the SDK) hands the result to core, where TypeScript checks that the two
 * shapes still agree.
 */

/** The query parameters a browser was redirected back with. Mirrors core's `OAuthCallbackPayload`. */
export interface OAuthCallbackPayload {
	url: URL;
	code?: string;
	state?: string;
	provider?: string;
	error?: string;
}

/** What core asks a host to listen for. Mirrors the subset of core's `LocalOAuthServerOptions` this side honors. */
export interface OAuthReceiverOptions {
	/** Ports to try in order; the app binds the first one free and reports which it got. */
	ports: readonly number[];
	/** The path the provider will redirect to; anything else gets a 404 and the flow keeps waiting. */
	callbackPath: string;
	/** How long the wait may run before it is given up on. Core's own default is five minutes. */
	timeoutMs?: number;
	/** When set, a callback carrying a different `state` is not this flow and is refused. */
	expectedState?: string;
}

/** The receiver core drives. Structurally identical to core's `LocalOAuthServer`. */
export interface OAuthRedirectReceiver {
	callbackUrl: string;
	waitForCallback(): Promise<OAuthCallbackPayload | null>;
	cancelWait(): void;
	close(): void;
}

/** The app's side of the bridge (`McpOAuthListener.kt`, through boot.js). */
export interface OAuthListenerNative {
	/**
	 * Bind a loopback listener for `id` and answer `{port}` synchronously, or `{error}` when loopback cannot be bound (a
	 * work-profile VPN or firewall app that owns it). Synchronous because binding is instant and core needs the port to
	 * build the redirect URI before it opens the browser.
	 */
	open(id: string, json: string): string | undefined;
	/** Release the listener. Idempotent, and safe to call for an id that already finished. */
	close(id: string): void;
}

/** Core's defaults, repeated so a caller that omits them cannot ask for something else by accident. */
const DEFAULT_PORTS = [1456, 1457, 1458];
const DEFAULT_CALLBACK_PATH = "/mcp/oauth/callback";
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * How long the app may hold the socket after the JS wait gave up. Kotlin needs a ceiling of its own — a flow whose isolate
 * died would otherwise leave a port bound for the life of the process — but it must sit above the JS timeout, or the
 * listener disappears while core is still willing to take a callback.
 */
const KOTLIN_GRACE_MS = 60_000;
const KOTLIN_CAP_MS = 15 * 60_000;

/**
 * One bound listener, from the moment it is bound until it is settled or released.
 *
 * The flow is created at *bind* time rather than when someone starts awaiting, because a redirect can arrive first: Kotlin
 * answers the browser's request and calls back on the host thread while core is still between `openUrl` and its `await`. A
 * payload received with nobody listening used to be logged and dropped — which on device read as "I approved it in Chrome and
 * Cline never noticed", with the row spinning until its five-minute timeout.
 */
interface Flow {
	/** The URL the provider was told to redirect to, so a delivered query can be rebuilt as a `URL`. */
	callbackUrl: string;
	timer?: ReturnType<typeof setTimeout>;
	/** Set once the flow has an outcome: a payload, or `null` for cancelled/timed out. `undefined` means still open. */
	outcome?: OAuthCallbackPayload | null;
	waiters: Array<(payload: OAuthCallbackPayload | null) => void>;
}

export class OAuthCallbackListeners {
	private seq = 0;
	private readonly flows = new Map<string, Flow>();

	constructor(
		private readonly native: OAuthListenerNative,
		private readonly log: (message: string) => void = () => {},
	) {}

	/**
	 * Bind a listener for one flow. This is what core calls `startCallbackServer`.
	 *
	 * Throws rather than returning a half-working receiver: with no port there is no redirect URI to register, and failing
	 * here becomes a sentence on the server's row instead of a browser tab that cannot connect.
	 */
	startCallbackServer = async (options: OAuthReceiverOptions): Promise<OAuthRedirectReceiver> => {
		const ports = options.ports?.length ? options.ports : DEFAULT_PORTS;
		const callbackPath = options.callbackPath || DEFAULT_CALLBACK_PATH;
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.seq += 1;
		const id = `mcp-oauth-${this.seq}`;

		let bound: { port?: number; error?: string };
		try {
			bound = JSON.parse(
				this.native.open(
					id,
					JSON.stringify({
						ports,
						callbackPath,
						...(options.expectedState ? { expectedState: options.expectedState } : {}),
						// Kotlin's own watchdog, generous so it can never cut a wait core is still running.
						timeoutMs: Math.min(timeoutMs + KOTLIN_GRACE_MS, KOTLIN_CAP_MS),
					}),
				) ?? "",
			) as { port?: number; error?: string };
		} catch (error) {
			this.native.close(id);
			throw new Error(`Could not start the sign-in listener: ${reason(error)}`);
		}
		if (bound?.error || typeof bound?.port !== "number") {
			this.native.close(id);
			throw new Error(bound?.error ?? "The app returned no port for the OAuth redirect.");
		}

		const callbackUrl = `http://127.0.0.1:${bound.port}${callbackPath}`;
		this.log(`[mcp] sign-in listener ${id} on ${callbackUrl}`);
		this.flows.set(id, { callbackUrl, waiters: [] });

		return {
			callbackUrl,
			waitForCallback: () =>
				new Promise<OAuthCallbackPayload | null>((resolve) => {
					const flow = this.flows.get(id);
					if (!flow) {
						// Already settled or released — answer rather than wait for a callback that cannot come.
						resolve(null);
						return;
					}
					if (flow.outcome !== undefined) {
						this.release(id);
						resolve(flow.outcome);
						return;
					}
					flow.waiters.push(resolve);
					// The clock starts when core begins to wait, not at bind: the time a person spends in Chrome choosing an
					// account is theirs, and Kotlin's own watchdog (above this one) covers the socket either way.
					flow.timer = setTimeout(() => {
						this.log(`[mcp] sign-in listener ${id} timed out`);
						this.release(id);
						resolve(null);
					}, timeoutMs);
				}),
			cancelWait: () => this.discard(id),
			close: () => this.discard(id),
		};
	};

	/**
	 * Kotlin's delivery of a redirect: `{code, state, provider?, error?}` for the flow listening under `id`.
	 *
	 * The outcome is recorded even if nobody is awaiting yet, and the flow stays in the map so the next `waitForCallback` gets
	 * it — dropping it here is what made an approved sign-in look ignored. An id that was never bound (or already released) is
	 * logged rather than raised: the wait may have timed out in the moment between the browser following the redirect and
	 * Kotlin parsing it, and a throw would surface inside a Javet callback where nobody can act on it.
	 */
	settle(id: string, payloadJson: string): void {
		const flow = this.flows.get(id);
		if (!flow) {
			this.log(`[mcp] sign-in callback for unknown listener ${id}; nothing is waiting`);
			return;
		}
		let params: { code?: string; state?: string; provider?: string; error?: string };
		try {
			params = JSON.parse(payloadJson || "{}") as typeof params;
		} catch (error) {
			this.deliver(id, flow, { url: new URL(flow.callbackUrl), error: `malformed callback: ${reason(error)}` });
			return;
		}
		const url = new URL(flow.callbackUrl);
		for (const key of ["code", "state", "provider", "error"] as const) {
			const value = params[key];
			if (value) {
				url.searchParams.set(key, value);
			}
		}
		this.deliver(id, flow, {
			url,
			...(params.code ? { code: params.code } : {}),
			...(params.state ? { state: params.state } : {}),
			...(params.provider ? { provider: params.provider } : {}),
			...(params.error ? { error: params.error } : {}),
		});
	}

	/** Record an outcome and wake everyone waiting. The flow stays put until its result has been read. */
	private deliver(id: string, flow: Flow, payload: OAuthCallbackPayload | null): void {
		if (flow.outcome !== undefined) {
			// A second callback for one flow — a refreshed tab replaying the redirect. The first answer stands; resolving
			// twice would hand core two token exchanges for one authorization code, and the second always fails.
			this.log(`[mcp] sign-in listener ${id} already finished; ignoring another callback`);
			return;
		}
		if (flow.timer) {
			clearTimeout(flow.timer);
			flow.timer = undefined;
		}
		flow.outcome = payload;
		const waiters = flow.waiters;
		flow.waiters = [];
		for (const resolve of waiters) {
			resolve(payload);
		}
	}

	/** Take a finished flow out of the map and hand the port back. */
	private release(id: string): void {
		const flow = this.flows.get(id);
		if (flow?.timer) {
			clearTimeout(flow.timer);
			flow.timer = undefined;
		}
		this.flows.delete(id);
		this.native.close(id);
	}

	/** Give up on a flow's listener and hand the port back. */
	private discard(id: string): void {
		const flow = this.flows.get(id);
		if (flow) {
			this.deliver(id, flow, null);
		}
		this.release(id);
	}

	/** Close everything still listening — called when the runtime is torn down. */
	dispose(): void {
		for (const id of [...this.flows.keys()]) {
			this.discard(id);
		}
	}
}

function reason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
