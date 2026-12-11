/**
 * Per-provider settings in `provider.json`: what a save keeps, and what it must never carry across.
 *
 * The behavior these pin was found on a device. Selecting ClinePass stored the *previous* provider's endpoint and key:
 *
 *   [host-bridge] provider settings saved: {"providerId":"cline-pass","modelId":"unsloth/Qwen3.8-Flash-Next-GGUF",
 *     "baseUrl":"https://ai.kokot.wtf/v1","credential":"provided"}
 *
 * so every "ClinePass" request went back out to the user's own llama server — and because a typed key makes the runtime
 * skip its own credential lookup (`local-runtime-host.applyInitialOAuthCredentials`), the signed-in account's token was
 * never tried. A provider switch therefore starts from that provider's own stored settings, and the one being left
 * behind is parked in `profiles` so switching back restores it.
 */

import { describe, expect, it } from "bun:test";
import {
	applyProviderPatch,
	parseProviderFile,
	providerConfigKey,
	sameProvider,
	serializeProviderFile,
	type HostProviderFile,
} from "../src/agent/provider-config";

/** A defaults table like the one boot.js builds from `listProviderListings()`. */
const defaults = (map: Record<string, string>) => ({ defaultModelIdFor: (providerId: string) => map[providerId] });

const LLAMA_FILE: HostProviderFile = {
	active: {
		providerId: "openai-compatible",
		modelId: "unsloth/Qwen3.8-Flash-Next-GGUF",
		apiKey: "sk-local-secret",
		baseUrl: "https://llm.example/v1",
	},
	profiles: {},
};

describe("parseProviderFile", () => {
	it("reads a file written before profiles existed", () => {
		const file = parseProviderFile({
			providerId: "openai-compatible",
			modelId: "model-a",
			apiKey: "sk-local",
			baseUrl: "https://llm.example/v1",
		});
		expect(file.active).toEqual({
			providerId: "openai-compatible",
			modelId: "model-a",
			apiKey: "sk-local",
			baseUrl: "https://llm.example/v1",
		});
		expect(file.profiles).toEqual({});
	});

	it("keeps the settings of providers that are not active", () => {
		const file = parseProviderFile({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
			profiles: { "openai-compatible": { modelId: "model-a", baseUrl: "https://llm.example/v1" } },
		});
		expect(file.active?.providerId).toBe("anthropic");
		// Profiles are keyed by `providerConfigKey`, so a stored `openai-compatible` entry lives under its family key.
		expect(file.profiles["openai"]).toEqual({ modelId: "model-a", baseUrl: "https://llm.example/v1" });
	});

	it("treats an unusable file as nothing configured rather than throwing", () => {
		expect(parseProviderFile(null).active).toBeUndefined();
		expect(parseProviderFile("{ half written").active).toBeUndefined();
		expect(parseProviderFile({ providerId: "anthropic" }).active).toBeUndefined();
		// A profile with no model, key or endpoint says nothing, so it is not kept.
		expect(parseProviderFile({ profiles: { groq: {} } }).profiles).toEqual({});
	});
});

describe("applyProviderPatch", () => {
	it("switching providers carries no key, endpoint, or model across", () => {
		const next = applyProviderPatch(
			LLAMA_FILE,
			{ providerId: "cline-pass" },
			defaults({ "cline-pass": "cline-pass/kimi-k3.1-pro" }),
		);
		expect(next?.active).toEqual({ providerId: "cline-pass", modelId: "cline-pass/kimi-k3.1-pro" });
	});

	it("drops what the settings page echoes back from the provider being left", () => {
		// The reused `ApiOptions` saves the whole `ApiConfiguration`, and `apiKey` / `actModeApiModelId` are not owned by
		// any provider — they hold whoever was last active. Verified on device: tapping ClinePass while OpenAI Compatible
		// held `mock/model-1` stored that model id (and that key) onto ClinePass, whose catalog has neither. The account
		// token the runtime would have used was then never tried, because a set `apiKey` short-circuits its lookup.
		const echoed = {
			providerId: "cline-pass",
			modelId: "unsloth/Qwen3.8-Flash-Next-GGUF",
			apiKey: "sk-local-secret",
			baseUrl: "https://llm.example/v1",
		};
		const next = applyProviderPatch(
			LLAMA_FILE,
			echoed,
			defaults({ "cline-pass": "cline-pass/kimi-k3.1-pro" }),
		);
		expect(next?.active).toEqual({ providerId: "cline-pass", modelId: "cline-pass/kimi-k3.1-pro" });
	});

	it("keeps a value genuinely typed for the provider being switched to", () => {
		const next = applyProviderPatch(
			LLAMA_FILE,
			{ providerId: "cline-pass", apiKey: "ck-new-key", modelId: "cline-pass/kimi-k3.1-pro" },
			defaults({}),
		);
		expect(next?.active).toEqual({
			providerId: "cline-pass",
			modelId: "cline-pass/kimi-k3.1-pro",
			apiKey: "ck-new-key",
		});
	});

	it("keeps a reasoning pick made in the same save that switches providers", () => {
		// `writeProviderConfig` is the only writer of reasoning and its patch comes from the target's own screen, so a
		// level identical to the outgoing provider's is still the new pick. Dropping it as an echo lost the selection
		// and left the panel showing Default.
		const away = applyProviderPatch(
			LLAMA_FILE,
			{ providerId: "groq", thinking: true, reasoningEffort: "xhigh" },
			defaults({ groq: "llama-3.3-70b" }),
		)!;
		expect(away.active?.reasoningEffort).toBe("xhigh");

		const back = applyProviderPatch(
			away,
			{ providerId: "openai-compatible", thinking: true, reasoningEffort: "xhigh" },
			defaults({}),
		);
		expect(back?.active).toEqual({
			providerId: "openai-compatible",
			modelId: "unsloth/Qwen3.8-Flash-Next-GGUF",
			apiKey: "sk-local-secret",
			baseUrl: "https://llm.example/v1",
			thinking: true,
			reasoningEffort: "xhigh",
		});
		// The provider being left keeps its own reasoning for when the user switches back.
		expect(back?.profiles["groq"]).toEqual({ modelId: "llama-3.3-70b", thinking: true, reasoningEffort: "xhigh" });
	});

	it("restores a parked profile instead of the echoed settings of the provider being left", () => {
		const away = applyProviderPatch(
			LLAMA_FILE,
			{ providerId: "anthropic", apiKey: "sk-ant-1", modelId: "claude-sonnet-4-5" },
			defaults({}),
		)!;
		// Switching back arrives with Anthropic's key and model in the generic fields; neither belongs to the llama setup,
		// which still has its own stored config waiting in `profiles`.
		const back = applyProviderPatch(
			away,
			{ providerId: "openai-compatible", apiKey: "sk-ant-1", modelId: "claude-sonnet-4-5" },
			defaults({}),
		)!;
		expect(back.active).toEqual(LLAMA_FILE.active);
	});

	it("parks the provider being left so switching back restores it", () => {
		const away = applyProviderPatch(LLAMA_FILE, { providerId: "groq" }, defaults({ groq: "llama-3.3-70b" }));
		expect(away?.profiles["openai"]).toEqual({
			modelId: "unsloth/Qwen3.8-Flash-Next-GGUF",
			apiKey: "sk-local-secret",
			baseUrl: "https://llm.example/v1",
		});
		const back = applyProviderPatch(away!, { providerId: "openai-compatible" }, defaults({}));
		expect(back?.active).toEqual({
			providerId: "openai-compatible",
			modelId: "unsloth/Qwen3.8-Flash-Next-GGUF",
			apiKey: "sk-local-secret",
			baseUrl: "https://llm.example/v1",
		});
		// The active provider lives at the top level only; a second copy would be free to drift.
		expect(back?.profiles["openai"]).toBeUndefined();
	});

	it("applies an edit within the active provider without disturbing anything else", () => {
		const next = applyProviderPatch(LLAMA_FILE, { apiKey: "sk-rotated" }, defaults({}));
		expect(next?.active).toEqual({ ...LLAMA_FILE.active!, apiKey: "sk-rotated" });
	});

	it("honours an explicit clear of headers", () => {
		const withHeaders: HostProviderFile = {
			active: { ...LLAMA_FILE.active!, headers: { "X-Tenant": "acme" } },
			profiles: {},
		};
		expect(applyProviderPatch(withHeaders, { headers: undefined }, defaults({}))?.active?.headers).toBeUndefined();
	});

	it("refuses a switch it cannot give a model, rather than storing an unusable selection", () => {
		expect(applyProviderPatch(LLAMA_FILE, { providerId: "cline-pass" }, defaults({}))).toBeUndefined();
		// The old file is what the caller keeps, so nothing was lost by refusing.
		expect(LLAMA_FILE.active?.providerId).toBe("openai-compatible");
	});

	it("treats openai-compatible and openai as one entry, storing the id the registry knows", () => {
		// The page folds `openai-compatible` onto the legacy `openai` spelling (`useNormalizedApiConfiguration`), so a
		// save under either name has to find the same stored endpoint — and it has to store an id the SDK actually has.
		const renamed = applyProviderPatch(LLAMA_FILE, { providerId: "openai" }, defaults({}));
		expect(renamed?.active).toEqual(LLAMA_FILE.active);
		expect(renamed?.profiles).toEqual({});
	});

	it("refuses when nothing names a provider at all", () => {
		expect(applyProviderPatch({ profiles: {} }, { modelId: "x" }, defaults({}))).toBeUndefined();
	});
});



describe("serializeProviderFile", () => {
	it("keeps the active selection's fields at the top level, so older readers still find them", () => {
		const written = serializeProviderFile(LLAMA_FILE);
		expect(written.providerId).toBe("openai-compatible");
		expect(written.apiKey).toBe("sk-local-secret");
		expect(written.profiles).toBeUndefined();
	});

	it("round-trips a file with profiles through JSON", () => {
		const away = applyProviderPatch(LLAMA_FILE, { providerId: "anthropic" }, defaults({ anthropic: "claude-sonnet-4-5" }));
		const round = parseProviderFile(JSON.parse(JSON.stringify(serializeProviderFile(away!))));
		expect(round.active).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-4-5" });
		expect(round.profiles["openai"]?.apiKey).toBe("sk-local-secret");
	});
});

describe("providerConfigKey / sameProvider", () => {
	it("folds the spellings that mean one endpoint family", () => {
		expect(sameProvider("openai-compatible", "openai")).toBe(true);
		expect(sameProvider("LMStudio", "lm-studio")).toBe(true);
		expect(sameProvider("anthropic", "openai")).toBe(false);
		// ClinePass and Usage-Billing share an account but not a model catalog, so they stay separate entries.
		expect(sameProvider("cline-pass", "cline")).toBe(false);
	});

	it("preserves the registry's spelling for providers with no family", () => {
		expect(providerConfigKey(" nousResearch ")).toBe("nousResearch");
	});
});
