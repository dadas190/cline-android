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
	type HostProviderListing,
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
}): Harness {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	let current = options.selection;
	const requests: string[] = [];
	registerBootServices(router, { platform: "android" }, { warn: () => {} }, {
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

