/**
 * `AccountService` — signing in to a Cline account from the phone.
 *
 * The webview's onboarding card and its Account view both begin with `accountLoginClicked` and then wait for
 * the signed-in user to turn up on the `subscribeToAuthStatusUpdate` stream
 * (`apps/vscode/webview-ui/src/context/ClineAuthContext.tsx`). Neither half behaves like a normal
 * request/response, because the browser holds the user's side of the flow: the click only has to hand over a
 * code and open a link, and the account arrives seconds-to-minutes later on whatever stream is still open. So:
 *
 * - one device-code request per tap, reused when the user taps again while one is outstanding (a second
 *   WorkOS request would orphan the first code, and the browser would then be showing a code nothing polls);
 * - the completion poll runs in the background and publishes when it lands — the RPC that started it answered
 *   long before;
 * - the account is read back from the SDK's provider settings at boot. The token lives where Cline's provider
 *   credentials live (`~/.cline/data/settings/providers.json`), so a turn finds it with no extra plumbing and
 *   a sign-in survives an app kill even though an unfinished poll does not.
 */

import { untilAborted, type RpcRouter } from "../router";

/** The signed-in user, in the shape `AuthState.user` (`UserInfo` on the wire) carries to the webview. */
export interface HostAuthUser {
	uid: string;
	displayName?: string;
	email?: string;
	photoUrl?: string;
	/** The Cline web app origin; the Account view builds its links from it. See `core-entry.ts`. */
	appBaseUrl?: string;
}

/** What WorkOS returns for a device-code request; `verificationUriComplete` pre-fills the code. */
export interface HostDeviceAuth {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	verificationUriComplete?: string;
	expiresInSeconds: number;
	pollIntervalSeconds: number;
}

/**
 * The sign-in halves only the core bundle can do (it holds the WorkOS client and the credential store). Plain
 * functions so a test can fake all four. `complete` resolves when the user finishes in the browser.
 */
export interface ClineAccountBridge {
	/** Request a device code. Rejects if WorkOS is unreachable. */
	start(): Promise<HostDeviceAuth>;
	/** Poll until the user approves, then persist the token and return who signed in. */
	complete(device: HostDeviceAuth): Promise<HostAuthUser | null>;
	/** The stored account, synchronously, with no network. Null when signed out. */
	read(): HostAuthUser | null;
	/** Drop the stored token. Returns whether anything was there to drop. */
	clear(): boolean;
}

export interface AccountServiceOptions {
	/** Omit it and signing in answers that this build cannot, exactly as before this service existed. */
	bridge?: ClineAccountBridge;
	/** Opens the verification link in the device's browser (Kotlin's `openExternal`). */
	openExternal?: (url: string) => void | Promise<void>;
	log?: (level: "info" | "warn", message: string) => void;
	/**
	 * How many milliseconds to keep re-entering the completion poll before giving up on a code, and how long to wait
	 * between tries.
	 *
	 * The window is measured in wall clock because that is what the user needs: switching to a browser, signing in, and
	 * approving takes a minute or two, while a phone drops sockets mid-flow as a matter of course — DNS blip, cell
	 * handover, screen off — and the device code they are being asked to approve stays valid throughout. Defaults to the
	 * code's own lifetime from WorkOS; tests shorten it.
	 */
	pollWindowMs?: number;
	pollRetryDelayMs?: number;
	/**
	 * Fires once, right after a sign-in lands and just before the account is published to the open streams.
	 *
	 * The desktop treats that moment as a finished setup: `SdkAuthService.markWelcomeViewCompleted` clears the welcome
	 * flag so the page leaves onboarding's "Almost there!" step. This host has no other writer for that flag, so
	 * without this hook a phone whose sign-in worked keeps spinning over an app that is signed in and functional.
	 * `boot-services.ts` supplies it; anything else can omit it.
	 */
	onSignedIn?: (user: HostAuthUser) => void;
}

/** Between failed polls, before backoff. One failure says nothing, so the next ask is quick. */
const DEFAULT_POLL_RETRY_DELAY_MS = 2_000;

/**
 * The most a single wait between polls ever grows to.
 *
 * Backoff exists so a phone with no route does not hammer WorkOS every two seconds for a quarter of an hour, and this cap
 * exists so that backoff never outruns the user: when they walk back from the browser having approved, the next poll is at
 * most this far away.
 */
const MAX_POLL_RETRY_DELAY_MS = 10_000;

/** Clock skew allowance on top of the code's advertised lifetime. */
const POLL_GRACE_MS = 5_000;

/**
 * The account state published to `subscribeToAuthStatusUpdate`: `{}` means signed out.
 *
 * `signInError` is the phone telling the page that a sign-in it started is over and did not work. The webview shows the
 * device code itself until an account turns up, so a flow that dies — declined in the browser, or never approved before
 * the code expired — has to say so out loud; otherwise the screen keeps offering a spent code, and approving it does
 * something nothing on the phone will ever report.
 */
export type HostAuthState = { user?: HostAuthUser; signInError?: string };

const NO_BRIDGE_MESSAGE = "Sign-in needs the agent bundle, which is not loaded. Sign in on another device for now.";

export class AccountService {
	private account: HostAuthUser | null;
	/** The device flow waiting on the browser, so a second tap reopens the link instead of starting over. */
	private pending: HostDeviceAuth | null = null;
	/** Why the last attempt ended without an account, published so a spent code is not displayed as still live. */
	private signInError: string | null = null;
	private readonly listeners = new Set<(state: HostAuthState) => void>();

	constructor(private readonly options: AccountServiceOptions = {}) {
		this.account = readStored(options);
	}

	get user(): HostAuthUser | null {
		return this.account;
	}

	/** `AccountService/accountLoginClicked`: start (or resume) the browser sign-in and say what to do. */
	async loginClicked(): Promise<{ value: string }> {
		const bridge = this.options.bridge;
		if (!bridge) {
			this.options.log?.("warn", "[auth] accountLoginClicked with no account bridge");
			return { value: NO_BRIDGE_MESSAGE };
		}
		if (this.account) {
			// Nothing to do. Say who is signed in rather than starting a second flow the page did not ask for.
			return { value: `Already signed in as ${describe(this.account)}.` };
		}
		if (this.pending) {
			// The user may have closed the tab before approving; reopening the same code beats minting a new one. A
			// failure left over from an earlier attempt is retracted here — this page is looking at a live flow again.
			this.signInError = null;
			await this.openBrowser(this.pending);
			return { value: describeDevice(this.pending) };
		}
		try {
			const device = await bridge.start();
			this.pending = device;
			this.signInError = null;
			await this.openBrowser(device);
			void this.waitForCompletion(device);
			return { value: describeDevice(device) };
		} catch (error) {
			this.pending = null;
			const reason = errorMessage(error);
			const message = `Sign-in failed: ${reason}. Tap again to retry.`;
			this.options.log?.("warn", `[auth] device-code request failed: ${reason}`);
			// Publish as well as answer. The page that tapped learns from this response, but the notice it is holding
			// may be a code from an earlier attempt, and only the stream can tell every open view that flow is over —
			// otherwise the screen keeps offering a code that was never created, or one whose request died in transit.
			this.signInError = message;
			this.publish();
			return { value: message };
		}
	}

	/** `AccountService/accountLogoutClicked`: forget the token and tell every open stream. */
	logoutClicked(): Record<string, never> {
		const bridge = this.options.bridge;
		let removed = false;
		if (bridge) {
			try {
				removed = bridge.clear();
			} catch (error) {
				this.options.log?.("warn", `[auth] clearing credentials failed: ${errorMessage(error)}`);
			}
		}
		// Re-read rather than assume: the state the page is told has to match what the next turn finds in the file.
		this.account = bridge ? readStored(this.options) : null;
		this.pending = null;
		this.signInError = null;
		this.options.log?.("info", `[auth] signed out${removed ? "" : " (no stored token)"}`);
		this.publish();
		return {};
	}

	/** `AccountService/subscribeToAuthStatusUpdate`: the current state at once, then every change. */
	async subscribe(emit: (state: HostAuthState) => void, signal: AbortSignal): Promise<void> {
		const listener = (state: HostAuthState): void => emit(state);
		this.listeners.add(listener);
		try {
			emit(this.stateOf());
			await untilAborted(signal);
		} finally {
			this.listeners.delete(listener);
		}
	}

	/**
	 * Wait for the browser side of the flow, then publish. Re-entry is the point: a dropped socket mid-poll says
	 * nothing about whether the user approved, and the code they are being shown is still good, so a transient failure
	 * waits a beat and asks again — until the code's own lifetime runs out, which is the only clock that means anything
	 * here.
	 *
	 * The window matters more than it looks. WorkOS hands back `expires_in` in minutes, but each pass through
	 * [ClineAccountBridge.complete] covers a handful of seconds and then throws on the first network fault, so what this
	 * loop bounds is how long the phone keeps asking. Bounding it by attempt count — four tries, two seconds apart —
	 * ended a real sign-in seventeen seconds after the code appeared, with DNS blipping while the user was still typing
	 * in the browser: the approval landed, nothing ever asked WorkOS again, and the screen went on showing a code that
	 * had already been spent. A phone has no callback to catch the approval either, so polling is the only thing that
	 * will ever notice it.
	 *
	 * The answers RFC 8628 §3.5 defines as final (`access_denied`, `expired_token`, `invalid_grant`) are the exception —
	 * polling cannot undo those, so stop at once and let the next tap get a fresh code rather than sit on a dead one.
	 */
	private async waitForCompletion(device: HostDeviceAuth): Promise<void> {
		const bridge = this.options.bridge;
		if (!bridge) return;
		const retryDelayMs = this.options.pollRetryDelayMs ?? DEFAULT_POLL_RETRY_DELAY_MS;
		// The option is the whole window, so a test can hand it a number of milliseconds; the default is the code's own
		// lifetime plus a breath for clock skew between this device and WorkOS.
		const windowMs = this.options.pollWindowMs ?? device.expiresInSeconds * 1_000 + POLL_GRACE_MS;
		const deadline = Date.now() + windowMs;
		this.options.log?.(
			"info",
			`[auth] polling for approval of ${device.userCode} for up to ${Math.round(windowMs / 1000)}s`,
		);

		let backoffMs = retryDelayMs;
		for (let attempt = 1; ; attempt++) {
			try {
				const user = await bridge.complete(device);
				if (!user) throw new Error("the sign-in returned no account");
				// A second tap can replace `pending` once a code expires; only the flow that produced this account
				// clears it, so a late completion cannot cancel one still waiting in the browser.
				if (this.pending === device) this.pending = null;
				this.account = user;
				this.signInError = null;
				this.options.log?.("info", `[auth] signed in as ${describe(user)} (poll ${attempt})`);
				// End onboarding before publishing, so the state snapshot and the account reach the page together —
				// the order the desktop uses for the same reason.
				this.notifySignedIn(user);
				this.publish();
				return;
			} catch (error) {
				const reason = errorMessage(error);
				// Someone moved on while we were polling — a logout, or a fresh code from a later tap — so this
				// flow is over, and touching `pending` would cancel the one that replaced it. That flow owns what the
				// page should be told, so say nothing here.
				if (this.pending !== device) {
					this.options.log?.("warn", `[auth] sign-in attempt was superseded: ${reason}`);
					return;
				}
				const remainingMs = deadline - Date.now();
				if (isTerminalDeviceError(error)) {
					// Release the code so the next tap asks for a new one instead of reopening a dead link, and publish
					// why: the page is still showing this code as though it could be approved, and WorkOS has just said
					// it never can be.
					this.pending = null;
					this.signInError = terminalSignInMessage(error);
					this.options.log?.("warn", `[auth] sign-in did not complete: ${reason}`);
					this.publish();
					return;
				}
				if (remainingMs <= 0) {
					this.pending = null;
					this.signInError = EXPIRED_SIGN_IN_MESSAGE;
					this.options.log?.(
						"warn",
						`[auth] sign-in did not complete: the code was not approved within ${Math.round(windowMs / 1000)}s (${reason})`,
					);
					this.publish();
					return;
				}
				// Back off on consecutive failures — a phone with no route should not knock on WorkOS every two seconds
				// for fifteen minutes — but never so far that returning to the app means waiting on the backoff.
				const waitMs = Math.min(backoffMs, remainingMs);
				this.options.log?.("warn", `[auth] poll attempt ${attempt} failed (${reason}); trying again in ${waitMs}ms`);
				await delay(waitMs);
				backoffMs = Math.min(backoffMs * 2, MAX_POLL_RETRY_DELAY_MS);
			}
		}
	}

	private async openBrowser(device: HostDeviceAuth): Promise<void> {
		const url = device.verificationUriComplete || device.verificationUri;
		if (!this.options.openExternal) {
			this.options.log?.("warn", `[auth] no browser to open; enter the code ${device.userCode} manually`);
			return;
		}
		try {
			await this.options.openExternal(url);
		} catch (error) {
			// Not fatal: the code still works if the user reaches the page another way.
			this.options.log?.("warn", `[auth] opening ${url} failed: ${errorMessage(error)}`);
		}
	}

	/**
	 * Hand the finished sign-in to the host so it can end onboarding. A hook that throws must not cost the user their
	 * account — they are signed in whatever the welcome flag does — so the failure is logged and publishing goes on.
	 */
	private notifySignedIn(user: HostAuthUser): void {
		const onSignedIn = this.options.onSignedIn;
		if (!onSignedIn) {
			return;
		}
		try {
			onSignedIn(user);
		} catch (error) {
			this.options.log?.("warn", `[auth] ending onboarding after sign-in failed: ${errorMessage(error)}`);
		}
	}

	private stateOf(): HostAuthState {
		const state: HostAuthState = this.account ? { user: this.account } : {};
		// A page that opens after the failure has to start out telling the truth as well, not only the streams that
		// happened to be open when the flow died. A signed-in account outranks it: the error is about a flow that is no
		// longer the one the phone is on.
		if (!this.account && this.signInError) {
			state.signInError = this.signInError;
		}
		return state;
	}

	private publish(): void {
		const state = this.stateOf();
		for (const listener of [...this.listeners]) {
			listener(state);
		}
	}
}

/** Register every `AccountService` method the phone serves. */
export function registerAccountService(router: RpcRouter, service: AccountService): void {
	router.registerUnary("AccountService", "accountLoginClicked", () => service.loginClicked());
	router.registerUnary("AccountService", "accountLogoutClicked", () => service.logoutClicked());
	router.registerStream(
		"AccountService",
		"subscribeToAuthStatusUpdate",
		async (_message, emit, context) => {
			await service.subscribe(emit, context.signal);
		},
	);
}

function readStored(options: AccountServiceOptions): HostAuthUser | null {
	if (!options.bridge) return null;
	try {
		return options.bridge.read();
	} catch (error) {
		options.log?.("warn", `[auth] reading the stored account failed: ${errorMessage(error)}`);
		return null;
	}
}

function describe(user: HostAuthUser): string {
	return user.email || user.displayName || user.uid;
}

function describeDevice(device: HostDeviceAuth): string {
	const minutes = Math.max(1, Math.round(device.expiresInSeconds / 60));
	return `Enter code ${device.userCode} in the browser to finish signing in (the code expires in about ${minutes} minutes).`;
}

/** What the page says when a code outlives its own approval window. */
const EXPIRED_SIGN_IN_MESSAGE = "That sign-in code expired before it was approved. Tap Sign in for a new one.";

/**
 * The sentence for an error WorkOS calls final. A declined prompt and a dead code look identical from here — a code on
 * screen that will never be honoured — but they are different things to the reader, so say which one happened.
 */
function terminalSignInMessage(error: unknown): string {
	return errorCodeOf(error) === "access_denied"
		? "Sign-in was declined in the browser. Tap Sign in to try again."
		: EXPIRED_SIGN_IN_MESSAGE;
}

function errorMessage(error: unknown): string {
	return error instanceof Error && error.message ? error.message : String(error);
}

/**
 * Whether WorkOS answered with one of the errors RFC 8628 §3.5 defines as final. The SDK's `ClineOAuthTokenError`
 * carries the code; it is read by field rather than by `instanceof` because the class lives in another bundle and
 * bundling does not promise the prototype chain survives the crossing.
 */
function isTerminalDeviceError(error: unknown): boolean {
	const code = errorCodeOf(error);
	return code === "access_denied" || code === "expired_token" || code === "invalid_grant";
}

function errorCodeOf(error: unknown): string | undefined {
	if (!isRecord(error)) {
		return undefined;
	}
	const code = error["errorCode"];
	return typeof code === "string" ? code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Waits on the timer boot.js installs (the JS queue Kotlin ticks), which is the only clock this runtime has. */
function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}


