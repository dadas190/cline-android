/**
 * Entry point of the **optional** second bundle, `dist/cline-core.cjs`.
 *
 * Why a separate bundle instead of importing `@cline/core` from `javet-entry.ts`: this package installs
 * none of the SDK's dependency tree (opentelemetry, MCP sdk, ws, zod, …), and it must keep building and
 * testing without one. So the app stages this file next to `cline-host.cjs` when it exists, boot.js
 * requires it and hands the factory below to `startHost({ newCore })`, and with no bundle present the host
 * still boots — task RPCs just answer "no agent client attached".
 *
 * There is deliberately no cast here. `cline-core-conformance.ts` proves `ClineCore` satisfies
 * `ClineCoreLike` and `core-factory-conformance.ts` proves `CoreCreateOptions` is what
 * `ClineCore.create` accepts, so if either drifts this file stops compiling rather than silently
 * mis-marshalling across the V8 <-> JVM boundary.
 *
 * Built by `esbuild.mjs` only when `sdk/packages/core/dist/index.js` exists (i.e. `bun run build:sdk`
 * has been run), with the SDK aliased to that path so this package needs no dependency of its own.
 */

import {
	ClineCore,
	completeClineDeviceAuth,
	createApplyPatchExecutor,
	getClineDefaultSystemPrompt,
	ProviderSettingsManager,
	saveLocalProviderOAuthCredentials,
	startClineDeviceAuth,
	type AgentToolContext,
} from "@cline/core";
import { getProvider, getProviderIds, resolveProviderUsageCostDisplay } from "@cline/llms";
import { getClineEnvironmentConfig } from "@cline/shared";
import type { HostProviderListing } from "./rpc/services/models-service";
import type { CoreCreateOptions } from "./agent/core-factory";
import type { ClineCoreLike } from "./agent/cline-core-adapter";
import type { HostSystemPromptContext } from "./agent/provider-config";
import type { TargetPatchFileSystem } from "./exec/patch-fs";
import { promises as shimmedFs, remoteSyncCallCount, setRemoteFsReader, type RemoteFsReader } from "./shims/fs-promises-impl";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "./shims/fs";

/** `ClineCore.create`, shaped for `startHost({ newCore })`. */
export async function newCore(options: CoreCreateOptions): Promise<ClineCoreLike> {
	return await ClineCore.create(options);
}

/**
 * The MCP runtime, handed to `startHost({ mcp })` by boot.js.
 *
 * It lives here rather than in the host bundle for the same reason `newCore` does: an MCP client needs
 * `@modelcontextprotocol/sdk`, which this package deliberately does not install. Everything the phone needs from it —
 * server list, connect/restart, tool cache — crosses back as the plain `McpPort` interface, so the RPC layer stays
 * testable without the SDK.
 */
export { createMcpRuntime, type McpRuntime, type McpRuntimeOptions } from "./mcp/core-runtime";

/**
 * Cline's own system prompt for a turn, so the model gets the real tool-use contract instead of
 * nothing. `ide` is how the prompt describes the environment: on Android every file and shell
 * operation crosses the app bridge into Termux.
 *
 * Exported from this bundle rather than composed in boot.js because the prompt lives in
 * `@cline/shared`, which the host package deliberately does not depend on.
 */
export function buildSystemPrompt(context: HostSystemPromptContext): string {
	return getClineDefaultSystemPrompt({
		ide: "Android app (Termux shell over a bridge)",
		platform: "android",
		mode: context.mode,
		workspaceRoot: context.workspaceRoot,
		...(context.providerId ? { providerId: context.providerId } : {}),
		// No switch_to_act_mode tool is registered here, so plan mode must ask rather than call it.
		planModeSwitchTool: false,
	});
}

/**
 * `apply_patch` for a workspace this process cannot open.
 *
 * The patch engine lives in `@cline/core`, which the host bundle deliberately does not depend on, and the execution
 * backend lives in the host bundle, which this one cannot reach. So boot.js hands this function to
 * `startHost({ applyPatch })` (`app/src/main/assets/host/boot.js`) and the host calls it back with a filesystem built from
 * its live backend (`host/src/exec/patch-fs.ts`). Patch semantics therefore stay single-sourced — parsing, hunk matching,
 * fuzz, line-ending restoration and the cwd restriction are the SDK's; only the four operations that move bytes are the
 * phone's.
 */
export function createApplyPatchExecutorForTarget(
	fs: TargetPatchFileSystem,
): (input: { input: string }, cwd: string, context: AgentToolContext) => Promise<string> {
	// Returned as-is on purpose. Wrapping it — `(input, cwd) => executor({ input }, cwd)` — looks harmless and is not: the
	// payload arrives already shaped `{ input: "<patch>" }`, so re-wrapping hands the engine an object where it expects patch
	// text, and every call dies with `input.split is not a function`. That survived to a device because this file imports
	// `@cline/core` and is therefore excluded from `bun run typecheck`; `bun run check:sdk-conformance` is what sees it, and
	// `test/apply-patch-engine.test.ts` runs the real call through here.
	return createApplyPatchExecutor({ fs });
}

/**
 * Route the SDK's reads of workspace paths through the execution target.
 *
 * `.clinerules`, skills, workflows and `AGENTS.md` all live in the workspace, which on Android is Termux's app-private
 * home — a different UID, so this process cannot open any of it and every one of those features silently did nothing.
 * The app can read them (it runs commands inside Termux), so boot.js installs a reader here at startup. Only paths
 * under `workspaceRoot` are ever routed out; see `shims/fs-promises-impl.ts`.
 */
export function installWorkspaceFs(options: {
	workspaceRoot: string;
	reader: RemoteFsReader;
	log?(message: string): void;
}): void {
	setRemoteFsReader(options.reader, [options.workspaceRoot], options.log);
}

/** Extensions the SDK's rules discovery accepts — keep in step with `MARKDOWN_EXTENSIONS` in `@cline/core`. */
const MARKDOWN = /\.(md|markdown|txt)$/i;

/**
 * What the SDK would actually find at `path`, read through the same shim a turn uses.
 *
 * This exists for the app's `rules` probe: "did my `.clinerules` get picked up?" needs an answer that goes through the
 * real code path — the shim, the fallback reader, the Termux round trip — rather than a separate reimplementation that
 * could pass while the turn still sees nothing.
 */
export async function probeWorkspaceFs(path: string): Promise<Record<string, unknown>> {
	// Typed locally: the shim module is a `Record<string, unknown>` on purpose (it mirrors whatever `node:fs` exports),
	// so each entry point needs naming before it can be called.
	const readdir = shimmedFs.readdir as (
		path: string,
		options?: unknown,
	) => Promise<Array<{ name: string; isDirectory(): boolean }>>;
	const readFile = shimmedFs.readFile as (path: string, encoding?: string) => Promise<string>;
	try {
		const entries = await readdir(path, { withFileTypes: true });
		const listing: Array<Record<string, unknown>> = [];
		let ruleBytes = 0;
		for (const entry of entries.slice(0, 25)) {
			const kind = entry.isDirectory() ? "dir" : "file";
			let bytes: number | undefined;
			if (kind === "file" && MARKDOWN.test(entry.name)) {
				const text = await readFile(`${path}/${entry.name}`, "utf8");
				bytes = text.length;
				ruleBytes += bytes;
			}
			listing.push({ name: entry.name, kind, ...(bytes === undefined ? {} : { bytes }) });
		}
		return { ok: true, path, entries: listing, ruleBytes };
	} catch (error) {
		return { ok: false, path, error: String((error as Error)?.message ?? error) };
	}
}

/** One sync answer plus how long it took — the cost matters because each round trip parks the host thread. */
function timed<T>(task: () => T): { value: T; ms: number } {
	const started = Date.now();
	return { value: task(), ms: Date.now() - started };
}

/** What went wrong, in as few characters as will describe it: `ENOENT` rather than a whole sentence. */
function reasonOf(error: unknown): string {
	const code = (error as { code?: unknown })?.code;
	return typeof code === "string" ? code : String((error as Error)?.message ?? error);
}

/**
 * What the SDK's **synchronous** fs calls see at `path`, through the same shim a turn uses.
 *
 * The async probe above cannot answer this: `existsSync` and `readFileSync` have no promise to await, so they leave the
 * shim by a different door (a blocking command round trip) and can be broken while the async half works fine — which is
 * exactly how a new-file write ended up retrying in a loop. Timings come back with the answers because every one of them
 * costs a Termux round trip with the host thread parked inside it.
 */
export function probeWorkspaceFsSync(path: string): Record<string, unknown> {
	const report: Record<string, unknown> = { path };
	const exists = timed(() => existsSync(path));
	report.exists = exists.value;
	report.existsMs = exists.ms;

	let children: string[] = [];
	try {
		const listed = timed(() => readdirSync(path) as string[]);
		children = listed.value.slice(0, 12);
		report.entries = children;
		report.listMs = listed.ms;
	} catch (error) {
		report.listError = reasonOf(error);
	}

	// Then read a rule file the way a turn does: by name, after the listing that named it.
	const sample = children.find((name) => MARKDOWN.test(name));
	if (sample !== undefined) {
		try {
			const read = timed(() => readFileSync(`${path}/${sample}`, "utf8") as string);
			report.sample = { name: sample, bytes: read.value.length, ms: read.ms };
		} catch (error) {
			report.sample = { name: sample, error: reasonOf(error) };
		}
		// Metadata separately, because it is a different question: does a stat carry the file's real size and mtime, or the
		// zeros this shim used to report for everything? A caller sizing a file cannot tell those apart from the truth.
		try {
			const stats = timed(() => statSync(`${path}/${sample}`) as { size?: number; mtimeMs?: number });
			report.sampleStat = { name: sample, size: stats.value.size ?? 0, mtimeMs: stats.value.mtimeMs ?? 0, ms: stats.ms };
		} catch (error) {
			report.sampleStat = { name: sample, error: reasonOf(error) };
		}
	}

	// And what would happen if something wrote straight into the workspace instead of using a tool. Three answers are
	// possible — refused by the shim, a raw syscall error, or success — and only the first is correct, so say which it was:
	// `reasonOf` prefers the code, and the refusal carries EACCES too, which would otherwise hide the difference.
	try {
		writeFileSync(`${path}/.cline-write-probe`, "probe");
		report.writeAttempt = "ALLOWED — this process wrote a workspace path, which it should not be able to do";
	} catch (error) {
		const message = String((error as Error)?.message ?? error);
		report.writeAttempt = /execution target/.test(message) ? "refused by the shim" : `syscall only: ${reasonOf(error)}`;
	}

	report.syncCalls = remoteSyncCallCount();
	return report;
}

/**
 * What the shim hands back for `readFileSync(path)` when the caller asked for bytes, not text.
 *
 * The write check asks for this from the other bundle: it puts a file with NULs into Termux through the executor, and only a
 * read that goes the way a turn reads answers whether the fallback channel carried them. A channel that decodes UTF-8 keeps
 * the length of an ASCII payload plausible while quietly losing bytes, so `nulCount` is what makes this a real check.
 */
export function probeWorkspaceFileBytes(path: string): Record<string, unknown> {
	try {
		const read = timed(() => readFileSync(path) as Uint8Array);
		let nulCount = 0;
		for (let index = 0; index < read.value.byteLength; index += 1) {
			if (read.value[index] === 0) {
				nulCount += 1;
			}
		}
		return {
			path,
			byteLength: read.value.byteLength,
			nulCount,
			firstByte: read.value.byteLength > 0 ? read.value[0] : null,
			lastByte: read.value.byteLength > 0 ? read.value[read.value.byteLength - 1] : null,
			ms: read.ms,
		};
	} catch (error) {
		return { path, byteLength: 0, nulCount: 0, error: reasonOf(error) };
	}
}


/**
 * Every provider the SDK registry knows about, shaped for the settings screen's provider picker
 * (`ModelsService/listProviders`).
 *
 * The webview builds its entire provider list from that one RPC (`useProviderListings`), so on Android this export is
 * what stands between a fresh install and a picker with nothing in it. It reads only the registry's bundled metadata —
 * no network, no credentials — which is why the list answers before anything is configured.
 *
 * `allowsCustomModelIds` is true for every provider here, unlike the desktop host's curated set: model lists are not
 * resolved on Android yet (`resolveProviderModels` answers not-ok), so a picker that refused typed-in model ids could
 * never be completed. Narrow this as soon as per-provider model resolution lands.
 */
export async function listProviderListings(): Promise<HostProviderListing[]> {
	const listings = await Promise.all(
		getProviderIds().map(async (id): Promise<HostProviderListing | undefined> => {
			const info = await getProvider(id);
			if (!info) {
				return undefined;
			}
			return {
				id,
				name: info.name || id,
				...(info.defaultModelId ? { defaultModelId: info.defaultModelId } : {}),
				...(info.protocol ? { protocol: info.protocol } : {}),
				allowsCustomModelIds: true,
				usageCostDisplay: resolveProviderUsageCostDisplay(id),
			};
		}),
	);
	return listings.filter((entry): entry is HostProviderListing => entry !== undefined);
}

/* ---------------------------------------------------------------------------
 * Cline account sign-in (WorkOS device flow)
 *
 * The phone has no loopback callback to catch a browser redirect, so signing in uses the same flow the CLI
 * uses: ask WorkOS for a short code, open the verification page in the device's browser, and poll until the
 * user approves. `startClineDeviceLogin` answers the tap; `completeClineDeviceLogin` runs in the background
 * and writes the token where every other Cline host keeps it — `~/.cline/data/settings/providers.json`, under
 * the `cline` provider — so the next turn finds a credential with no extra plumbing (`applyInitialOAuthCredentials`).
 *
 * The two halves are separate functions rather than one promise because the host must answer the RPC in
 * milliseconds and the user may take a minute: see `rpc/services/account-service.ts`.
 * ------------------------------------------------------------------------- */

/** The signed-in user, in the shape the host publishes on the auth-status stream (`UserInfo` on the wire). */
export interface HostClineAccount {
	uid: string;
	displayName?: string;
	email?: string;
	/**
	 * The Cline web app origin. The Account view builds its links (and the "buy credits" URL behind an entitlement
	 * error) from this, so it comes from the environment this bundle was built for — never a hardcoded host.
	 */
	appBaseUrl?: string;
}

/** What WorkOS hands back for a device-code request; `verificationUriComplete` pre-fills the code. */
export interface HostClineDeviceAuth {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	verificationUriComplete?: string;
	expiresInSeconds: number;
	pollIntervalSeconds: number;
}

type FetchLike = (input: string, init?: unknown) => Promise<unknown>;

/** One manager per process: it registers custom providers and migrates legacy files in its constructor. */
let providerSettings: ProviderSettingsManager | undefined;

function settingsManager(): ProviderSettingsManager {
	providerSettings ??= new ProviderSettingsManager();
	return providerSettings;
}

/**
 * Run `run` with `fetchImpl` installed as the global fetch, then restore it.
 *
 * Needed because this runtime's own `globalThis.fetch` never settles (Javet opens no sockets — see
 * `android/README.md`), while the SDK's WorkOS client calls bare `fetch`. The override is scoped to the auth
 * call: a provider turn passes its fetch explicitly through `providerConfig.fetch`, so nothing else changes
 * route, and anything else that reaches for the global during the window gets a working implementation
 * instead of a promise that hangs.
 */
async function withBridgedFetch<T>(fetchImpl: FetchLike | undefined, run: () => Promise<T>): Promise<T> {
	if (typeof fetchImpl !== "function") {
		return await run();
	}
	const previous = globalThis.fetch as unknown;
	globalThis.fetch = fetchImpl as unknown as typeof globalThis.fetch;
	try {
		return await run();
	} finally {
		globalThis.fetch = previous as unknown as typeof globalThis.fetch;
	}
}

/** Request a device code. The caller opens `verificationUriComplete` and shows `userCode` if it has to. */
export async function startClineDeviceLogin(fetch?: FetchLike): Promise<HostClineDeviceAuth> {
	const device = await withBridgedFetch(fetch, () => startClineDeviceAuth());
	return {
		deviceCode: device.deviceCode,
		userCode: device.userCode,
		verificationUri: device.verificationUri,
		...(device.verificationUriComplete ? { verificationUriComplete: device.verificationUriComplete } : {}),
		expiresInSeconds: device.expiresInSeconds,
		pollIntervalSeconds: device.pollIntervalSeconds,
	};
}

/**
 * Poll until the user approves in the browser, then store the token as Cline provider credentials. Rejects when
 * the code expires or WorkOS refuses it — the host logs that, and the next tap starts a fresh code.
 */
export async function completeClineDeviceLogin(input: {
	deviceCode: string;
	expiresInSeconds: number;
	pollIntervalSeconds: number;
	fetch?: FetchLike;
}): Promise<HostClineAccount> {
	const credentials = await withBridgedFetch(input.fetch, () =>
		completeClineDeviceAuth({
			deviceCode: input.deviceCode,
			expiresInSeconds: input.expiresInSeconds,
			pollIntervalSeconds: input.pollIntervalSeconds,
			apiBaseUrl: getClineEnvironmentConfig().apiBaseUrl,
		}),
	);
	const manager = settingsManager();
	const saved = saveLocalProviderOAuthCredentials(
		manager,
		"cline",
		manager.getProviderSettings("cline"),
		credentials,
		// Signing in to an account is not the same as choosing it as the turn's provider; leave `lastUsed` to
		// the model picker, which is where that choice is actually made.
		{ setLastUsed: false },
	);
	const account =
		accountFromAuth(saved.auth) ?? {
			uid: credentials.accountId ?? credentials.email ?? "",
			...(credentials.email ? { email: credentials.email } : {}),
		};
	return withAppBaseUrl(account);
}

/**
 * The stored account, with no network — null when signed out. Boot reads this so a returning user is not asked
 * to sign in again, and logout reads it back to confirm the token really went away.
 */
export function readClineAccount(): HostClineAccount | null {
	const auth = settingsManager().getProviderSettings("cline")?.auth;
	// An access token is the only thing that means "signed in": `userInfo` can outlive a logout that dropped it.
	if (!auth?.accessToken) {
		return null;
	}
	const account = accountFromAuth(auth);
	return account ? withAppBaseUrl(account) : null;
}

/**
 * Forget the stored token. Everything else the user set for the Cline provider (a base url, model choices)
 * stays put — signing out is not a factory reset of that provider.
 */
export function clearClineAccount(): boolean {
	const manager = settingsManager();
	const existing = manager.getProviderSettings("cline");
	if (!existing?.auth?.accessToken && !existing?.apiKey) {
		return false;
	}
	manager.saveProviderSettings(
		{ ...existing, provider: "cline", auth: undefined, apiKey: undefined },
		{ setLastUsed: false },
	);
	return true;
}

/** The account fields from wherever the SDK left them — `metadata.userInfo`, else the credential's own hints. */
function accountFromAuth(
	auth: { accountId?: string; email?: string; metadata?: Record<string, unknown> } | undefined,
): HostClineAccount | null {
	const info = auth?.metadata?.userInfo as
		| { subject?: unknown; email?: unknown; name?: unknown; clineUserId?: unknown }
		| undefined;
	const uid = text(info?.clineUserId) ?? text(info?.subject) ?? text(auth?.accountId) ?? "";
	const email = text(info?.email) ?? text(auth?.email);
	const displayName = text(info?.name);
	if (!uid && !email) {
		return null;
	}
	return { uid, ...(displayName ? { displayName } : {}), ...(email ? { email } : {}) };
}

/** Attach the web app origin the page expects on `UserInfo.appBaseUrl`. */
function withAppBaseUrl(account: HostClineAccount): HostClineAccount {
	return { ...account, appBaseUrl: getClineEnvironmentConfig().appBaseUrl };
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

