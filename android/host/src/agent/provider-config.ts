/**
 * Provider selection and the per-turn `start()` config.
 *
 * `ClineCore.start` takes a fresh session config for every message, so everything the model needs —
 * provider, model, credential, workspace, system prompt — is composed here rather than at boot. The
 * user can change provider or model between turns without recreating the core.
 *
 * The selection itself arrives as a JSON file in app-private storage. Android has no settings screen
 * yet, and a file means a device can be provisioned with `adb push` (or written back from JS by the
 * future settings UI) while keeping one source of truth. Field names match the SDK's own provider
 * records (`providerId`, `modelId`, `settings.apiKey`, `settings.baseUrl`) so moving to
 * `ProviderSettingsManager` later swaps the read path instead of redefining the shape.
 */

/** Which model to call, and how to reach it. */
export interface HostProviderSelection {
	/** SDK provider id. `openai-compatible` covers any `/v1`-style endpoint (alias: `openai`). */
	providerId: string;
	/** Model id, passed through verbatim — nothing validates it against a catalog here. */
	modelId: string;
	/**
	 * Credential for the provider. Optional because a local server may need none, and because the
	 * SDK can also pick credentials up from its own stored provider settings or the environment.
	 */
	apiKey?: string;
	/** Base URL for self-hosted / OpenAI-compatible endpoints, e.g. `http://10.0.2.2:8000/v1`. */
	baseUrl?: string;
	/** Extra request headers (a gateway's `X-Request-ID`, a proxy's auth), sent on every provider call. */
	headers?: Record<string, string>;
	/**
	 * What the model can actually hold. A local GGUF is usually configured far below whatever the SDK assumes
	 * for its provider id, and with no way to say so here a long turn fails on the provider side with a context
	 * error nobody on a phone can act on. These become `knownModels[modelId]`, where the SDK reads its budgets.
	 */
	contextWindow?: number;
	maxInputTokens?: number;
	/** Output-token ceiling per API call — the SDK calls this `maxTokensPerTurn`. */
	maxOutputTokens?: number;
	/** Sampling temperature, for endpoints that honour one. */
	temperature?: number;
	/**
	 * The user's explicit "supports images" choice, from the provider panel's vision toggle. Tri-state:
	 * `undefined` leaves the model's catalog capability in charge; an explicit boolean wins over it —
	 * echoed back as a model override by `providerConfigResponse`, and applied at turn time through
	 * `knownModels[modelId].supportsImages`, where the SDK gates image capability.
	 */
	supportsVision?: boolean;
	/** Ask a capable model to reason, and how hard. */
	thinking?: boolean;
	reasoningEffort?: "low" | "medium" | "high" | "xhigh";
}

/** Everything the system prompt builder needs; mirrors `ClineSystemPromptOptions`. */
export interface HostSystemPromptContext {
	workspaceRoot: string;
	mode: "plan" | "act";
	providerId?: string;
	/**
	 * Where commands actually run, for the prompt's `Environment:` line — the target's name plus what it
	 * reported about itself (kernel, distribution). See `exec/environment-probe.ts`. The SDK composes the
	 * rest of this context and knows nothing about workspaces, so the caller that holds the profile supplies it.
	 */
	environment?: string;
}

/**
 * A host-supplied `fetch`, structurally typed so this package needs no DOM lib.
 *
 * Android has to supply one: the Javet Node runtime never completes a socket, so provider HTTP is bridged
 * through the app (see `assets/host/boot.js`). The SDK threads it into the AI gateway as
 * `providerConfig.fetch`, which is the same hook proxy support uses everywhere else.
 */
export type HostFetch = (input: unknown, init?: unknown) => Promise<unknown>;

/** Trimmed to a non-empty string, or undefined, so blank JSON fields never become config. */
function text(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** A positive whole number, so a typo (`"contextWindow": "8k"`) degrades to unset rather than NaN budgets. */
function positiveInt(value: unknown): number | undefined {
	const parsed = typeof value === "string" ? Number(value.trim()) : value;
	if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed <= 0) {
		return undefined;
	}
	return Math.trunc(parsed);
}

/** Any finite number, including 0 — temperature needs that. */
function finiteNumber(value: unknown): number | undefined {
	const parsed = typeof value === "string" ? Number(value.trim()) : value;
	return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

/** Only the efforts the SDK accepts; anything else is treated as unset. */
function reasoningEffort(value: unknown): "low" | "medium" | "high" | "xhigh" | undefined {
	return value === "low" || value === "medium" || value === "high" || value === "xhigh" ? value : undefined;
}

/** String-to-string headers, dropping anything malformed rather than failing the whole file. */
function headerMap(value: unknown): Record<string, string> | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const headers: Record<string, string> = {};
	for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
		const headerName = text(name);
		const headerValue = typeof raw === "string" ? raw.trim() : undefined;
		if (headerName && headerValue) {
			headers[headerName] = headerValue;
		}
	}
	return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Read a selection out of parsed JSON, tolerating anything on disk.
 *
 * Returns undefined rather than throwing: a half-written or stale file must not stop the host from
 * booting, and the caller logs why. `settings.{apiKey,baseUrl}` is accepted alongside the flat form
 * because that is how the SDK stores a provider record.
 */
export function parseProviderSelection(raw: unknown): HostProviderSelection | undefined {
	if (typeof raw !== "object" || raw === null) {
		return undefined;
	}
	const record = raw as Record<string, unknown>;
	const settings = (typeof record.settings === "object" && record.settings !== null
		? record.settings
		: {}) as Record<string, unknown>;

	const providerId = text(record.providerId) ?? text(record.id);
	const modelId = text(record.modelId);
	if (!providerId || !modelId) {
		return undefined;
	}
	const apiKey = text(record.apiKey) ?? text(settings.apiKey);
	const baseUrl = text(record.baseUrl) ?? text(settings.baseUrl);
	const headers = headerMap(record.headers ?? settings.headers);
	const contextWindow = positiveInt(record.contextWindow ?? record.maxContextTokens ?? settings.contextWindow);
	const maxInputTokens = positiveInt(record.maxInputTokens ?? settings.maxInputTokens);
	const maxOutputTokens = positiveInt(record.maxOutputTokens ?? record.maxTokensPerTurn ?? settings.maxOutputTokens);
	const temperature = finiteNumber(record.temperature ?? settings.temperature);
	const supportsVision = typeof record.supportsVision === "boolean" ? record.supportsVision : undefined;
	const reasoning = reasoningEffort(record.reasoningEffort ?? settings.reasoningEffort);

	return {
		providerId,
		modelId,
		...(apiKey ? { apiKey } : {}),
		...(baseUrl ? { baseUrl } : {}),
		...(headers ? { headers } : {}),
		...(contextWindow ? { contextWindow } : {}),
		...(maxInputTokens ? { maxInputTokens } : {}),
		...(maxOutputTokens ? { maxOutputTokens } : {}),
		...(temperature !== undefined ? { temperature } : {}),
		...(supportsVision !== undefined ? { supportsVision } : {}),
		...(typeof record.thinking === "boolean" ? { thinking: record.thinking } : {}),
		...(reasoning ? { reasoningEffort: reasoning } : {}),
	};
}

/**
 * Where `ModelsApiOptions` keeps a provider's endpoint and model id, per provider id.
 *
 * The webview has no single "base URL" or "model id" field: `ModelsApiOptions` carries one pair per provider
 * (`openAiBaseUrl` / `actModeOpenAiModelId`, `ollamaBaseUrl` / `actModeOllamaModelId`, …) alongside the generic
 * `actModeApiModelId`. A host that wants the saved value has to look in the right slot for the provider the user
 * picked, which is what these tables are for. Anything not listed falls back to the generic model id and
 * `openAiBaseUrl` — the same slot Cline's own "OpenAI Compatible" provider writes to.
 */
/**
 * Ids that name the same endpoint family, so one provider's stored config answers for another's.
 *
 * `openai-compatible` is this host's spelling of the SDK registry's `openai`, and LM Studio speaks the Ollama
 * key/endpoint conventions. Without folding these together, a device configured as `openai-compatible` would lose its
 * key and base URL the moment the settings screen saved itself under `openai` — the page normalises that spelling
 * (`useNormalizedApiConfiguration`), so both spellings arrive.
 *
 * `cline` and `cline-pass` are deliberately **not** folded together even though they share an account: their model
 * ids come from different catalogs (`reflection/beam-free` vs `cline-pass/kimi-k3.1-pro`), and a shared entry would
 * hand one provider the other's model id. The credential they share never lives here — it is the OAuth token in the
 * SDK's `providers.json`, resolved by the runtime at turn time.
 */
const PROVIDER_FAMILY: Record<string, string> = {
	openai: "openai",
	"openai-compatible": "openai",
	ollama: "ollama",
	"lm-studio": "ollama",
	lmstudio: "ollama",
};

/**
 * The key a provider's config is stored under: one entry per family, otherwise the id as the registry spells it.
 *
 * Case is preserved for ids outside a family because `nousResearch` — a real registry id — is not lower-case, and the
 * profile map is written back out to `provider.json` where a renamed key would look like a different provider.
 */
export function providerConfigKey(providerId: string): string {
	const trimmed = providerId.trim();
	return PROVIDER_FAMILY[trimmed.toLowerCase()] ?? trimmed;
}

/** True when both ids name the same provider, so config for one answers a question about the other. */
export function sameProvider(stored: string | undefined, requested: string | undefined): boolean {
	if (!stored || !requested) {
		return false;
	}
	return providerConfigKey(stored) === providerConfigKey(requested);
}

/**
 * Ids used elsewhere for a provider the SDK registry names differently.
 *
 * The registry has `openai-compatible`, not `openai` — but `ApiProvider` in the reused webview spells OpenAI Compatible
 * `openai` in its own enum, and normalization folds the two together, so a save can arrive with an id this SDK does not
 * know. Storing it verbatim means the next turn asks the gateway for a provider that does not exist. Same story for
 * `lm-studio` (older files pushed over adb) versus the registry's `lmstudio`.
 */
const PROVIDER_STORAGE_IDS: Record<string, string> = {
	openai: "openai-compatible",
	"lm-studio": "lmstudio",
};

/** The id to store and hand to the SDK for a provider the caller named some other way. */
export function providerStorageId(providerId: string): string {
	const trimmed = providerId.trim();
	return PROVIDER_STORAGE_IDS[trimmed.toLowerCase()] ?? trimmed;
}

const BASE_URL_KEYS_BY_PROVIDER: Record<string, readonly string[]> = {
	openai: ["openAiBaseUrl"],
	"openai-compatible": ["openAiBaseUrl"],
	ollama: ["ollamaBaseUrl", "openAiBaseUrl"],
	"lm-studio": ["lmStudioBaseUrl", "openAiBaseUrl"],
	lmstudio: ["lmStudioBaseUrl", "openAiBaseUrl"],
	anthropic: ["anthropicBaseUrl"],
	gemini: ["geminiBaseUrl"],
	litellm: ["liteLlmBaseUrl", "openAiBaseUrl"],
	requesty: ["requestyBaseUrl", "openAiBaseUrl"],
	sapaicore: ["sapAiCoreBaseUrl"],
};

/**
 * Model-id fields per provider, **capitalised and without the mode prefix** (they get `actMode`/`planMode` glued on,
 * so `OpenAiModelId` becomes `actModeOpenAiModelId`). The generic `ApiModelId` is always tried last.
 *
 * Every entry exists because the reused webview keeps a model id per provider instead of one shared field:
 * `getModeSpecificFields` / `syncModeConfigurations` in
 * `apps/vscode/webview-ui/src/components/settings/utils/providerUtils.ts` read and write exactly these names for the
 * selected provider. A provider missing from this table round-trips through nothing, which is how ClinePass looked
 * broken twice over: the phone stored its model in the generic slot while the settings field and the chat footer read
 * `actModeClinePassModelId` (so both showed a stale value), and a model chosen in that panel arrived in a field this
 * host never read, so the save silently kept the old one. `test/provider-field-parity.test.ts` parses the webview's
 * switch and fails when the two lists drift.
 *
 * Ids are the SDK registry's spellings (`lmstudio`, `huggingface`, `nousResearch`, `huawei-cloud-maas`); the older
 * `lm-studio` alias stays because files pushed over adb used it. Providers with no model of their own (`dify`) or
 * with a structured selector rather than a string (`vscode-lm`) are absent on purpose.
 */
const MODEL_ID_KEYS_BY_PROVIDER: Record<string, readonly string[]> = {
	openrouter: ["OpenRouterModelId"],
	cline: ["ClineModelId"],
	"cline-pass": ["ClinePassModelId"],
	requesty: ["RequestyModelId"],
	openai: ["OpenAiModelId"],
	"openai-compatible": ["OpenAiModelId"],
	ollama: ["OllamaModelId"],
	lmstudio: ["LmStudioModelId"],
	"lm-studio": ["LmStudioModelId"],
	litellm: ["LiteLlmModelId"],
	groq: ["GroqModelId"],
	baseten: ["BasetenModelId"],
	huggingface: ["HuggingFaceModelId"],
	together: ["TogetherModelId"],
	fireworks: ["FireworksModelId"],
	"huawei-cloud-maas": ["HuaweiCloudMaasModelId"],
	oca: ["OcaModelId"],
	hicap: ["HicapModelId"],
	aihubmix: ["AihubmixModelId"],
	nousResearch: ["NousResearchModelId"],
	"vercel-ai-gateway": ["VercelAiGatewayModelId"],
};

/** Secret slots per provider; `apiKey` is the shared one and always tried last. */
const API_KEY_KEYS_BY_PROVIDER: Record<string, readonly string[]> = {
	openai: ["openAiApiKey"],
	"openai-compatible": ["openAiApiKey"],
	ollama: ["ollamaApiKey"],
	"lm-studio": ["ollamaApiKey"],
	lmstudio: ["ollamaApiKey"],
	anthropic: ["apiKey", "anthropicApiKey"],
	openrouter: ["openRouterApiKey"],
	cline: ["clineApiKey"],
	"cline-pass": ["clineApiKey"],
	requesty: ["requestyApiKey"],
	litellm: ["liteLlmApiKey"],
	groq: ["groqApiKey"],
	baseten: ["basetenApiKey"],
	huggingface: ["huggingFaceApiKey"],
	together: ["togetherApiKey"],
	fireworks: ["fireworksApiKey"],
	"huawei-cloud-maas": ["huaweiCloudMaasApiKey"],
	deepseek: ["deepSeekApiKey"],
	gemini: ["geminiApiKey"],
	xai: ["xaiApiKey"],
	zai: ["zaiApiKey"],
	qwen: ["qwenApiKey"],
	moonshot: ["moonshotApiKey"],
	doubao: ["doubaoApiKey"],
	mistral: ["mistralApiKey"],
	cerebras: ["cerebrasApiKey"],
	sambanova: ["sambanovaApiKey"],
	nebius: ["nebiusApiKey"],
	asksage: ["asksageApiKey"],
	"openai-native": ["openAiNativeApiKey"],
	bedrock: ["awsBedrockApiKey"],
};

/**
 * A provider's own field names in one of the tables above, tolerating how the id was spelled.
 *
 * The page, the SDK registry and files pushed over adb disagree on case (`LMStudio`) and spelling
 * (`openai-compatible` vs `openai`), and a missed lookup is silent: the value simply goes to the generic slot, which
 * is exactly the bug class these tables exist to prevent. So try exact id, lower-case id, and the family key.
 */
function providerSlotKeys(
	table: Record<string, readonly string[]>,
	providerId: string | undefined,
): readonly string[] {
	if (!providerId) {
		return [];
	}
	const trimmed = providerId.trim();
	for (const candidate of [trimmed, trimmed.toLowerCase(), providerConfigKey(trimmed)]) {
		const keys = table[candidate];
		if (keys && keys.length > 0) {
			return keys;
		}
	}
	return [];
}

/**
 * A settings save as it arrives over the bridge. Two shapes are seen and neither can be assumed:
 *
 * - **flat** — what `ModelsService/updateApiConfigurationProto` carries today: a whole `ApiConfiguration` with every
 *   set field at the top level and secrets inline (`apiKey`, `openRouterApiKey`). Choosing a provider in the picker
 *   arrives as just `{ planModeApiProvider, actModeApiProvider }`.
 * - **split** — `{ options, secrets }`, the desktop controller's separate stores, where an options-only save arrives
 *   with no secret at all.
 */
export interface ProtoApiConfigurationShape {
	options?: Record<string, unknown> | null;
	secrets?: Record<string, unknown> | null;
	[key: string]: unknown;
}

function fieldRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * Collapse either shape into one field lookup so the reader below never has to know which arrived.
 *
 * Secrets merge last: a split save that names only options must not clear a credential by omission, and a flat save
 * carries its secrets beside everything else anyway. Returns undefined for a request that named nothing, which is how
 * the caller tells "nothing to save" apart from "save this".
 */
export function apiConfigurationFields(patch: ProtoApiConfigurationShape | undefined): Record<string, unknown> | undefined {
	if (typeof patch !== "object" || patch === null) {
		return undefined;
	}
	const { options, secrets, ...flat } = patch;
	const merged = { ...flat, ...fieldRecord(options), ...fieldRecord(secrets) };
	return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Map a webview settings save onto this host's selection.
 *
 * Only the fields the request actually carries come back set, so the caller can merge the result into what is on
 * disk instead of overwriting a credential the page deliberately does not resend (secrets are read from a separate
 * store and frequently absent from an options-only save). Mode matters because `ModelsApiOptions` keeps act and plan
 * values in parallel fields (`actModeApiProvider` / `planModeApiProvider`); reading only one would silently save the
 * wrong model when the user edits settings while in plan mode.
 */
export function selectionFromApiConfigurationPatch(
	patch: ProtoApiConfigurationShape | undefined,
	mode: "plan" | "act" = "act",
	/**
	 * The provider currently on disk. Used only when the patch names no provider: with one slot per provider, a page
	 * that saves its whole config carries several model ids, and the stored provider's own slot is the one that means
	 * "the model in use". Without it a stale `actModeOpenRouterModelId` from an earlier provider could win.
	 */
	preferredProviderId?: string,
): Partial<HostProviderSelection> {
	const options = apiConfigurationFields(patch);
	if (!options) {
		return {};
	}
	const prefix = mode === "plan" ? "planMode" : "actMode";
	const optionValue = (key: string): unknown => options?.[`${prefix}${key}`] ?? options?.[key];

	const providerId = text(optionValue("ApiProvider"));
	// A save that names its provider reads that provider's own slot first. One that does not — an edit made
	// while nothing was stored yet, or a patch carrying only the changed field — still has to land, so try
	// every known provider slot before falling back to the generic one: requiring the provider id in the
	// same request is what silently discarded a model id typed into OpenAI Compatible.
	const modelKeys = providerId
		? providerSlotKeys(MODEL_ID_KEYS_BY_PROVIDER, providerId)
		: preferredProviderId
			? [
					...providerSlotKeys(MODEL_ID_KEYS_BY_PROVIDER, preferredProviderId),
					...[...new Set(Object.values(MODEL_ID_KEYS_BY_PROVIDER).flat())],
				]
			: [...new Set(Object.values(MODEL_ID_KEYS_BY_PROVIDER).flat())];
	// Provider-specific slot first, generic `…ApiModelId` last: a provider that fills both keeps them in sync, and
	// the specific one is what that provider's own screen writes. The unprefixed spellings come after those, since
	// they are what this host publishes back (so they can only ever be the value it already has).
	const modelIdCandidates = [
		...modelKeys.map((key) => `${prefix}${key}`),
		`${prefix}ApiModelId`,
		...modelKeys.map((key) => `${key.charAt(0).toLowerCase()}${key.slice(1)}`),
		"apiModelId",
	];
	let modelId: string | undefined;
	for (const key of modelIdCandidates) {
		modelId = text(options?.[key]);
		if (modelId) {
			break;
		}
	}

	const baseUrlKeys = providerId ? providerSlotKeys(BASE_URL_KEYS_BY_PROVIDER, providerId) : undefined;
	let baseUrl: string | undefined;
	for (const key of baseUrlKeys ?? ["openAiBaseUrl"]) {
		baseUrl = text(options?.[key]);
		if (baseUrl) {
			break;
		}
	}

	const apiKeyKeys = providerId ? providerSlotKeys(API_KEY_KEYS_BY_PROVIDER, providerId) : [];
	let apiKey: string | undefined;
	for (const key of [...apiKeyKeys, "apiKey"]) {
		apiKey = text(options[key]);
		if (apiKey) {
			break;
		}
	}

	const headers = headerMap(options?.openAiHeaders ?? options?.headers);
	const contextWindow = positiveInt(optionValue("ModelInfoContextWindow") ?? options?.contextWindow);
	const maxOutputTokens = positiveInt(optionValue("MaxOutputTokens") ?? options?.maxOutputTokens);
	const temperature = finiteNumber(options?.temperature);

	return {
		...(providerId ? { providerId } : {}),
		...(modelId ? { modelId } : {}),
		...(apiKey ? { apiKey } : {}),
		...(baseUrl ? { baseUrl } : {}),
		...(headers ? { headers } : {}),
		...(contextWindow ? { contextWindow } : {}),
		...(maxOutputTokens ? { maxOutputTokens } : {}),
		...(temperature !== undefined ? { temperature } : {}),
	};
}

/**
 * Apply a partial patch to the selection on disk. Returns undefined when the result would have no provider or no
 * model — an unusable file is worse than the old one, and the caller reports why instead of writing it.
 */
export function mergeProviderSelection(
	current: HostProviderSelection | undefined,
	patch: Partial<HostProviderSelection>,
): HostProviderSelection | undefined {
	const merged = parseProviderSelection({ ...current, ...patch });
	return merged;
}

/**
 * One provider's settings without its id — the map key in `HostProviderFile.profiles` is the id.
 *
 * Every field is optional, including `modelId`: a provider that has been given an API key but never a model still has
 * a profile worth keeping, and dropping it would throw away the credential someone typed.
 */
export type HostProviderProfile = Partial<Omit<HostProviderSelection, "providerId">>;

/**
 * Everything `provider.json` holds: the provider a turn will use, plus what every other provider was configured with.
 *
 * The top-level fields are the active selection, exactly as they were before profiles existed, so a file written by an
 * older build (or pushed over adb) reads unchanged and any reader outside the host keeps working. `profiles` appears
 * only when some provider other than the active one has settings to remember.
 */
export interface HostProviderFile {
	active?: HostProviderSelection;
	profiles: Record<string, HostProviderProfile>;
}

/** A stored profile: same tolerance as `parseProviderSelection`, except a profile may legitimately have no model yet. */
function parseProviderProfile(raw: unknown): HostProviderProfile | undefined {
	if (typeof raw !== "object" || raw === null) {
		return undefined;
	}
	const record = raw as Record<string, unknown>;
	const settings = (typeof record.settings === "object" && record.settings !== null
		? record.settings
		: {}) as Record<string, unknown>;
	const modelId = text(record.modelId);
	const apiKey = text(record.apiKey) ?? text(settings.apiKey);
	const baseUrl = text(record.baseUrl) ?? text(settings.baseUrl);
	const headers = headerMap(record.headers ?? settings.headers);
	const contextWindow = positiveInt(record.contextWindow ?? record.maxContextTokens ?? settings.contextWindow);
	const maxInputTokens = positiveInt(record.maxInputTokens ?? settings.maxInputTokens);
	const maxOutputTokens = positiveInt(record.maxOutputTokens ?? record.maxTokensPerTurn ?? settings.maxOutputTokens);
	const temperature = finiteNumber(record.temperature ?? settings.temperature);
	const supportsVision = typeof record.supportsVision === "boolean" ? record.supportsVision : undefined;
	const reasoning = reasoningEffort(record.reasoningEffort ?? settings.reasoningEffort);
	if (!modelId && !apiKey && !baseUrl) {
		return undefined;
	}
	return {
		...(modelId ? { modelId } : {}),
		...(apiKey ? { apiKey } : {}),
		...(baseUrl ? { baseUrl } : {}),
		...(headers ? { headers } : {}),
		...(contextWindow ? { contextWindow } : {}),
		...(maxInputTokens ? { maxInputTokens } : {}),
		...(maxOutputTokens ? { maxOutputTokens } : {}),
		...(temperature !== undefined ? { temperature } : {}),
		...(supportsVision !== undefined ? { supportsVision } : {}),
		...(typeof record.thinking === "boolean" ? { thinking: record.thinking } : {}),
		...(reasoning ? { reasoningEffort: reasoning } : {}),
	};
}

/** Read `provider.json`. Never throws: an unreadable file means "nothing configured", not a host that will not boot. */
export function parseProviderFile(raw: unknown): HostProviderFile {
	const profiles: Record<string, HostProviderProfile> = {};
	if (typeof raw === "object" && raw !== null) {
		const stored = (raw as Record<string, unknown>).profiles;
		if (typeof stored === "object" && stored !== null) {
			for (const [providerId, value] of Object.entries(stored as Record<string, unknown>)) {
				const profile = parseProviderProfile(value);
				if (profile && text(providerId)) {
					profiles[providerConfigKey(providerId)] = profile;
				}
			}
		}
	}
	return { active: parseProviderSelection(raw), profiles };
}

/** The object to write. The active provider's fields stay at the top level so older readers still find them. */
export function serializeProviderFile(file: HostProviderFile): Record<string, unknown> {
	if (!file.active) {
		return Object.keys(file.profiles).length > 0 ? { profiles: file.profiles } : {};
	}
	const { providerId: activeId, ...rest } = file.active;
	return {
		...rest,
		providerId: activeId,
		...(Object.keys(file.profiles).length > 0 ? { profiles: file.profiles } : {}),
	};
}

/** The active selection as a storable profile (everything but the provider id). */
function profileOf(selection: HostProviderSelection): HostProviderProfile | undefined {
	const { providerId: _providerId, ...rest } = selection;
	return Object.keys(rest).length > 0 ? rest : undefined;
}
/** Equal after trimming; headers and other objects compare by content. What a field echoed back from the page looks like. */
function sameValue(held: unknown, incoming: unknown): boolean {
	if (held === undefined || incoming === undefined) {
		return false;
	}
	if (typeof held === "string" && typeof incoming === "string") {
		return held.trim() === incoming.trim();
	}
	try {
		return JSON.stringify(held) === JSON.stringify(incoming);
	} catch {
		return false;
	}
}

/**
 * Strip the parts of a save that are really the provider being left behind speaking.
 *
 * The reused settings screen saves the **whole** `ApiConfiguration` on every change, not just what the user touched, and
 * several fields have no owner: `apiKey` / `actModeApiModelId` hold whichever provider was last active, because the page
 * publishes them generically (`apiConfigurationForWebview`) and reads them back through the same generic slot. So a save
 * that names a new provider arrives carrying the old provider's credential and model in fields that look like they belong
 * to whoever is being saved. Verified on device 2026-11-18: with OpenAI Compatible holding `mock/model-1`, tapping
 * **ClinePass** stored `modelId: mock/model-1` — and a ClinePass turn then asked the gateway for a model that provider's
 * catalog does not have.
 *
 * A value identical to what the provider being left holds therefore cannot be a new setting for the target: it is an echo,
 * and dropping it lets the target's own parked profile (or the registry default) win. Anything genuinely different still
 * applies, so typing a key or endpoint for the newly selected provider works in that same save.
 */
function dropEchoedValues(
	previous: HostProviderSelection,
	patch: Partial<HostProviderSelection>,
): Partial<HostProviderSelection> {
	const kept: Record<string, unknown> = {};
	for (const [field, value] of Object.entries(patch)) {
		// Reasoning is owned by the provider the save names: `writeProviderConfig` is its only writer, and the patch
		// always comes from that provider's own screen. A level identical to the one the provider being left holds is
		// therefore still a new pick for the target — dropping it as an "echo" silently lost the selection and left
		// the panel showing Default.
		if (
			field === "providerId" ||
			field === "thinking" ||
			field === "reasoningEffort" ||
			!sameValue(previous[field as keyof HostProviderSelection], value)
		) {
			kept[field] = value;
		}
	}
	return kept as Partial<HostProviderSelection>;
}

/**
 * Apply a settings save to the whole file, keeping every provider's config its own.
 *
 * The rule this exists for: **switching providers never carries a credential, an endpoint, or a model across.**
 * Selecting ClinePass used to keep whatever key and base URL the previous provider had — verified on device, choosing
 * ClinePass stored `baseUrl: https://ai.kokot.wtf/v1` with that provider's key, so every "ClinePass" request went back
 * out to the user's own llama server. Worse, a typed key short-circuits the runtime's own credential lookup
 * (`local-runtime-host.applyInitialOAuthCredentials` returns as soon as `config.apiKey` is set), so the signed-in
 * account's token was never even tried: an account-backed provider cannot work while a stale key sits in the file.
 *
 * The provider being left behind is parked in `profiles`, so switching back restores it — what the desktop's
 * per-provider store does, and what a Settings screen implies. A provider with nothing stored yet starts empty apart
 * from its id; `defaultModelIdFor` is then the caller's chance to fill in the registry default (the model the desktop
 * panel would have selected). With no default either, the save is refused rather than written half-configured, because a
 * selection with no model cannot produce a turn.
 *
 * The second half of the rule lives in `dropEchoedValues`: the settings screen echoes the provider it was showing, so a
 * switch arrives with the outgoing provider's key / endpoint / model still sitting in the un-owned fields. Those are
 * dropped before merging, or "start from the target's own profile" would be undone by the page on every switch.
 */
export function applyProviderPatch(
	file: HostProviderFile,
	patch: Partial<HostProviderSelection>,
	options: { defaultModelIdFor?(providerId: string): string | undefined } = {},
): HostProviderFile | undefined {
	const named = text(patch.providerId) ?? file.active?.providerId;
	const target = named ? providerStorageId(named) : "";
	if (!target) {
		return undefined;
	}
	const key = providerConfigKey(target);
	const profiles = { ...file.profiles };
	const previous = file.active;
	const switching = !!previous && !sameProvider(previous.providerId, target);
	const incoming = switching && previous ? dropEchoedValues(previous, patch) : patch;

	let base: Partial<HostProviderSelection>;
	if (previous && sameProvider(previous.providerId, target)) {
		base = { ...previous };
	} else {
		if (previous) {
			const parked = profileOf(previous);
			if (parked) {
				profiles[providerConfigKey(previous.providerId)] = parked;
			}
		}
		const stored = profiles[key];
		base = stored ? { ...stored } : {};
	}

	const build = (modelId?: string): HostProviderSelection | undefined =>
		parseProviderSelection({ ...base, ...incoming, providerId: target, ...(modelId ? { modelId } : {}) });

	const merged = build() ?? (options.defaultModelIdFor ? build(options.defaultModelIdFor(target)) : undefined);
	if (!merged) {
		return undefined;
	}
	// The active provider lives at the top level; keeping a copy in `profiles` would let the two drift.
	delete profiles[key];
	return { active: merged, profiles };
}



/**
 * The model-id fields this provider's own screens read, in both modes.
 *
 * The webview keeps a model id per provider (`actModeOpenAiModelId`, `actModeOllamaModelId`, …) and resolves the
 * selected one through that map: `useNormalizedApiConfiguration` folds `openai-compatible` back onto the legacy
 * `openai` spelling and reads `actModeOpenAiModelId`. Publishing only the generic pair therefore left the settings
 * field and the chat footer showing whatever stale value the page still held — the phone had stored
 * `unsloth/Qwen3.8-Flash-Next-GGUF` while the footer went on saying `scribe_v2`, which is indistinguishable from a
 * save that never happened.
 */
function modelIdFields(providerId: string, modelId: string): Record<string, unknown> {
	const fields: Record<string, unknown> = {
		actModeApiModelId: modelId,
		planModeApiModelId: modelId,
	};
	for (const key of providerSlotKeys(MODEL_ID_KEYS_BY_PROVIDER, providerId)) {
		fields[`actMode${key}`] = modelId;
		fields[`planMode${key}`] = modelId;
	}
	return fields;
}

/**
 * The selection in the flat shape the webview's settings screens read.
 *
 * `apiProvider` plus both mode-specific pairs, because different panels read different keys (the API provider
 * dropdown reads `apiProvider`; the model picker reads `actModeApiModelId`). The key is included: the desktop host
 * puts it in its state too, and a settings field that cannot show the stored value invites the user to type a second
 * one. It travels only to this app's own WebView — never to Logcat, which is what `providerStatus` is for.
 */
export function apiConfigurationForWebview(
	selection: HostProviderSelection | undefined,
): Record<string, unknown> | undefined {
	if (!selection) {
		return undefined;
	}
	return {
		apiProvider: selection.providerId,
		actModeApiProvider: selection.providerId,
		planModeApiProvider: selection.providerId,
		...modelIdFields(selection.providerId, selection.modelId),
		// Readers that predate the per-provider split still look here.
		openAiModelId: selection.modelId,
		...(selection.apiKey ? { apiKey: selection.apiKey, openAiApiKey: selection.apiKey } : {}),
		...(selection.baseUrl ? { openAiBaseUrl: selection.baseUrl } : {}),
		...(selection.headers ? { openAiHeaders: selection.headers } : {}),
		...(selection.contextWindow ? { modelMaxContextTokens: selection.contextWindow } : {}),
		...(selection.maxOutputTokens ? { maxOutputTokens: selection.maxOutputTokens } : {}),
		...(selection.temperature !== undefined ? { temperature: selection.temperature } : {}),
	};
}

/**
 * A turn was requested with no usable provider. Surfaces as a task error in the transcript instead
 * of letting the SDK fail somewhere deep inside model construction.
 */
export class MissingProviderError extends Error {
	constructor() {
		super(
			"No model is configured on this device. Write provider.json " +
				'{ "providerId": "openai-compatible", "modelId": "…", "apiKey": "…", "baseUrl": "…" } ' +
				"into the app's files/host directory, then start a new task.",
		);
		this.name = "MissingProviderError";
	}
}

/** What a turn config is built from. `selection` is re-read per turn so edits take effect at once. */
export interface TurnConfigDeps {
	/** Current selection, or undefined/null when nothing usable is configured. */
	selection(): HostProviderSelection | undefined | null;
	/** Where the agent's file and shell tools operate. */
	workspaceRoot: string;
	/** Cline's system prompt; without it the model gets no tool-use instructions at all. */
	systemPrompt?(context: HostSystemPromptContext): string;
	/** How the session should reach the network. Omit to let the SDK use its own `fetch`. */
	fetch?: HostFetch;
	/**
	 * The Plan/Act selection, re-read per turn. The composer's mode toggle and the settings panel's Mode
	 * row write it into host state, and this is the only path that carries it into a session: a task's
	 * config feeds the system prompt, the runtime's tool preset and plan-mode guard, and the
	 * `<user_input mode="…">` stamp on every message. It used to be a static boot-time value that no
	 * caller ever passed, so every session ran act — a Plan-mode task got act's prompt and act's tools,
	 * and the toggle read as a no-op ("is plan mode even working?").
	 *
	 * Consumed at each task start (a new task, a resumed history task); a follow-up on a live
	 * conversation reuses the config the session was started with, the same boundary the desktop's
	 * per-task session factory has. Defaults to `act` when no reader is wired.
	 */
	mode?(): "plan" | "act" | undefined;
	/**
	 * Git shadow-repo checkpoints. Off by default on Android: they need a working git in the
	 * execution target, and a missing one would fail the turn for a feature the UI cannot restore.
	 */
	enableCheckpoints?: boolean;
	/**
	 * Auto-compaction, re-read per turn so the settings panel's toggle and strategy are picked up when
	 * the session is next (re)started — a new task or a resumed history task. Follow-ups on a live
	 * conversation reuse the config snapshotted at its start, the same boundary the desktop's per-task
	 * session factory has.
	 *
	 * This is the whole of a phone's context protection. `createContextCompactionPrepareTurn` answers
	 * `undefined` unless `compaction.enabled === true`, and the session's `prepareTurn` is then a no-op —
	 * so a conversation that grows past the model's window is rejected by the provider with nothing to
	 * fall back on, and the runtime reports "there is no conversation history to compact". That message is
	 * a lie in this case: the history was there, compaction was simply never configured. Both halves of the
	 * setting already live in host state (`useAutoCondense`, `compactionStrategy`); nothing read them.
	 */
	compaction?(): { enabled: boolean; strategy?: "basic" | "agentic" } | undefined;
	/**
	 * Tools contributed per turn beyond the built-ins — in practice MCP tools, read from a cache because `start()` calls
	 * this synchronously and a `tools/list` round trip cannot happen mid-message. A thunk rather than an array so a server
	 * connected after boot still contributes to the next message.
	 */
	extraTools?(): readonly unknown[];
	/**
	 * Tell the SDK not to load MCP servers from the settings file for this session.
	 *
	 * Android runs one MCP client — the host runtime, whose transport is the bridged `fetch` — and feeds its tools in through
	 * `extraTools`. The SDK's own settings-backed loader builds a client factory without a fetch and cannot open a socket from
	 * this runtime, so leaving it on means every turn waits out that server's timeout (30 s by default) before the first model
	 * request, then proceeds with no MCP tools. Verified on device: `MCP request to "loopback" (connect) timed out after 30s`
	 * while the host runtime had already listed the same server's tools in under a second.
	 */
	disableSettingsMcp?: boolean;
}

/**
 * Build the `start()` config factory the agent adapter calls per message.
 *
 * The shape follows the VS Code host's session factory: provider fields at the top level *and* in
 * `providerConfig`, because different parts of the SDK read each. Credentials appear only when
 * present, so the SDK's own stored provider settings stay authoritative when they exist.
 */
/**
 * The model's declared capabilities, in the shape the SDK budgets context against.
 *
 * `knownModels[modelId]` is what stops a 8K GGUF being treated like a 128K endpoint: with nothing declared, the
 * SDK uses its provider default and the conversation only fails once the provider rejects the request. Returns
 * nothing when the file declares no sizes at all, so the SDK's own catalog stays in charge.
 */
function modelInfoRecord(selection: HostProviderSelection): Record<string, unknown> {
	const info: Record<string, unknown> = {
		id: selection.modelId,
		...(selection.contextWindow ? { contextWindow: selection.contextWindow } : {}),
		...(selection.maxInputTokens ? { maxInputTokens: selection.maxInputTokens } : {}),
		...(selection.maxOutputTokens ? { maxTokens: selection.maxOutputTokens } : {}),
		// The vision override in the SDK's own spelling: `toSdkModelInfo` turns `supportsImages` into the
		// `images` capability, which is what gates sending images to the model at all.
		...(selection.supportsVision !== undefined ? { supportsImages: selection.supportsVision } : {}),
	};
	return Object.keys(info).length > 1 ? { knownModels: { [selection.modelId]: info } } : {};
}

export function buildTurnConfig(deps: TurnConfigDeps): () => Record<string, unknown> {
	return () => {
		const selection = deps.selection() ?? undefined;
		if (!selection) {
			throw new MissingProviderError();
		}
		const mode = deps.mode?.() ?? "act";
		const workspaceRoot = deps.workspaceRoot;
		const prompt = deps.systemPrompt?.({ workspaceRoot, mode, providerId: selection.providerId });

		// Request-shaping options the SDK reads off both the session config and `providerConfig`, so they are
		// spread into each — the same reason credentials are duplicated there.
		const modelOptions: Record<string, unknown> = {
			...(selection.headers ? { headers: selection.headers } : {}),
			...(selection.maxOutputTokens ? { maxTokensPerTurn: selection.maxOutputTokens } : {}),
			...(selection.temperature !== undefined ? { temperature: selection.temperature } : {}),
			...(selection.thinking !== undefined ? { thinking: selection.thinking } : {}),
			...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
			...modelInfoRecord(selection),
		};

		return {
			providerId: selection.providerId,
			modelId: selection.modelId,
			...(selection.apiKey ? { apiKey: selection.apiKey } : {}),
			...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}),
			...modelOptions,
			providerConfig: {
				providerId: selection.providerId,
				modelId: selection.modelId,
				...(selection.apiKey ? { apiKey: selection.apiKey } : {}),
				...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}),
				...modelOptions,
				// Where the SDK's gateway looks for a host-provided transport (Android supplies a bridged one).
				...(deps.fetch ? { fetch: deps.fetch } : {}),
			},
			cwd: workspaceRoot,
			workspaceRoot,
			...(prompt ? { systemPrompt: prompt } : {}),
			enableTools: true,
			// MCP tools ride the same per-turn config as everything else. Empty is omitted rather than sent as `[]`:
			// an explicit empty list tells the runtime "no contributed tools", which is not the same as no opinion.
			...(() => {
				const extraTools = deps.extraTools?.() ?? [];
				return extraTools.length > 0 ? { extraTools } : {};
			})(),
			// One MCP client per device: the host runtime's, whose tools arrived above.
			...(deps.disableSettingsMcp ? { disableMcpSettingsTools: true } : {}),
			checkpoint: { enabled: deps.enableCheckpoints ?? false },
			// Context compaction, only when the user has auto-condense on. Omitted rather than sent as
			// `{ enabled: false }`: the SDK's prepareTurn keys off `enabled === true` either way, and a
			// missing key leaves the session with no compaction opinion instead of a refused one.
			...(() => {
				const compaction = deps.compaction?.();
				if (!compaction?.enabled) {
					return {};
				}
				return {
					compaction: {
						enabled: true,
						...(compaction.strategy ? { strategy: compaction.strategy } : {}),
					},
				};
			})(),
			// Sub-agents and agent teams need a hub the phone does not run.
			enableSpawnAgent: false,
			enableAgentTeams: false,
			mode,
		};
	};
}

/** Redacted view of a selection, safe for logs, status probes and app diagnostics. */
export interface HostProviderStatus {
	configured: boolean;
	providerId?: string;
	modelId?: string;
	baseUrl?: string;
	/** How a credential was supplied — never its value. */
	credential?: "provided" | "none";
	/** Declared model limits, when the file sets them: the usual cause of mystery context-overflow failures. */
	contextWindow?: number;
	maxOutputTokens?: number;
}

export function providerStatus(
	selection: HostProviderSelection | undefined | null,
): HostProviderStatus {
	if (!selection) {
		return { configured: false, credential: "none" };
	}
	return {
		configured: true,
		providerId: selection.providerId,
		modelId: selection.modelId,
		...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}),
		credential: selection.apiKey ? "provided" : "none",
		...(selection.contextWindow ? { contextWindow: selection.contextWindow } : {}),
		...(selection.maxOutputTokens ? { maxOutputTokens: selection.maxOutputTokens } : {}),
	};
}

