/**
 * `ModelsService` over the bridge: what the provider settings panel reads, how its writes land, and how a model
 * listing comes back from the configured endpoint.
 *
 * The store here is an in-memory stand-in for provider.json that merges patches exactly like the app does
 * (`mergeProviderSelection`), so these tests also pin the rule that matters most: editing one field must not lose the
 * credential stored under another.
 */

import { describe, expect, it } from "bun:test";
import { mergeProviderSelection, type HostProviderSelection } from "../src/agent/provider-config";
import { registerBootServices } from "../src/rpc/boot-services";
import {
	modelIdsFromOllamaTags,
	modelIdsFromOpenAiPayload,
	providerConfigResponse,
	providerListingResponse,
	type HostClineRecommendedModels,
	type HostProviderListing,
	type HostProviderModels,
	type HostStoredAuth,
	sameProvider,
} from "../src/rpc/services/models-service";
import type { HostOutbound } from "../src/protocol";
import { RpcRouter } from "../src/rpc/router";

interface Harness {
	router: RpcRouter;
	frames: HostOutbound[];
	stored(): HostProviderSelection | undefined;
	requests: string[];
}

function setup(options: {
	selection?: HostProviderSelection;
	response?: { ok?: boolean; status?: number; payload?: unknown };
	withFetch?: boolean;
	/** The core bundle's catalog bridge (`resolveProviderModelCatalog`). */
	catalog?: (providerId: string, options?: { forceRefresh?: boolean }) => Promise<HostProviderModels>;
	/** The core bundle's curated lists (`clineRecommendedModels`). */
	recommended?: () => Promise<HostClineRecommendedModels>;
	/** The core bundle's stored-credential probe (`storedProviderAuth`). */
	storedAuth?: (providerId: string) => HostStoredAuth;
}): Harness {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	let current = options.selection;
	const requests: string[] = [];
	registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
		...(options.catalog ? { providerModels: options.catalog } : {}),
		...(options.recommended ? { clineRecommendedModels: options.recommended } : {}),
		...(options.storedAuth ? { storedProviderAuth: options.storedAuth } : {}),
		providerSettings: {
			save: (patch) => {
				const merged = mergeProviderSelection(current, patch);
				if (!merged) {
					return undefined;
				}
				current = merged;
				return { configured: true, providerId: merged.providerId };
			},
			current: () => current,
			...(options.withFetch === false
				? {}
				: {
						fetch: async (url: unknown) => {
							requests.push(String(url));
							return {
								ok: options.response?.ok ?? true,
								status: options.response?.status ?? 200,
								json: async () => options.response?.payload,
								text: async () => JSON.stringify(options.response?.payload ?? ""),
							};
						},
					}),
		},
	});
	return { router, frames, stored: () => current, requests };
}

function call(router: RpcRouter, method: string, message: unknown = {}, requestId = "u-1"): Promise<void> {
	return router.handle({
		type: "grpc_request",
		grpc_request: {
			service: "ModelsService",
			method,
			message,
			request_id: requestId,
			is_streaming: false,
		},
	});
}

function reply(frames: HostOutbound[], requestId = "u-1"): any {
	return frames.find((frame) => frame.grpc_response.request_id === requestId)?.grpc_response;
}

const configured: HostProviderSelection = {
	providerId: "openai-compatible",
	modelId: "qwen3-32b",
	apiKey: "sk-secret-value",
	baseUrl: "http://10.0.2.2:8000/v1",
	contextWindow: 32768,
	maxOutputTokens: 2048,
};

describe("ModelsService.readProviderConfig", () => {
	it("answers the configured endpoint with a key length, never the key", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "readProviderConfig", { value: "openai-compatible" });

		const config = reply(frames).message;
		expect(config.baseUrl).toBe("http://10.0.2.2:8000/v1");
		expect(config.apiKeyLength).toBe("sk-secret-value".length);
		expect(JSON.stringify(config)).not.toContain("sk-secret-value");
		expect(config.actSelection.modelId).toBe("qwen3-32b");
		expect(config.contextWindow).toBe(32768);
	});

	it("answers the webview's spelling of the same provider", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "readProviderConfig", { value: "openai" });

		expect(reply(frames).message.baseUrl).toBe("http://10.0.2.2:8000/v1");
	});

	it("shows a different provider as unset rather than another provider's endpoint", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "readProviderConfig", { value: "anthropic" });

		const config = reply(frames).message;
		expect(config.baseUrl).toBeUndefined();
		expect(config.apiKeyLength).toBe(0);
	});

	it("answers an unconfigured device with empty fields instead of failing", async () => {
		const { router, frames } = setup({ selection: undefined });

		await call(router, "readProviderConfig", { value: "openai" });

		expect(reply(frames).error).toBeUndefined();
		expect(reply(frames).message.apiKeyLength).toBe(0);
	});

	it("reports the same provider for both spellings of an OpenAI-compatible endpoint", () => {
		expect(sameProvider("openai-compatible", "openai")).toBe(true);
		expect(sameProvider("openai", "openai-compatible")).toBe(true);
		expect(sameProvider("anthropic", "openai")).toBe(false);
		expect(sameProvider(undefined, "openai")).toBe(false);
	});

	it("maps no selection to an empty config with the requested id echoed", () => {
		expect(providerConfigResponse(undefined, "ollama")).toEqual({
			providerId: "ollama",
			apiKeyLength: 0,
			hasAccessToken: false,
			hasRefreshToken: false,
		});
	});
});

describe("ModelsService.writeProviderConfig / commitModelSelection", () => {
	it("saves a base URL edit, keeps the stored key, and returns the new config", async () => {
		const { router, frames, stored } = setup({ selection: configured });

		await call(router, "writeProviderConfig", {
			providerId: "openai-compatible",
			patch: { baseUrl: "http://192.168.1.20:8000/v1" },
		});

		expect(stored()?.baseUrl).toBe("http://192.168.1.20:8000/v1");
		expect(stored()?.apiKey).toBe("sk-secret-value");
		expect(stored()?.modelId).toBe("qwen3-32b");
		expect(reply(frames).message.baseUrl).toBe("http://192.168.1.20:8000/v1");
	});

	it("stores a key typed into the panel", async () => {
		const { router, stored } = setup({ selection: configured });

		await call(router, "writeProviderConfig", {
			providerId: "openai-compatible",
			patch: { apiKey: "sk-rotated" },
		});

		expect(stored()?.apiKey).toBe("sk-rotated");
	});

	it("clears headers when the panel removed all of them", async () => {
		const { router, stored } = setup({
			selection: { ...configured, headers: { "X-Tenant": "acme" } },
		});

		await call(router, "writeProviderConfig", {
			providerId: "openai-compatible",
			patch: { clearHeaders: true },
		});

		expect(stored()?.headers).toBeUndefined();
	});

	it("keeps a declared context window when the write only touched the key", async () => {
		const { router, stored } = setup({ selection: configured });

		await call(router, "writeProviderConfig", { providerId: "openai-compatible", patch: { apiKey: "sk-rotated" } });

		expect(stored()?.contextWindow).toBe(32768);
	});

	it("clears the context window when the panel sends zero, which means unset on the wire", async () => {
		const { router, stored } = setup({ selection: configured });

		await call(router, "writeProviderConfig", { providerId: "openai-compatible", patch: { contextWindow: 0 } });

		expect(stored()?.contextWindow).toBeUndefined();
	});

	it("errors instead of reporting a save that would leave no model", async () => {
		const { router, frames } = setup({ selection: undefined });

		await call(router, "writeProviderConfig", {
			providerId: "openai-compatible",
			patch: { baseUrl: "http://x/v1" },
		});

		expect(reply(frames).error).toContain("not saved");
	});

	it("publishes the new model into the state snapshot on commitModelSelection", async () => {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		let current = configured;
		const bridge = registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			providerSettings: {
				save: (patch) => {
					const merged = mergeProviderSelection(current, patch);
					if (!merged) {
						return undefined;
					}
					current = merged;
					return { configured: true, providerId: merged.providerId };
				},
				current: () => current,
			},
		});

		await call(router, "commitModelSelection", {
			providerId: "openai-compatible",
			mode: "act",
			modelId: "qwen3-14b",
			overrides: { contextWindow: 16384, maxTokens: 512 },
		});

		expect(reply(frames).error).toBeUndefined();
		const published = JSON.parse(bridge.store.snapshotJson()).apiConfiguration;
		expect(published.actModeApiModelId).toBe("qwen3-14b");
		expect(published.modelMaxContextTokens).toBe(16384);
	});

	it("refuses a commit with no model id", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "commitModelSelection", {
			providerId: "openai-compatible",
			mode: "act",
		});

		expect(reply(frames).error).toContain("are both required");
	});
});

describe("ModelsService model listing", () => {
	it("lists models from the configured endpoint with its credential", async () => {
		const { router, frames, requests } = setup({
			selection: configured,
			response: {
				payload: {
					data: [{ id: "qwen3-32b" }, { id: "llama-3.3-70b" }, { id: "qwen3-32b" }],
				},
			},
		});

		await call(router, "refreshOpenAiModels", {});

		expect(requests[0]).toBe("http://10.0.2.2:8000/v1/models");
		expect(reply(frames).message.values).toEqual(["qwen3-32b", "llama-3.3-70b"]);
	});

	it("uses the base URL being edited, so a new endpoint can be probed before it is saved", async () => {
		const { router, requests } = setup({
			selection: configured,
			response: { payload: { data: [{ id: "m1" }] } },
		});

		await call(router, "refreshOpenAiModels", {
			baseUrl: "http://127.0.0.1:9000/v1/",
		});

		expect(requests[0]).toBe("http://127.0.0.1:9000/v1/models");
	});

	it("says what failed instead of returning an empty list", async () => {
		const { router, frames } = setup({
			selection: configured,
			response: { ok: false, status: 401 },
		});

		await call(router, "refreshOpenAiModels", {});

		expect(reply(frames).error).toContain("401");
		expect(reply(frames).error).toContain("base URL and API key");
	});

	it("explains when there is no transport rather than pretending the endpoint is empty", async () => {
		const { router, frames } = setup({
			selection: configured,
			withFetch: false,
		});

		await call(router, "refreshOpenAiModels", {});

		expect(reply(frames).error).toContain("no HTTP bridge");
	});

	it("returns an empty list when nothing is configured and no URL was given", async () => {
		const { router, frames } = setup({ selection: undefined });

		await call(router, "refreshOpenAiModels", {});

		expect(reply(frames).error).toBeUndefined();
		expect(reply(frames).message.values).toEqual([]);
	});

	it("rejects a malformed base URL with a readable message", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "refreshOpenAiModels", { baseUrl: "not a url" });

		expect(reply(frames).error).toContain("not a valid base URL");
	});

	it("reads Ollama tags sorted and without a credential", async () => {
		const { router, frames, requests } = setup({
			selection: {
				...configured,
				providerId: "ollama",
				baseUrl: "http://192.168.1.9:11434",
			},
			response: {
				payload: {
					models: [{ name: "phi3:mini" }, { name: "llama3.1:latest" }],
				},
			},
		});

		await call(router, "getOllamaModels", { value: "" });

		expect(requests[0]).toBe("http://192.168.1.9:11434/api/tags");
		expect(reply(frames).message.values).toEqual(["llama3.1:latest", "phi3:mini"]);
	});

	it("parses both listing shapes and drops blanks", () => {
		expect(
			modelIdsFromOpenAiPayload({
				data: [{ id: "a" }, { name: "b" }, { id: "  " }, null],
			}),
		).toEqual(["a", "b"]);
		expect(modelIdsFromOpenAiPayload(["a", "b"])).toEqual(["a", "b"]);
		expect(modelIdsFromOpenAiPayload(null)).toEqual([]);
		expect(modelIdsFromOllamaTags({ models: [{ name: "z" }, { name: "a" }] })).toEqual(["a", "z"]);
	});
});

describe("ModelsService.resolveModelInfo", () => {
	it("reports the declared budgets for the configured model", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "resolveModelInfo", {
			providerId: "openai",
			modelId: "qwen3-32b",
		});

		const response = reply(frames).message;
		expect(response.source).toBe("config");
		expect(response.modelInfo.contextWindow).toBe(32768);
		expect(response.modelInfo.maxTokens).toBe(2048);
	});

	it("says unknown for a model it has nothing to say about", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "resolveModelInfo", {
			providerId: "openai",
			modelId: "some-other-model",
		});

		expect(reply(frames).message.source).toBe("unknown");
	});
});
/**
 * The provider picker's whole list rides on `listProviders`: an empty answer shows "no providers", and no answer at all
 * (the "No handler" error frame this RPC used to produce) leaves the dropdown looking like a broken control.
 */
describe("ModelsService/listProviders", () => {
	function setupListings(listProviders?: () => Promise<readonly HostProviderListing[]>): Harness {
		const frames: HostOutbound[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
			...(listProviders ? { providerListings: listProviders } : {}),
		});
		return { router, frames, stored: () => undefined, requests: [] };
	}

	it("lists the providers the registry reports", async () => {
		const { router, frames } = setupListings(async () => [
			{ id: "anthropic", name: "Anthropic", defaultModelId: "claude-sonnet-4-5", protocol: "anthropic" },
			{ id: "openai-compatible", name: "OpenAI Compatible", allowsCustomModelIds: true, usageCostDisplay: "show" },
		]);

		await call(router, "listProviders", {});

		const providers = reply(frames).message.providers;
		expect(providers.map((provider: { id: string }) => provider.id)).toEqual(["anthropic", "openai-compatible"]);
		expect(providers[0].name).toBe("Anthropic");
		expect(providers[0].defaultModelId).toBe("claude-sonnet-4-5");
		expect(providers[0].protocol).toBe("anthropic");
	});

	it("names a nameless row by its id and drops a row with no id", async () => {
		const { router, frames } = setupListings(async () => [
			{ id: "ollama", name: "   " },
			{ id: "  ", name: "Nameless" },
		]);

		await call(router, "listProviders", {});

		expect(reply(frames).message.providers).toEqual([
			{ id: "ollama", name: "ollama", allowsCustomModelIds: true, usageCostDisplay: "show" },
		]);
	});

	it("answers an empty list instead of an error when no core bundle is attached", async () => {
		const { router, frames } = setupListings();

		await call(router, "listProviders", {});

		expect(reply(frames).error).toBeUndefined();
		expect(reply(frames).message.providers).toEqual([]);
	});

	it("answers an empty list instead of an error when the registry throws", async () => {
		const { router, frames } = setupListings(async () => {
			throw new Error("registry unavailable");
		});

		await call(router, "listProviders", {});

		expect(reply(frames).error).toBeUndefined();
		expect(reply(frames).message.providers).toEqual([]);
	});

	it("drops a provider id the page cannot select", () => {
		expect(providerListingResponse([{ id: "", name: "Nope" }, { id: " x ", name: "X" }]).providers).toEqual([
			{ id: "x", name: "X", allowsCustomModelIds: true, usageCostDisplay: "show" },
		]);
	});
});

/**
 * `resolveProviderModels` — the pickers' data source (`useProviderModels`).
 *
 * A dropdown can live with an empty list; ClinePass's panel cannot: it renders one card per catalog entry with manual
 * entry switched off, so before the core bundle supplied a catalog there was nothing to select and no way to learn a
 * model id (`cline-pass/kimi-k3.1-pro` is not guessable). A failure answers `ok: false` with the reason rather than
 * rejecting, because an error frame only reaches logcat while the page can show "couldn't load models" and retry.
 */
describe("ModelsService.resolveProviderModels", () => {
	it("answers not-ok when no catalog bridge is attached", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "resolveProviderModels", { providerId: "cline-pass" }, "r-1");

		expect(reply(frames, "r-1").message.ok).toBe(false);
		expect(reply(frames, "r-1").error).toBeUndefined();
	});

	it("returns the catalog rows and its default model", async () => {
		const asked: string[] = [];
		const catalog: HostProviderModels = {
			models: {
				"cline-pass/kimi-k3.1-pro": { name: "Kimi K3.1 Pro", contextWindow: 200_000, maxTokens: 8192, inputPrice: 0 },
				"text-embed-x": { name: "Embeddings" },
			},
			defaultModelId: "cline-pass/kimi-k3.1-pro",
			source: "catalog",
		};
		const { router, frames } = setup({
			catalog: async (providerId) => {
				asked.push(providerId);
				return catalog;
			},
		});

		await call(router, "resolveProviderModels", { providerId: "cline-pass", requestId: "r-1" }, "r-1");

		const message = reply(frames, "r-1").message;
		expect(asked).toEqual(["cline-pass"]);
		expect(message.ok).toBe(true);
		expect(message.requestId).toBe("r-1");
		expect(message.defaultModelId).toBe("cline-pass/kimi-k3.1-pro");
		expect(message.models["cline-pass/kimi-k3.1-pro"]).toEqual({
			name: "Kimi K3.1 Pro",
			contextWindow: 200_000,
			maxTokens: 8192,
			inputPrice: 0,
		});
	});

	it("drops a row whose numbers are not usable rather than feeding the page a NaN budget", async () => {
		const { router, frames } = setup({
			catalog: async () => ({
				models: { "broken/model": { name: "Broken", contextWindow: Number.NaN, maxTokens: -1, outputPrice: 0 } },
			}),
		});

		await call(router, "resolveProviderModels", { providerId: "openai-compatible" }, "r-2");

		// `outputPrice: 0` survives — zero is a real price; the broken token counts do not.
		expect(reply(frames, "r-2").message.models["broken/model"]).toEqual({ name: "Broken", outputPrice: 0 });
	});

	it("reports a catalog failure as ok:false with the reason, not an error frame", async () => {
		const { router, frames } = setup({
			catalog: async () => {
				throw new Error("catalog endpoint returned 503");
			},
		});

		await call(router, "resolveProviderModels", { providerId: "cline-pass" }, "r-3");

		const response = reply(frames, "r-3");
		expect(response.error).toBeUndefined();
		expect(response.message.ok).toBe(false);
		expect(response.message.error.message).toContain("503");
	});

	it("refuses a request that names no provider", async () => {
		const { router, frames } = setup({ catalog: async () => ({ models: {} }) });

		await call(router, "resolveProviderModels", {}, "r-4");

		expect(reply(frames, "r-4").error).toBeDefined();
	});
});


/** The curated lists behind the Cline / ClinePass featured cards. */
describe("ModelsService.refreshClineRecommendedModelsRpc", () => {
	it("passes the curated rows through under the proto's field names", async () => {
		const payload: HostClineRecommendedModels = {
			recommended: [{ id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5" }],
			free: [{ id: "free-model", name: "Free Model", description: "try me" }],
			clinePass: [{ id: "cline-pass/kimi-k3.1-pro", name: "Kimi K3.1 Pro" }],
		};
		const { router, frames } = setup({ recommended: async () => payload });

		await call(router, "refreshClineRecommendedModelsRpc", {}, "r-5");

		const message = reply(frames, "r-5").message;
		expect(message.clinePass).toEqual([{ id: "cline-pass/kimi-k3.1-pro", name: "Kimi K3.1 Pro" }]);
		expect(message.free).toEqual([{ id: "free-model", name: "Free Model", description: "try me" }]);
	});

	it("answers empty lists when the feed fails, so the cards fall back instead of erroring", async () => {
		const { router, frames } = setup({
			recommended: async () => {
				throw new Error("feed unreachable");
			},
		});

		await call(router, "refreshClineRecommendedModelsRpc", {}, "r-6");

		expect(reply(frames, "r-6").error).toBeUndefined();
		expect(reply(frames, "r-6").message.clinePass).toEqual([]);
	});
});

/**
 * `hasAccessToken` — the field an account-backed provider's panel is built off.
 *
 * The Cline token lives in the SDK's `providers.json`, not in this host's file, so a config response that hard-codes
 * `false` tells a signed-in device it is signed out: the ClinePass panel swaps its account card for a sign-in prompt.
 */
describe("ModelsService.readProviderConfig and stored credentials", () => {
	const signedIn: HostStoredAuth = { accessToken: true, refreshToken: true, accountId: "org_acct_123" };

	it("reports the account token for a provider with nothing configured yet", async () => {
		const { router, frames } = setup({ storedAuth: (providerId) => (providerId === "cline-pass" ? signedIn : {}) });

		await call(router, "readProviderConfig", { value: "cline-pass" }, "r-7");

		const message = reply(frames, "r-7").message;
		expect(message.hasAccessToken).toBe(true);
		expect(message.accountId).toBe("org_acct_123");
		// Presence only: the token itself never crosses the bridge.
		expect(message.accessToken).toBeUndefined();
		expect(message.refreshToken).toBeUndefined();
	});

	it("still reports it beside a configured provider", async () => {
		const { router, frames } = setup({ selection: configured, storedAuth: () => signedIn });

		await call(router, "readProviderConfig", { value: "openai-compatible" }, "r-8");

		expect(reply(frames, "r-8").message.hasAccessToken).toBe(true);
	});

	it("says signed out when nothing holds a token", async () => {
		const { router, frames } = setup({ selection: configured });

		await call(router, "readProviderConfig", { value: "cline-pass" }, "r-9");

		expect(reply(frames, "r-9").message.hasAccessToken).toBe(false);
	});
});


