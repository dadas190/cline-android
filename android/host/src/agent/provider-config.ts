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
	/** Ask a capable model to reason, and how hard. */
	thinking?: boolean;
	reasoningEffort?: "low" | "medium" | "high";
}

/** Everything the system prompt builder needs; mirrors `ClineSystemPromptOptions`. */
export interface HostSystemPromptContext {
	workspaceRoot: string;
	mode: "plan" | "act";
	providerId?: string;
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
function reasoningEffort(value: unknown): "low" | "medium" | "high" | undefined {
	return value === "low" || value === "medium" || value === "high" ? value : undefined;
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
const BASE_URL_KEYS_BY_PROVIDER: Record<string, readonly string[]> = {
	openai: ["openAiBaseUrl"],
	"openai-compatible": ["openAiBaseUrl"],
	ollama: ["ollamaBaseUrl", "openAiBaseUrl"],
	"lm-studio": ["lmStudioBaseUrl", "openAiBaseUrl"],
	anthropic: ["anthropicBaseUrl"],
};

/**
 * Model-id fields per provider, **capitalised and without the mode prefix** (they get `actMode`/`planMode` glued on,
 * so `OpenAiModelId` becomes `actModeOpenAiModelId`). The generic `ApiModelId` is always tried last.
 */
const MODEL_ID_KEYS_BY_PROVIDER: Record<string, readonly string[]> = {
	openai: ["OpenAiModelId"],
	"openai-compatible": ["OpenAiModelId"],
	ollama: ["OllamaModelId"],
	"lm-studio": ["LmStudioModelId"],
};

/** Secret slots per provider; `apiKey` is the shared one and always tried last. */
const API_KEY_KEYS_BY_PROVIDER: Record<string, readonly string[]> = {
	openai: ["openAiApiKey"],
	"openai-compatible": ["openAiApiKey"],
	ollama: ["ollamaApiKey"],
	"lm-studio": ["ollamaApiKey"],
	anthropic: ["apiKey", "anthropicApiKey"],
};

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
		? (MODEL_ID_KEYS_BY_PROVIDER[providerId] ?? [])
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

	const baseUrlKeys = providerId ? BASE_URL_KEYS_BY_PROVIDER[providerId] : undefined;
	let baseUrl: string | undefined;
	for (const key of baseUrlKeys ?? ["openAiBaseUrl"]) {
		baseUrl = text(options?.[key]);
		if (baseUrl) {
			break;
		}
	}

	const apiKeyKeys = providerId ? (API_KEY_KEYS_BY_PROVIDER[providerId] ?? []) : [];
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
	for (const key of MODEL_ID_KEYS_BY_PROVIDER[providerId] ?? []) {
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
	/** Defaults to `act`: the phone has no plan-mode UI yet, and every tool call is gated anyway. */
	mode?: "plan" | "act";
	/**
	 * Git shadow-repo checkpoints. Off by default on Android: they need a working git in the
	 * execution target, and a missing one would fail the turn for a feature the UI cannot restore.
	 */
	enableCheckpoints?: boolean;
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
	};
	return Object.keys(info).length > 1 ? { knownModels: { [selection.modelId]: info } } : {};
}

export function buildTurnConfig(deps: TurnConfigDeps): () => Record<string, unknown> {
	return () => {
		const selection = deps.selection() ?? undefined;
		if (!selection) {
			throw new MissingProviderError();
		}
		const mode = deps.mode ?? "act";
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

