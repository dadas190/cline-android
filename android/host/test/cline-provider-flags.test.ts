/**
 * The Cline provider wind-down flags port — the phone's copy of the extension's
 * `ext-cline-provider-stage` mechanism.
 *
 * `core-feature-flags.ts` imports `@cline/core`, so like `mcp-core-runtime.test.ts` this suite
 * loads it through a computed specifier and skips itself where the SDK is not linked. The provider
 * is injected in every test: no network, no PostHog key, no writes outside the temp cache path.
 * Check the skip count when running — a green suite can be a skipped suite.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type StagePort = {
	getStage(): { stage?: string; announcement?: Record<string, string> } | undefined;
	refresh(): Promise<unknown>;
	setAccount?(account: { id?: string; email?: string }): void;
	checkGate(providerId?: string): { blocked: boolean; message?: string };
};

type FlagsModule = {
	createClineProviderFlags: (options?: Record<string, unknown>) => StagePort;
	withClineProviderStageFlag: (inner: unknown) => {
		getAllFlagsAndPayloads: (request: unknown) => Promise<unknown>;
	};
	EXT_CLINE_PROVIDER_STAGE_FLAG: string;
	clineProviderRemovedMessage: (stage?: unknown) => string;
	assertFlagsNonEmpty: (result: unknown) => void;
};

let flags: FlagsModule | null = null;
try {
	const moduleId = "../src/core-feature-flags";
	flags = (await import(moduleId)) as unknown as FlagsModule;
} catch {
	// No `@cline/core` link here — the port belongs to the core bundle, and this package builds without it.
	flags = null;
}

const suite = flags ? describe : describe.skip;
const FLAG = flags?.EXT_CLINE_PROVIDER_STAGE_FLAG ?? "ext-cline-provider-stage";

type CapturedRequest = {
	flagKeys?: readonly string[];
	context?: { distinctId?: string; userId?: string | null; email?: string | null; clientName?: string };
};

/** The injected provider: a queue of results (or errors), recording what each fetch asked for. */
function fakeProvider(results: Array<Record<string, unknown> | Error>) {
	const requests: CapturedRequest[] = [];
	let index = 0;
	return {
		enabled: true,
		getSettings: () => ({ enabled: true }),
		requests,
		async getAllFlagsAndPayloads(options: { flagKeys?: readonly string[]; context?: CapturedRequest["context"] }) {
			requests.push({ flagKeys: options.flagKeys, context: options.context });
			const next = results[Math.min(index, results.length - 1)] as Record<string, unknown> | Error | undefined;
			index += 1;
			if (next instanceof Error) {
				throw next;
			}
			return next;
		},
		async dispose() {},
	};
}

let dir = "";

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "cline-provider-flags-"));
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

function portFor(
	provider: unknown,
	cacheName: string,
	extra?: { cacheTtlMs?: number },
): StagePort {
	if (!flags) {
		throw new Error("flags module unavailable");
	}
	return flags.createClineProviderFlags({
		provider,
		distinctId: "device-1",
		cacheFilePath: join(dir, cacheName),
		...extra,
	}) as StagePort;
}

suite("createClineProviderFlags", () => {
	it("keeps full functionality with no key and no provider: the no-op port resolves no stage", async () => {
		if (!flags) {
			throw new Error("flags module unavailable");
		}
		// The desktop sidecar's no-key path: the SDK's no-op provider, no network, stage undefined —
		// which is exactly what a build without `TELEMETRY_SERVICE_API_KEY` baked in runs on.
		const port = flags.createClineProviderFlags({ distinctId: "device-1", cacheFilePath: join(dir, "noop.json") });
		expect(port.getStage()).toBeUndefined();
		expect(await port.refresh()).toBeUndefined();
		expect(port.checkGate("cline")).toEqual({ blocked: false });
		expect(port.checkGate("cline-pass")).toEqual({ blocked: false });
	});

	it("blocks Cline-managed providers — and only those — once the stage is removed", async () => {
		const port = portFor(fakeProvider([{ featureFlags: { [FLAG]: "removed" } }]), "removed.json");
		expect(await port.refresh()).toMatchObject({ stage: "removed" });
		const blocked = port.checkGate("cline");
		expect(blocked.blocked).toBe(true);
		expect(blocked.message).toBe(flags?.clineProviderRemovedMessage({ stage: "removed" }));
		expect(port.checkGate("cline-pass").blocked).toBe(true);
		expect(port.checkGate("openai").blocked).toBe(false);
		expect(port.checkGate("openai-compatible").blocked).toBe(false);
		expect(port.checkGate("anthropic").blocked).toBe(false);
		expect(port.checkGate(undefined).blocked).toBe(false);
	});

	it("does not block at the paused or warning stage", async () => {
		for (const stage of ["paused", "warning"]) {
			const port = portFor(fakeProvider([{ featureFlags: { [FLAG]: stage } }]), `${stage}.json`);
			expect(await port.refresh()).toMatchObject({ stage });
			expect(port.checkGate("cline")).toEqual({ blocked: false });
			expect(port.checkGate("cline-pass")).toEqual({ blocked: false });
		}
	});

	it("reads the variant, never the payload: a payload alone enables nothing", async () => {
		const payloadOnly = portFor(
			fakeProvider([{ featureFlagPayloads: { [FLAG]: { title: "x" } } }]),
			"payload-only.json",
		);
		await payloadOnly.refresh();
		expect(payloadOnly.getStage()).toBeUndefined();
		expect(payloadOnly.checkGate("cline")).toEqual({ blocked: false });

		const falseVariant = portFor(fakeProvider([{ featureFlags: { [FLAG]: false } }]), "false-variant.json");
		await falseVariant.refresh();
		expect(falseVariant.getStage()).toBeUndefined();
	});

	it("carries the announcement payload into the stage and the removed message", async () => {
		const port = portFor(
			fakeProvider([
				{
					featureFlags: { [FLAG]: "removed" },
					featureFlagPayloads: {
						[FLAG]: { title: "The Cline provider ended on January 15, 2027", supportUrl: "https://cline.bot/a" },
					},
				},
			]),
			"announcement.json",
		);
		const stage = (await port.refresh()) as { stage?: string; announcement?: Record<string, string> };
		expect(stage.announcement?.title).toBe("The Cline provider ended on January 15, 2027");
		expect(stage.announcement?.supportUrl).toBe("https://cline.bot/a");
		const blocked = port.checkGate("cline");
		expect(blocked.message).toBe(
			"The Cline provider ended on January 15, 2027. Choose another provider to continue. Your tasks and settings are not affected.",
		);
	});

	it("keeps the last known stage when a fetch throws", async () => {
		const provider = fakeProvider([
			{ featureFlags: { [FLAG]: "warning" } },
			new Error("network down"),
		]);
		// TTL 0 so the second refresh actually hits the provider: the assertion below must prove the
		// service's restore path, not its one-hour fetch throttle.
		const port = portFor(provider, "fetch-throws.json", { cacheTtlMs: 0 });
		expect(await port.refresh()).toMatchObject({ stage: "warning" });
		// The service restores the previous cache info before rethrowing, and the port swallows the
		// rejection into the snapshot — the host's state patch never fails on a network blip.
		expect(await port.refresh()).toMatchObject({ stage: "warning" });
		expect(port.checkGate("cline")).toEqual({ blocked: false });
	});

	it("treats an empty flag map as a failed fetch, not as the stage switching off", () => {
		// The wrapper the PostHog path uses: PostHog reports failures as `{}`, and caching that would
		// drop a known stage. Asserted on the exported decision so the injected-provider path (which
		// bypasses the wrapper) cannot hide it.
		if (!flags) {
			throw new Error("flags module unavailable");
		}
		expect(() => flags.assertFlagsNonEmpty({})).toThrow();
		expect(() => flags.assertFlagsNonEmpty(undefined)).toThrow();
		expect(() => flags.assertFlagsNonEmpty({ featureFlags: { [FLAG]: false } })).not.toThrow();
		expect(() => flags.assertFlagsNonEmpty({ featureFlags: { "ext-cline-pass": false } })).not.toThrow();
	});

	it("persists the stage across restarts through the cache file", async () => {
		const cacheName = "persistent.json";
		const first = portFor(fakeProvider([{ featureFlags: { [FLAG]: "removed" } }]), cacheName);
		await first.refresh();
		// A second "launch": the constructor hydrates from the cache before any fetch, so even a
		// provider that would fail leaves the last known stage in place.
		const second = portFor(fakeProvider([new Error("offline")]), cacheName);
		expect(second.getStage()).toMatchObject({ stage: "removed" });
		expect(second.checkGate("cline").blocked).toBe(true);
	});

	it("points the service at the account after sign-in, keeping the device id as fallback", async () => {
		const provider = fakeProvider([{ featureFlags: { [FLAG]: "warning" } }]);
		const port = portFor(provider, "account.json");
		await port.refresh();
		expect(provider.requests[0]?.context?.distinctId).toBe("device-1");
		port.setAccount?.({ id: "user-1", email: "user@example.com" });
		await port.refresh();
		const last = provider.requests[provider.requests.length - 1];
		expect(last?.context?.userId).toBe("user-1");
		expect(last?.context?.email).toBe("user@example.com");
		expect(last?.context?.distinctId).toBe("user-1");
		// Sign-out drops back to the device identity rather than fetching without one.
		port.setAccount?.({});
		await port.refresh();
		const signedOut = provider.requests[provider.requests.length - 1];
		expect(signedOut?.context?.userId).toBeNull();
		expect(signedOut?.context?.distinctId).toBe("device-1");
	});

	it("fetches the shared registry on every poll, which is what makes an empty answer mean failure", async () => {
		const provider = fakeProvider([{ featureFlags: { [FLAG]: "paused" } }]);
		const port = portFor(provider, "flag-keys.json");
		await port.refresh();
		const keys = provider.requests[0]?.flagKeys ?? [];
		// The service sends its own registry on every poll (it overwrites whatever the caller asked
		// for), so an empty response can only mean the fetch failed — the wrapper's throw then keeps
		// the last known flags instead of caching an empty result.
		expect(keys.length).toBeGreaterThan(1);
	});

	it("adds the extension's stage flag on top of whatever the service asks for", async () => {
		if (!flags) {
			throw new Error("flags module unavailable");
		}
		// The service's registry carries the desktop app's stage flag but not the extension's, so
		// the wrapper appends it at the layer the service cannot see through. This is the fetch the
		// device actually makes: registry keys plus `ext-cline-provider-stage`.
		const inner = fakeProvider([{ featureFlags: { [FLAG]: "paused" } }]);
		const wrapped = flags.withClineProviderStageFlag(inner);
		await wrapped.getAllFlagsAndPayloads({ flagKeys: ["ext-cline-pass"], context: { distinctId: "d" } });
		const keys = inner.requests[0]?.flagKeys ?? [];
		expect(keys).toContain("ext-cline-pass");
		expect(keys).toContain(FLAG);
		// An empty answer is a failed fetch, not the stage switching off: the wrapper throws so the
		// service keeps the last known flags.
		const emptyInner = fakeProvider([{}]);
		await expect(
			flags.withClineProviderStageFlag(emptyInner).getAllFlagsAndPayloads({ flagKeys: [] }),
		).rejects.toThrow(/no flags/);
	});

	it("builds the removed message from the built-in title when the payload carries none", () => {
		expect(flags?.clineProviderRemovedMessage(undefined)).toBe(
			"Cline credits and ClinePass ended on January 15, 2027. Choose another provider to continue. Your tasks and settings are not affected.",
		);
	});
});