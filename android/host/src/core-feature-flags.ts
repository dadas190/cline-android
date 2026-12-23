/**
 * The Cline provider wind-down for the Android host — the core bundle's half.
 *
 * Cline is retiring the Cline provider (credits and ClinePass end January 15, 2027), and the VS
 * Code extension drives that retirement from one multivariate PostHog flag:
 * `ext-cline-provider-stage` (variant paused | warning | removed, notice copy in the payload).
 * The extension resolves it in `FeatureFlagsService.getClineProviderStage()` and publishes
 * `clineProviderStage` on every state payload; the webview derives everything it shows from
 * `clineProviderCapabilities`. This module is the phone's copy of that mechanism — and deliberately
 * the desktop sidecar's mechanism (`apps/examples/desktop-app/sidecar/feature-flags.ts`): the SDK's
 * own `FeatureFlagsService` + `PostHogFeatureFlagsProvider`, a persistent last-known-good cache,
 * and `resolveClineProviderStage` from `@cline/shared`, the same code the extension's webview
 * consumes. The one Android-specific choice is the flag *name*: the extension's, not the desktop's
 * (`code-cline-provider-stage`), so a phone sees the same rollout the extension does.
 *
 * Bundled into `cline-core.cjs` through `core-entry.ts`. This file imports `@cline/core`, so it is
 * outside the default typecheck (see `tsconfig.json`'s exclude) and checked by
 * `bun run check:sdk-conformance` instead. The host bundle cannot import any of this (`@cline/*` is
 * external there), so the port types the host side consumes live in `agent/agent-client.ts` and
 * this module conforms to them structurally.
 *
 * Transport note: `posthog-node` is fetch-based end to end (its client routes every request through
 * `options.fetch`, falling back to the global), and boot.js replaces the isolate's `globalThis.fetch`
 * with the app's Kotlin HTTP bridge before this bundle loads — so the flag fetch rides the same
 * bridge every provider call rides. No `node:http` is involved, which matters because a libuv-bound
 * request would hang in Javet rather than fail.
 */

import { FeatureFlagsService, NoOpFeatureFlagsProvider, resolveCoreDistinctId } from "@cline/core";
import {
	buildClinePostHogClient,
	PostHogFeatureFlagsProvider,
} from "@cline/core/services/feature-flags/posthog";
import {
	clineProviderCapabilities,
	clineProviderStageTitle,
	resolveClineProviderStage,
	type BasicLogger,
	type ClineProviderStage,
	type FeatureFlagsAndPayloads,
	type FeatureFlagsContext,
	type IFeatureFlagsProvider,
} from "@cline/shared";
import { resolveClineDataDir } from "@cline/shared/storage";
import type { ClineProviderGateVerdict, ClineProviderStagePort } from "./agent/agent-client";

/**
 * The extension's stage flag, spelled exactly as
 * `apps/vscode/src/shared/services/feature-flags/feature-flags.ts` declares it. The desktop app
 * reads its own (`code-cline-provider-stage`); the phone mirrors the extension's so both Cline
 * clients see one rollout.
 */
export const EXT_CLINE_PROVIDER_STAGE_FLAG = "ext-cline-provider-stage";

/** End of every removed-provider message. Mirrors the extension's `CLINE_PROVIDER_REMOVED_GUIDANCE`. */
const CLINE_PROVIDER_REMOVED_GUIDANCE =
	"Choose another provider to continue. Your tasks and settings are not affected.";

/**
 * The chat row for a task blocked after removal, led by the PostHog title when one is set. Mirrors
 * the extension's `clineProviderRemovedMessage` (`apps/vscode/src/shared/cline-provider-stage.ts`).
 */
export function clineProviderRemovedMessage(stage?: ClineProviderStage): string {
	return `${clineProviderStageTitle("removed", stage)}. ${CLINE_PROVIDER_REMOVED_GUIDANCE}`;
}

/** Mirrors `apps/vscode/src/shared/utils/cline.ts` — the two ids the wind-down retires. */
function isClineManagedProvider(provider: string | undefined): boolean {
	return provider === "cline" || provider === "cline-pass";
}

export interface ClineProviderFlagsOptions {
	/**
	 * The PostHog project key. The bundle bakes `process.env.TELEMETRY_SERVICE_API_KEY` in at build
	 * time (the same secret the extension's CI injects — see `apps/vscode/esbuild.mjs`); pass it
	 * here explicitly in tests. Without a key the provider is the SDK's no-op and the stage resolves
	 * to undefined — full functionality, which is the desktop sidecar's no-key behavior.
	 */
	apiKey?: string;
	/** Where the last-known-good flags persist across launches. Defaults under the Cline data dir. */
	cacheFilePath?: string;
	/** Log sink; the SDK service logs its own fetch/cache errors through it. */
	logger?: { log?: (message: string) => void; error?: (message: string, meta?: unknown) => void };
	/** Test seam: replaces the PostHog/no-op provider outright. */
	provider?: IFeatureFlagsProvider;
	/** Overrides the device distinct id used to evaluate the flag. */
	distinctId?: string;
	/**
	 * Minimum interval between fetches (the SDK service's own throttle; default one hour). Tests
	 * pass 0 to make every `refresh()` hit the provider; production keeps the default, which is the
	 * same throttle the extension's flags service runs under.
	 */
	cacheTtlMs?: number;
}

/** The PostHog key baked into this bundle at build time, if the build carried one. */
function bakedPostHogApiKey(): string | undefined {
	// esbuild replaces the literal `process.env.TELEMETRY_SERVICE_API_KEY` with the baked secret
	// when the build carried one (see esbuild.mjs); without the define this is a runtime lookup
	// that reads undefined on device, which is the no-key path.
	if (typeof process === "undefined" || !process.env) {
		return undefined;
	}
	return process.env.TELEMETRY_SERVICE_API_KEY;
}

/** Adapts the boot.js log sink to the SDK's `BasicLogger` (debug no-ops: logcat is not a debug console). */
function sdkLogger(logger: ClineProviderFlagsOptions["logger"]): BasicLogger {
	return {
		debug: () => {},
		log: (message: string) => logger?.log?.(message),
		error: (message: string, metadata?: { error?: unknown }) => logger?.error?.(message, metadata),
	};
}

/** The same cache location rule the desktop sidecar uses, under the phone's Cline data dir. */
function resolveDefaultCacheFilePath(): string | undefined {
	try {
		return `${resolveClineDataDir()}/cache/feature-flags.cline-android.json`;
	} catch {
		// No data dir resolvable yet — memory-only cache, the state of a host with nowhere to write.
		return undefined;
	}
}

/**
 * Adds the extension's stage flag on top of whatever the flags service asks for, and turns an empty
 * answer into a throw.
 *
 * The SDK service overwrites `flagKeys` with its own shared registry — which carries the desktop
 * app's stage flag (`code-cline-provider-stage`) but not the extension's — so the phone appends
 * `ext-cline-provider-stage` here, the layer the service cannot see through. The throw is the
 * desktop sidecar's decision too: PostHog reports a failed fetch as empty flags rather than an
 * error and the SDK provider swallows its own exceptions into `{}`, so throwing is what makes the
 * service keep the last known flags instead of caching an empty result. (The request carries the
 * whole shared registry, so a genuinely empty answer means the fetch failed, not that the stage
 * flag is off for everyone — a flag switched off for everyone arrives as a response without its
 * key, which resolves to no stage, exactly as the extension reads it.)
 */
export function withClineProviderStageFlag(inner: IFeatureFlagsProvider): IFeatureFlagsProvider {
	return {
		enabled: inner.enabled,
		getSettings: () => inner.getSettings(),
		getAllFlagsAndPayloads: async (request): Promise<FeatureFlagsAndPayloads | undefined> => {
			const result = await inner.getAllFlagsAndPayloads({
				...request,
				flagKeys: [...(request.flagKeys ?? []), EXT_CLINE_PROVIDER_STAGE_FLAG],
			});
			assertFlagsNonEmpty(result);
			return result;
		},
		dispose: () => inner.dispose(),
	};
}

/**
 * The empty-fetch decision, exported so the test suite can pin it without a PostHog client.
 */
export function assertFlagsNonEmpty(result: FeatureFlagsAndPayloads | undefined): void {
	if (!Object.keys(result?.featureFlags ?? {}).length) {
		throw new Error("Feature flag fetch returned no flags");
	}
}

/** The PostHog-backed provider, wrapped so the extension's stage flag rides every fetch. */
function buildFlagsProvider(
	apiKey: string | undefined,
	logger: ClineProviderFlagsOptions["logger"],
): IFeatureFlagsProvider {
	if (!apiKey) {
		return new NoOpFeatureFlagsProvider();
	}
	return withClineProviderStageFlag(
		new PostHogFeatureFlagsProvider({
			client: buildClinePostHogClient(apiKey),
			config: { logger: sdkLogger(logger) },
		}),
	);
}

/**
 * Build the wind-down port the host publishes and gates with. Never throws for a missing key, an
 * unreachable PostHog, or an unwritable cache: every failure mode lands on "no stage known", which
 * is full functionality — the retirement must not be able to break the app by failing to load.
 */
export function createClineProviderFlags(
	options: ClineProviderFlagsOptions = {},
): ClineProviderStagePort {
	const apiKey = options.apiKey ?? bakedPostHogApiKey();
	const provider = options.provider ?? buildFlagsProvider(apiKey, options.logger);
	let deviceDistinctId: string | undefined;
	try {
		deviceDistinctId = options.distinctId ?? resolveCoreDistinctId();
	} catch {
		// The SDK probes the machine id and falls back to a persisted generated id; if even that
		// fails, the provider fetches without a distinct id and the stage stays undefined.
		deviceDistinctId = undefined;
	}
	const baseContext: FeatureFlagsContext = {
		clientName: "cline-android",
		...(deviceDistinctId ? { distinctId: deviceDistinctId } : {}),
	};
	const service = new FeatureFlagsService({
		provider,
		logger: sdkLogger(options.logger),
		cacheFilePath: options.cacheFilePath ?? resolveDefaultCacheFilePath(),
		...(options.cacheTtlMs !== undefined ? { cacheTtlMs: options.cacheTtlMs } : {}),
		context: baseContext,
	});

	const port: ClineProviderStagePort = {
		getStage() {
			// Read the variant separately, never `getFlagPayload` (which prefers the payload): a
			// JSON payload must never enable a false flag. The same read as the extension's
			// `getClineProviderStage()` and the desktop's `buildFeatureFlagsSnapshot`.
			const cached = service.getCacheSnapshot().flagsPayload;
			return resolveClineProviderStage(
				cached?.featureFlags?.[EXT_CLINE_PROVIDER_STAGE_FLAG],
				cached?.featureFlagPayloads?.[EXT_CLINE_PROVIDER_STAGE_FLAG],
			);
		},
		async refresh() {
			try {
				await service.poll();
			} catch {
				// The service already restored the last known flags and logged through the sink;
				// hand back what it holds rather than failing the caller's patch.
			}
			return port.getStage();
		},
		setAccount(account) {
			// The extension re-polls on login (`FeatureFlagsService.poll(userId)`); the desktop
			// sidecar does the same through `setContext`. The device id stays the fallback so a
			// sign-out still fetches — and the SDK service keeps the anonymous flags until the
			// account's own arrive.
			const id = account.id?.trim() || undefined;
			service.setContext({
				...baseContext,
				distinctId: id ?? deviceDistinctId,
				userId: id ?? null,
				email: account.email?.trim() || undefined,
			});
		},
		checkGate(providerId?: string): ClineProviderGateVerdict {
			const stage = port.getStage() as ClineProviderStage | undefined;
			if (!clineProviderCapabilities(stage).canUseClineProvider && isClineManagedProvider(providerId)) {
				return { blocked: true, message: clineProviderRemovedMessage(stage) };
			}
			return { blocked: false };
		},
	};
	return port;
}