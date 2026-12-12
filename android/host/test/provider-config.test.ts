/**
 * Tests for the per-turn provider config: how a model selection is read off disk and what `start()`
 * receives because of it.
 *
 * These matter because the failure mode without them is silent — an empty session config reaches the
 * SDK, which fails somewhere inside model construction with an error that says nothing about the
 * missing settings the user could actually fix.
 */

import { describe, expect, it } from "bun:test";
import {
	apiConfigurationForWebview,
	buildTurnConfig,
	MissingProviderError,
	mergeProviderSelection,
	parseProviderFile,
	parseProviderSelection,
	selectionFromApiConfigurationPatch,
	providerStatus,
	serializeProviderFile,
	type HostProviderSelection,
} from "../src/agent/provider-config";

const SELECTION: HostProviderSelection = {
	providerId: "openai-compatible",
	modelId: "unsloth/Qwen3.8-Flash-Next-GGUF",
	apiKey: "sk-test-1234567890",
	baseUrl: "https://llm.example/v1",
};

describe("parseProviderSelection", () => {
	it("reads the flat form the app writes", () => {
		expect(
			parseProviderSelection({
				providerId: " openai-compatible ",
				modelId: " model-a ",
				apiKey: " key ",
				baseUrl: " https://llm.example/v1 ",
			}),
		).toEqual({
			providerId: "openai-compatible",
			modelId: "model-a",
			apiKey: "key",
			baseUrl: "https://llm.example/v1",
		});
	});

	it("reads the SDK provider-record form (id + settings)", () => {
		expect(
			parseProviderSelection({
				id: "anthropic",
				modelId: "claude-sonnet-4-5",
				settings: { apiKey: "sk-ant", baseUrl: "" },
			}),
		).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-4-5", apiKey: "sk-ant" });
	});

	it("treats a local endpoint with no credential as configured", () => {
		expect(parseProviderSelection({ providerId: "openai-compatible", modelId: "local" })).toEqual({
			providerId: "openai-compatible",
			modelId: "local",
		});
	});

	it("returns undefined instead of throwing on anything unusable", () => {
		for (const raw of [undefined, null, "text", 42, [], {}, { providerId: "x" }, { modelId: "y" }, { providerId: "", modelId: "" }]) {
			expect(parseProviderSelection(raw)).toBeUndefined();
		}
	});

	it("keeps the vision override through a merge, including an explicit false", () => {
		const withVision = mergeProviderSelection(SELECTION, { supportsVision: true });
		expect(withVision?.supportsVision).toBe(true);

		// The toggle's `false` is the user saying the model cannot see images — it must survive,
		// not be dropped back to "unset" where the catalog's answer would win again.
		const withoutVision = mergeProviderSelection(withVision, { supportsVision: false });
		expect(withoutVision?.supportsVision).toBe(false);

		// A save that says nothing about vision leaves the stored choice alone.
		expect(mergeProviderSelection(withVision, { apiKey: "sk-other" })?.supportsVision).toBe(true);
	});

	it("round-trips the vision override through provider.json's serialize/parse pair", () => {
		const withVision = { active: mergeProviderSelection(SELECTION, { supportsVision: true }), profiles: {} };
		const reparsed = parseProviderFile(JSON.parse(JSON.stringify(serializeProviderFile(withVision))));
		expect(reparsed.active?.supportsVision).toBe(true);

		const noVision = { active: SELECTION, profiles: {} };
		expect(parseProviderFile(JSON.parse(JSON.stringify(serializeProviderFile(noVision)))).active?.supportsVision).toBeUndefined();
	});
});

describe("buildTurnConfig", () => {
	const deps = (selection: HostProviderSelection | undefined) => ({
		selection: () => selection,
		workspaceRoot: "/data/data/com.termux/files/home/cline-workspace",
	});

	it("passes provider fields both at the top level and in providerConfig", () => {
		const config = buildTurnConfig(deps(SELECTION))();
		expect(config).toMatchObject({
			providerId: SELECTION.providerId,
			modelId: SELECTION.modelId,
			apiKey: SELECTION.apiKey,
			baseUrl: SELECTION.baseUrl,
			providerConfig: {
				providerId: SELECTION.providerId,
				modelId: SELECTION.modelId,
				apiKey: SELECTION.apiKey,
				baseUrl: SELECTION.baseUrl,
			},
			cwd: "/data/data/com.termux/files/home/cline-workspace",
			workspaceRoot: "/data/data/com.termux/files/home/cline-workspace",
			enableTools: true,
			mode: "act",
		});
	});

	it("omits credential fields rather than sending blanks, so stored settings still apply", () => {
		const config = buildTurnConfig(deps({ providerId: "ollama", modelId: "qwen3" }))();
		expect(config).not.toContainKeys(["apiKey", "baseUrl"]);
		expect(config.providerConfig).not.toContainKeys(["apiKey", "baseUrl"]);
	});

	it("keeps sub-agents and agent teams off, and checkpoints off unless asked for", () => {
		expect(buildTurnConfig(deps(SELECTION))()).toMatchObject({
			enableSpawnAgent: false,
			enableAgentTeams: false,
			checkpoint: { enabled: false },
		});
		expect(buildTurnConfig({ ...deps(SELECTION), enableCheckpoints: true })()).toMatchObject({
			checkpoint: { enabled: true },
		});
	});

	it("carries the settings panel's auto-condense into the session config", () => {
		// Without `compaction.enabled === true` the SDK builds no compaction pipeline at all, so a long
		// conversation is rejected by the provider and the runtime blames a history that was never touched.
		const config = buildTurnConfig({
			...deps(SELECTION),
			compaction: () => ({ enabled: true, strategy: "basic" }),
		})();
		expect(config.compaction).toEqual({ enabled: true, strategy: "basic" });
		expect(
			buildTurnConfig({ ...deps(SELECTION), compaction: () => ({ enabled: true, strategy: "agentic" }) })(),
		).toMatchObject({ compaction: { enabled: true, strategy: "agentic" } });
	});

	it("sends no compaction opinion when auto-condense is off", () => {
		const config = buildTurnConfig({ ...deps(SELECTION), compaction: () => ({ enabled: false }) })();
		// Omitted rather than `{ enabled: false }`: the SDK keys off `enabled === true` either way, and an
		// absent key leaves the session with no compaction opinion instead of a refused one.
		expect(config).not.toContainKey("compaction");
		// A host that wires no reader at all is the same shape — the default-on decision belongs to the
		// caller that owns the settings, not to this function.
		expect(buildTurnConfig(deps(SELECTION))().compaction).toBeUndefined();
	});

	it("carries the vision override into knownModels as the SDK's supportsImages", () => {
		// `toSdkModelInfo` turns `supportsImages` into the `images` capability, which is what gates
		// sending images to the model at all — the override has to reach the turn config, not just
		// the settings read-back.
		const on = buildTurnConfig(deps({ ...SELECTION, supportsVision: true }))();
		expect(on.knownModels).toMatchObject({ [SELECTION.modelId]: { supportsImages: true } });

		const off = buildTurnConfig(deps({ ...SELECTION, supportsVision: false }))();
		expect(off.knownModels).toMatchObject({ [SELECTION.modelId]: { supportsImages: false } });

		// Nothing declared: no `knownModels` at all, so the SDK's catalog stays in charge.
		expect(buildTurnConfig(deps(SELECTION))().knownModels).toBeUndefined();
	});

	it("re-reads auto-condense per turn, so a toggle applies to the next message", () => {
		let enabled = false;
		const config = buildTurnConfig({ ...deps(SELECTION), compaction: () => ({ enabled }) });
		expect(config().compaction).toBeUndefined();

		enabled = true;
		expect(config().compaction).toEqual({ enabled: true });
	});

	it("re-reads the Plan/Act selection per turn, so the composer's toggle reaches the session", () => {
		// The mode in the turn config drives the system prompt, the runtime's tool preset and its
		// plan-mode guard, and the `<user_input mode="…">` stamp on every message. It used to be a
		// static boot-time value no caller passed, so every session started act no matter what the
		// composer showed — a Plan-mode task ran act's tools under act's instructions, and the
		// toggle read as a no-op.
		let mode: "plan" | "act" | undefined = "act";
		const promptModes: Array<"plan" | "act"> = [];
		const config = buildTurnConfig({
			...deps(SELECTION),
			mode: () => mode,
			systemPrompt: (context) => {
				promptModes.push(context.mode);
				return "prompt";
			},
		});
		expect(config().mode).toBe("act");

		mode = "plan";
		expect(config().mode).toBe("plan");
		// The system prompt is built from the same per-turn mode: plan's instructions, not act's.
		expect(promptModes).toEqual(["act", "plan"]);
	});

	it("contributes cached MCP tools and takes the SDK's own settings loader off with them", () => {
		// The host runtime is the device's single MCP client; its tools ride `extraTools`, and `disableMcpSettingsTools` is
		// what stops the SDK building a second client that cannot open a socket here and would stall the turn for 30s.
		const tools = [{ name: "loopback__echo_text" }];
		const config = buildTurnConfig({ ...deps(SELECTION), extraTools: () => tools, disableSettingsMcp: true })();
		expect(config.extraTools).toEqual(tools);
		expect(config.disableMcpSettingsTools).toBe(true);

		// With no runtime attached neither key appears: an explicit empty `extraTools` would mean "no contributed tools", and
		// the SDK's loader is only wrong for this host, not for a machine where it can actually connect.
		const bare = buildTurnConfig(deps(SELECTION))();
		expect(bare).not.toContainKeys(["extraTools", "disableMcpSettingsTools"]);
	});

	it("re-reads the selection per turn so a model change needs no restart", () => {
		let current: HostProviderSelection | undefined = { providerId: "openai-compatible", modelId: "first" };
		const build = buildTurnConfig({ selection: () => current, workspaceRoot: "/work" });
		expect(build()).toMatchObject({ modelId: "first" });
		current = { providerId: "openai-compatible", modelId: "second" };
		expect(build()).toMatchObject({ modelId: "second" });
	});

	it("carries the system prompt only when the builder produced one", () => {
		const withPrompt = buildTurnConfig({
			...deps(SELECTION),
			systemPrompt: (context) => `prompt for ${context.workspaceRoot} in ${context.mode}`,
		})();
		expect(withPrompt.systemPrompt).toBe("prompt for /data/data/com.termux/files/home/cline-workspace in act");
		expect(buildTurnConfig({ ...deps(SELECTION), systemPrompt: () => "" })()).not.toContainKey("systemPrompt");
	});

	it("threads a host-supplied fetch into providerConfig, where the gateway looks for it", async () => {
		const sent: unknown[] = [];
		const transport = async (input: unknown) => {
			sent.push(input);
			return { ok: true };
		};
		const config = buildTurnConfig({ ...deps(SELECTION), fetch: transport })();
		expect((config.providerConfig as { fetch: typeof transport }).fetch).toBe(transport);
		await (config.providerConfig as { fetch: typeof transport }).fetch("https://example.test/v1/models");
		expect(sent).toEqual(["https://example.test/v1/models"]);

		// Absent when the host has no bridge, so the SDK keeps its own implementation.
		expect(buildTurnConfig(deps(SELECTION))().providerConfig).not.toContainKey("fetch");
	});

	it("tells a plan-mode turn it is planning", () => {
		expect(buildTurnConfig({ ...deps(SELECTION), mode: () => "plan" })()).toMatchObject({ mode: "plan" });
	});

	it("fails with an actionable error when nothing is configured", () => {
		expect(() => buildTurnConfig(deps(undefined))()).toThrow(MissingProviderError);
		expect(() => buildTurnConfig(deps(null as unknown as undefined))()).toThrow(/provider\.json/);
	});
});

describe("providerStatus", () => {
	it("reports the selection without ever exposing the credential", () => {
		const status = providerStatus(SELECTION);
		expect(status).toEqual({
			configured: true,
			providerId: SELECTION.providerId,
			modelId: SELECTION.modelId,
			baseUrl: SELECTION.baseUrl,
			credential: "provided",
		});
		expect(JSON.stringify(status)).not.toContain(SELECTION.apiKey as string);
	});

	it("says nothing is configured when the selection is missing", () => {
		expect(providerStatus(undefined)).toEqual({ configured: false, credential: "none" });
		expect(providerStatus(null)).toEqual({ configured: false, credential: "none" });
	});
});

describe("model limits and request options", () => {
	it("reads them from the flat form and the nested provider record", () => {
		const flat = parseProviderSelection({
			providerId: "openai-compatible",
			modelId: "qwen2.5-7b",
			baseUrl: "http://10.0.2.2:8000/v1",
			contextWindow: 8192,
			maxOutputTokens: 1024,
			temperature: 0,
			thinking: true,
			reasoningEffort: "low",
			headers: { "X-Tenant": "lab" },
		});

		expect(flat?.contextWindow).toBe(8192);
		expect(flat?.maxOutputTokens).toBe(1024);
		expect(flat?.temperature).toBe(0);
		expect(flat?.thinking).toBe(true);
		expect(flat?.reasoningEffort).toBe("low");
		expect(flat?.headers).toEqual({ "X-Tenant": "lab" });

		const nested = parseProviderSelection({
			id: "openai-compatible",
			modelId: "qwen2.5-7b",
			settings: { contextWindow: "4096", maxOutputTokens: 512, temperature: "0.7" },
		});
		expect(nested?.contextWindow).toBe(4096);
		expect(nested?.maxOutputTokens).toBe(512);
		expect(nested?.temperature).toBe(0.7);
	});

	it("drops values it cannot use instead of poisoning the budget maths", () => {
		const parsed = parseProviderSelection({
			providerId: "openai-compatible",
			modelId: "m",
			contextWindow: "eight thousand",
			maxOutputTokens: -5,
			temperature: "warm",
			reasoningEffort: "extreme",
			headers: { ok: "yes", blank: "  ", nope: 7 },
		});

		expect(parsed?.contextWindow).toBeUndefined();
		expect(parsed?.maxOutputTokens).toBeUndefined();
		expect(parsed?.temperature).toBeUndefined();
		expect(parsed?.reasoningEffort).toBeUndefined();
		expect(parsed?.headers).toEqual({ ok: "yes" });
	});

	it("keeps xhigh, an effort the panel offers and the SDK accepts", () => {
		const parsed = parseProviderSelection({
			providerId: "qwen",
			modelId: "qwen3-max",
			thinking: true,
			reasoningEffort: "xhigh",
		});

		expect(parsed?.thinking).toBe(true);
		expect(parsed?.reasoningEffort).toBe("xhigh");
	});

	it("declares the model's window so the SDK budgets against it, in both places it reads", () => {
		const config = buildTurnConfig({
			selection: () => ({
				providerId: "openai-compatible",
				modelId: "qwen2.5-7b",
				contextWindow: 8192,
				maxOutputTokens: 1024,
				temperature: 0.2,
				headers: { "X-Tenant": "lab" },
			}),
			workspaceRoot: "/tmp/ws",
		})();

		const known = config.knownModels as Record<string, Record<string, unknown>>;
		expect(known["qwen2.5-7b"]).toEqual({ id: "qwen2.5-7b", contextWindow: 8192, maxTokens: 1024 });
		expect(config.maxTokensPerTurn).toBe(1024);
		expect(config.temperature).toBe(0.2);
		expect(config.headers).toEqual({ "X-Tenant": "lab" });

		const providerConfig = config.providerConfig as Record<string, unknown>;
		expect(providerConfig.knownModels).toEqual(known);
		expect(providerConfig.maxTokensPerTurn).toBe(1024);
	});

	it("leaves the SDK's own catalog alone when nothing was declared", () => {
		const config = buildTurnConfig({
			selection: () => ({ providerId: "openai-compatible", modelId: "gpt-4o-mini" }),
			workspaceRoot: "/tmp/ws",
		})();

		expect(config.knownModels).toBeUndefined();
		expect((config.providerConfig as Record<string, unknown>).knownModels).toBeUndefined();
	});

	it("reports declared limits without ever reporting the credential", () => {
		const status = providerStatus({
			providerId: "openai-compatible",
			modelId: "qwen2.5-7b",
			apiKey: "secret-value",
			contextWindow: 8192,
			maxOutputTokens: 1024,
		});

		expect(status.contextWindow).toBe(8192);
		expect(status.maxOutputTokens).toBe(1024);
		expect(JSON.stringify(status)).not.toContain("secret-value");
	});
});

describe("selectionFromApiConfigurationPatch: the webview's field names", () => {
	it("finds an OpenAI-compatible model in its provider-specific slot", () => {
		const patch = selectionFromApiConfigurationPatch(
			{
				options: { actModeApiProvider: "openai-compatible", actModeOpenAiModelId: "qwen3-32b", openAiBaseUrl: "http://10.0.2.2:8000/v1" },
				secrets: { openAiApiKey: "sk-local" },
			},
			"act",
		);

		expect(patch).toEqual({
			providerId: "openai-compatible",
			modelId: "qwen3-32b",
			apiKey: "sk-local",
			baseUrl: "http://10.0.2.2:8000/v1",
		});
	});

	it("falls back to the generic model id for a provider with no slot of its own", () => {
		const patch = selectionFromApiConfigurationPatch(
			{ options: { actModeApiProvider: "github-copilot", actModeApiModelId: "gpt-4.1" } },
			"act",
		);

		expect(patch.providerId).toBe("github-copilot");
		expect(patch.modelId).toBe("gpt-4.1");
	});

	it("reads the provider's own base URL slot, not only the OpenAI one", () => {
		const patch = selectionFromApiConfigurationPatch(
			{ options: { actModeApiProvider: "ollama", actModeOllamaModelId: "llama3.1", ollamaBaseUrl: "http://192.168.1.9:11434/v1" } },
			"act",
		);

		expect(patch.baseUrl).toBe("http://192.168.1.9:11434/v1");
		expect(patch.modelId).toBe("llama3.1");
	});

	it("uses plan-mode fields when told the session is in plan mode", () => {
		const patch = selectionFromApiConfigurationPatch(
			{ options: { planModeApiProvider: "anthropic", planModeApiModelId: "claude-sonnet-4-5", actModeApiModelId: "other" } },
			"plan",
		);

		expect(patch.modelId).toBe("claude-sonnet-4-5");
	});

	it("saves a model typed while the patch carries no provider id", () => {
		// A settings save normally round-trips the whole config, but a patch that names only the field the user
		// edited has to land too: requiring the provider in the same request is what silently discarded a model id
		// typed into OpenAI Compatible, because it lives in `actModeOpenAiModelId` rather than the generic slot.
		const patch = selectionFromApiConfigurationPatch({ actModeOpenAiModelId: "qwen-flash-next" }, "act");

		expect(patch.providerId).toBeUndefined();
		expect(patch.modelId).toBe("qwen-flash-next");
	});

	it("returns nothing for a request with no options and no secrets, so the caller can refuse it", () => {
		expect(selectionFromApiConfigurationPatch({})).toEqual({});
		expect(selectionFromApiConfigurationPatch(undefined)).toEqual({});
		expect(selectionFromApiConfigurationPatch({ options: {}, secrets: {} })).toEqual({});
	});

	it("reads the flat ApiConfiguration updateApiConfigurationProto sends, with no options/secrets wrapper", () => {
		// What choosing a provider in the picker looks like on the wire (captured off a device). A reader that only
		// understood `{ options, secrets }` saw every one of these as "nothing to save".
		expect(selectionFromApiConfigurationPatch({ planModeApiProvider: "gemini", actModeApiProvider: "gemini" }, "act")).toEqual({
			providerId: "gemini",
		});
	});

	it("reads a credential carried inline in the flat form", () => {
		const patch = selectionFromApiConfigurationPatch({ actModeApiProvider: "anthropic", apiKey: "sk-ant-1" }, "act");

		expect(patch).toEqual({ providerId: "anthropic", apiKey: "sk-ant-1" });
	});

	it("prefers the split payload's secrets when both shapes name the same field", () => {
		const patch = selectionFromApiConfigurationPatch(
			{
				actModeApiProvider: "openai-compatible",
				openAiApiKey: "from-flat",
				options: { actModeOpenAiModelId: "qwen3-32b" },
				secrets: { openAiApiKey: "from-secrets" },
			},
			"act",
		);

		expect(patch.apiKey).toBe("from-secrets");
		expect(patch.modelId).toBe("qwen3-32b");
	});

	it("drops blank strings instead of turning them into an empty model id", () => {
		const patch = selectionFromApiConfigurationPatch(
			{ options: { actModeApiProvider: "openai", actModeOpenAiModelId: "   ", openAiBaseUrl: "" }, secrets: { openAiApiKey: "  " } },
			"act",
		);

		expect(patch).toEqual({ providerId: "openai" });
	});
});

describe("mergeProviderSelection: saving must not lose what the form did not send", () => {
	const stored = parseProviderSelection({
		providerId: "openai-compatible",
		modelId: "qwen3-32b",
		apiKey: "sk-from-file",
		baseUrl: "http://10.0.2.2:8000/v1",
		contextWindow: 32768,
	});

	it("keeps the stored key and budgets when an options-only save omits them", () => {
		const merged = mergeProviderSelection(stored, { modelId: "qwen3-14b" });

		expect(merged?.modelId).toBe("qwen3-14b");
		expect(merged?.apiKey).toBe("sk-from-file");
		expect(merged?.baseUrl).toBe("http://10.0.2.2:8000/v1");
		expect(merged?.contextWindow).toBe(32768);
	});

	it("applies the patch over the stored value", () => {
		const merged = mergeProviderSelection(stored, { apiKey: "sk-rotated", baseUrl: "https://gateway.example/v1" });

		expect(merged?.apiKey).toBe("sk-rotated");
		expect(merged?.baseUrl).toBe("https://gateway.example/v1");
	});

	it("refuses a result with no model, so the old file survives", () => {
		expect(mergeProviderSelection(undefined, { providerId: "openai" })).toBeUndefined();
		expect(mergeProviderSelection(undefined, {})).toBeUndefined();
	});
});

describe("apiConfigurationForWebview: what the settings panel reads back", () => {
	it("publishes both the generic and mode-specific keys panels actually read", () => {
		const published = apiConfigurationForWebview({
			providerId: "openai-compatible",
			modelId: "qwen3-32b",
			baseUrl: "http://10.0.2.2:8000/v1",
		});

		expect(published?.apiProvider).toBe("openai-compatible");
		expect(published?.actModeApiModelId).toBe("qwen3-32b");
		expect(published?.planModeApiModelId).toBe("qwen3-32b");
		expect(published?.openAiBaseUrl).toBe("http://10.0.2.2:8000/v1");
		expect(published?.apiKey).toBeUndefined();
	});

	it("is undefined when nothing is configured, so the panel sees unset rather than an empty object", () => {
		expect(apiConfigurationForWebview(undefined)).toBeUndefined();
	});

	it("publishes the model slot the selected provider's own screen reads", () => {
		// `useNormalizedApiConfiguration` folds `openai-compatible` onto the legacy `openai` spelling and reads
		// `actModeOpenAiModelId`. Publishing only the generic pair left the chat footer showing whatever the page
		// still held — a saved model looked unsaved forever.
		const published = apiConfigurationForWebview({
			providerId: "openai-compatible",
			modelId: "unsloth/Qwen3.8-Flash-Next-GGUF",
		});

		expect(published?.actModeOpenAiModelId).toBe("unsloth/Qwen3.8-Flash-Next-GGUF");
		expect(published?.planModeOpenAiModelId).toBe("unsloth/Qwen3.8-Flash-Next-GGUF");
		// …without leaking into another provider's slot, which would show up if the user switched providers.
		expect(published?.actModeOllamaModelId).toBeUndefined();
	});

	it("publishes the ollama slot for an ollama selection", () => {
		const published = apiConfigurationForWebview({ providerId: "ollama", modelId: "llama3.1" });

		expect(published?.actModeOllamaModelId).toBe("llama3.1");
		expect(published?.actModeOpenAiModelId).toBeUndefined();
	});
});

