/**
 * `ModelsService` handlers: the provider settings panel, and a real model listing.
 *
 * The settings screen is driven by `useProviderConfig`, which reads through `readProviderConfig` and writes through
 * `writeProviderConfig` / `commitModelSelection` — *not* through the state snapshot. So without these three the API
 * panel opens with empty fields and every edit fails, whatever else works; and without `refreshOpenAiModels` the model
 * dropdown has nothing to show, which is why configuring a phone meant pushing a file over adb.
 *
 * Everything here ends in one place: a patch onto `HostProviderSelection`, handed to `persist`, which writes
 * provider.json and republishes the snapshot. Two shapes are worth knowing before editing:
 *
 * - The response is **redacted by design**: `apiKeyLength`, never the key. The panel only needs to know a key exists
 *   (so it can show "stored" instead of an empty field).
 * - A provider id is matched by **family**: the panel opens for `"openai"` or for any id it does not recognise
 *   (`"openai-compatible"` lands in the latter group), while the SDK's selection may hold either spelling. Comparing
 *   them literally would show a configured device as unconfigured.
 */

import { sameProvider } from "../../agent/provider-config";
import type { HostFetch, HostProviderSelection } from "../../agent/provider-config";
import { registerAihubmixModels } from "./aihubmix-models";
import type { RpcRouter } from "../router";

export interface ModelsServiceDeps {
	/** What is configured right now, or undefined when nothing usable is. */
	selection(): HostProviderSelection | undefined;
	/**
	 * Merge a patch into the stored config and publish the new snapshot. Throws with a user-readable message when the
	 * result would be unusable or the write failed — an error frame beats a panel that looks saved.
	 */
	/** Writes a patch to disk. May be async: filling in a provider's default model reads the registry. */
	persist(patch: Partial<HostProviderSelection>): void | Promise<void>;
	/** The bridged fetch. Provider HTTP must go through the app, so a listing has to as well. */
	fetch?: HostFetch;
	/**
	 * Every provider the device can be pointed at, straight from the SDK's provider registry inside the core bundle.
	 * Omit it only when no core bundle is loaded; the picker then shows "no providers" instead of an error frame.
	 */
	listProviders?(): Promise<readonly HostProviderListing[]>;
	/**
	 * A provider's model list, from the SDK catalog inside the core bundle.
	 *
	 * This is what the reused webview's pickers read (`useProviderModels` → `ModelsService/resolveProviderModels`), and
	 * for some providers it is the only way in: ClinePass ids are its own namespace (`cline-pass/kimi-k3.1-pro`) and its
	 * settings screen renders a card per catalog entry with no manual-entry field, so an unanswered RPC left the panel
	 * with nothing to select at all. Omit it on a host with no core bundle and `resolveProviderModels` answers `ok:false`
	 * — the honest "no catalog", which the page shows as a load error rather than a silently empty list.
	 */
	providerModels?(providerId: string, options?: { forceRefresh?: boolean }): Promise<HostProviderModels>;
	/**
	 * Cline's curated lists (recommended / free / ClinePass), for the featured cards on the Cline and ClinePass panels.
	 * Omit it and those cards fall back to the list bundled in the webview.
	 */
	clineRecommendedModels?(): Promise<HostClineRecommendedModels>;
	/**
	 * Whether a provider has credentials stored outside this host's own file — in practice the Cline account's OAuth
	 * token, which backs both `cline` and `cline-pass`. Without it the panel can only ever report "not signed in", so an
	 * account-backed provider looks broken next to a Sign-in button that has already been pressed.
	 */
	storedAuth?(providerId: string): HostStoredAuth;
	log(message: string): void;
}

/** What `ProviderSettingsManager` holds for a provider, minus the secret itself. */
export interface HostStoredAuth {
	accessToken?: boolean;
	refreshToken?: boolean;
	accountId?: string;
}

/** One model row, in the subset of `OpenRouterModelInfo` this host can answer from the catalog. */
export interface HostModelInfo {
	name?: string;
	description?: string;
	contextWindow?: number;
	maxTokens?: number;
	supportsImages?: boolean;
	supportsReasoning?: boolean;
	supportsPromptCache?: boolean;
	inputPrice?: number;
	outputPrice?: number;
	cacheReadsPrice?: number;
	cacheWritesPrice?: number;
}

/** A provider's catalog as the picker needs it. */
export interface HostProviderModels {
	models: Record<string, HostModelInfo>;
	defaultModelId?: string;
	/** Where the list came from ("catalog", "bundled"); logged, never interpreted by the page. */
	source?: string;
}

/** One row of Cline's curated lists. */
export interface HostRecommendedModel {
	id: string;
	name?: string;
	description?: string;
	tags?: string[];
}

/** `ClineRecommendedModelsResponse`'s payload as the core bundle hands it over. */
export interface HostClineRecommendedModels {
	recommended?: readonly HostRecommendedModel[];
	free?: readonly HostRecommendedModel[];
	clinePass?: readonly HostRecommendedModel[];
}

/**
 * One row of the settings screen's provider picker. Field names match `ProviderListing` in
 * `proto/cline/models.proto` on purpose, so answering the page is a filter rather than a translation.
 */
export interface HostProviderListing {
	id: string;
	name: string;
	defaultModelId?: string;
	protocol?: string;
	allowsCustomModelIds?: boolean;
	usageCostDisplay?: string;
}

/**
 * Shape a registry listing into `ProviderListingsResponse`, dropping rows the page could not render.
 *
 * The entries cross a bundle boundary (core → host), so nothing here trusts the shape it was handed: an entry with no
 * id or no name would land in the picker as a blank row that selects nothing, which is worse than not showing it.
 */
export function providerListingResponse(
	entries: readonly HostProviderListing[] | undefined,
): { providers: HostProviderListing[] } {
	const providers: HostProviderListing[] = [];
	for (const entry of entries ?? []) {
		const id = typeof entry?.id === "string" ? entry.id.trim() : "";
		if (!id) {
			continue;
		}
		const name = typeof entry?.name === "string" ? entry.name.trim() : "";
		providers.push({
			id,
			name: name || id,
			...(typeof entry.defaultModelId === "string" && entry.defaultModelId.trim()
				? { defaultModelId: entry.defaultModelId.trim() }
				: {}),
			...(typeof entry.protocol === "string" && entry.protocol.trim() ? { protocol: entry.protocol.trim() } : {}),
			// A provider whose model list cannot be fetched here has to accept a typed-in model id, or the panel can
			// never be completed; `allowsCustomModelIds` is what unlocks that text field. Default it on rather than
			// off so a registry that omits the flag cannot strand the form.
			allowsCustomModelIds: entry.allowsCustomModelIds ?? true,
			usageCostDisplay: entry.usageCostDisplay === "hide" ? "hide" : "show",
		});
	}
	return { providers };
}

/**
 * Ids that mean the same endpoint family (`openai-compatible` is our spelling of the SDK's `openai`).
 *
 * Lives with the selection model in `agent/provider-config.ts`, because that is where a save decides which stored
 * config it belongs to; re-exported here so the panel's "is this the provider I asked about?" check and the profile
 * map can never disagree about what "same provider" means.
 */
export { sameProvider } from "../../agent/provider-config";

/** `ProviderConfigResponse` without the secret: length only, plus what is selected per mode. */
export function providerConfigResponse(
	selection: HostProviderSelection | undefined,
	requestedProviderId: string,
	/** Credentials held outside this host's file — the Cline account token behind `cline` / `cline-pass`. */
	auth?: HostStoredAuth,
): Record<string, unknown> {
	if (!selection || !sameProvider(selection.providerId, requestedProviderId)) {
		// Not this provider's config. Empty fields are honest here, and they keep the panel from editing one
		// provider's endpoint into another provider's record. The account token is still reported: it belongs to the
		// account, not to whichever endpoint was last configured, and the ClinePass panel decides whether to show a
		// sign-in prompt off exactly this field.
		return {
			providerId: requestedProviderId,
			apiKeyLength: 0,
			hasAccessToken: auth?.accessToken === true,
			hasRefreshToken: auth?.refreshToken === true,
			...(auth?.accountId ? { accountId: auth.accountId } : {}),
		};
	}
	const modelInfo = {
		...(selection.contextWindow ? { contextWindow: selection.contextWindow } : {}),
		...(selection.maxInputTokens ? { maxInputTokens: selection.maxInputTokens } : {}),
		...(selection.maxOutputTokens ? { maxTokens: selection.maxOutputTokens } : {}),
		...(selection.temperature !== undefined ? { temperature: selection.temperature } : {}),
	};
	// What the panel committed as per-model overrides. The vision toggle lives here on the wire
	// (`CommittedModelSelection.overrides`), so a saved override has to come back through it or the
	// checkbox snaps back to the catalog's answer on the next read.
	const overrides = {
		...(selection.supportsVision !== undefined ? { supportsVision: selection.supportsVision } : {}),
	};
	const committed = {
		providerId: selection.providerId,
		modelId: selection.modelId,
		...(Object.keys(modelInfo).length > 0 ? { modelInfo } : {}),
		...(Object.keys(overrides).length > 0 ? { overrides } : {}),
	};
	return {
		providerId: requestedProviderId,
		...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}),
		...(selection.headers ? { headers: selection.headers } : {}),
		apiKeyLength: selection.apiKey?.length ?? 0,
		hasAccessToken: auth?.accessToken === true,
		hasRefreshToken: auth?.refreshToken === true,
		...(auth?.accountId ? { accountId: auth.accountId } : {}),
		// The host keeps one model for both modes; reporting it twice is what a panel expects from a provider
		// that does not separate them.
		...(selection.modelId ? { planSelection: committed, actSelection: committed } : {}),
		...(selection.contextWindow ? { contextWindow: selection.contextWindow } : {}),
		...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
	};
}

/** `WriteProviderConfigPatch` as it arrives over the bridge. */
interface WriteProviderConfigPatchShape {
	apiKey?: string | null;
	baseUrl?: string | null;
	headers?: Record<string, string> | null;
	clearHeaders?: boolean | null;
	contextWindow?: number | null;
	reasoning?: { enabled?: boolean | null; effort?: string | null } | null;
	clearReasoning?: boolean | null;
}

/**
 * Map a settings write onto a selection patch.
 *
 * Only fields the request carries are touched — `mergeProviderSelection` fills the rest from disk, so editing the base
 * URL cannot drop the key. `clearHeaders` / `clearReasoning` are explicit clears on the wire (absent means "leave
 * alone", an empty map means "replace with nothing"), which is why they set a key to undefined rather than omitting it.
 */
export function patchFromWriteProviderConfig(
	patch: WriteProviderConfigPatchShape | undefined,
): Partial<HostProviderSelection> {
	if (!patch) {
		return {};
	}
	const next: Partial<HostProviderSelection> = {};
	if (typeof patch.apiKey === "string") {
		next.apiKey = patch.apiKey.trim();
	}
	if (typeof patch.baseUrl === "string") {
		next.baseUrl = patch.baseUrl.trim();
	}
	if (patch.clearHeaders) {
		next.headers = undefined;
	} else if (patch.headers && typeof patch.headers === "object") {
		const headers = Object.fromEntries(
			Object.entries(patch.headers).filter(([, value]) => typeof value === "string" && value.trim().length > 0),
		);
		next.headers = Object.keys(headers).length > 0 ? headers : undefined;
	}
	// A zero context window means "clear the setting" on the wire — but only when the request mentioned it at all.
	// Writing the key unconditionally would let an API-key edit wipe a context window the panel never showed.
	if (patch.contextWindow !== undefined && patch.contextWindow !== null) {
		next.contextWindow = patch.contextWindow > 0 ? patch.contextWindow : undefined;
	}
	if (patch.clearReasoning) {
		next.thinking = false;
		next.reasoningEffort = undefined;
	} else if (patch.reasoning) {
		const effort = typeof patch.reasoning.effort === "string" ? patch.reasoning.effort.trim() : "";
		next.thinking = patch.reasoning.enabled === true && effort !== "none";
		next.reasoningEffort = effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" ? effort : undefined;
	}
	return next;
}

/** `ModelOverrides` (the panel's per-model budgets) onto the selection knobs this host models. */
export function patchFromModelOverrides(
	overrides:
		| {
				maxTokens?: number | null;
				contextWindow?: number | null;
				temperature?: number | null;
				supportsVision?: boolean | null;
		  }
		| null
		| undefined,
): Partial<HostProviderSelection> {
	if (!overrides) {
		return {};
	}
	return {
		...(typeof overrides.maxTokens === "number" && overrides.maxTokens > 0
			? { maxOutputTokens: overrides.maxTokens }
			: {}),
		...(typeof overrides.contextWindow === "number" && overrides.contextWindow > 0
			? { contextWindow: overrides.contextWindow }
			: {}),
		...(typeof overrides.temperature === "number" && Number.isFinite(overrides.temperature)
			? { temperature: overrides.temperature }
			: {}),
		// The vision toggle's `false` is as authoritative as its `true`: it is the user saying this model
		// cannot see images, and dropping it would silently hand the catalog's answer back.
		...(typeof overrides.supportsVision === "boolean" ? { supportsVision: overrides.supportsVision } : {}),
	};
}

/** Strip trailing slashes: `<base>//models` is rejected by many servers even though chat completions work. */
function trimBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

/** The part of a `Response` this host uses; the bridged fetch synthesises it (see `net/http-bridge.ts`). */
export interface FetchResponseLike {
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
	text(): Promise<string>;
}

/** `{"data":[{"id":…}]}` (OpenAI and most gateways), tolerating `{models:[{name}]}` and a bare array. */
export function modelIdsFromOpenAiPayload(payload: unknown): string[] {
	const record = (payload ?? {}) as { data?: unknown; models?: unknown };
	const rows = Array.isArray(payload)
		? payload
		: Array.isArray(record.data)
			? (record.data as unknown[])
			: Array.isArray(record.models)
				? (record.models as unknown[])
				: [];
	const ids = rows
		.map((row) => {
			if (typeof row === "string") {
				return row.trim();
			}
			const entry = (row ?? {}) as { id?: unknown; name?: unknown };
			const value = typeof entry.id === "string" ? entry.id : typeof entry.name === "string" ? entry.name : "";
			return value.trim();
		})
		.filter((id) => id.length > 0);
	return [...new Set(ids)];
}

/** Ollama's `/api/tags`: `{"models":[{"name":"llama3.1:latest"}]}`, sorted like the desktop handler. */
export function modelIdsFromOllamaTags(payload: unknown): string[] {
	return modelIdsFromOpenAiPayload(payload).sort();
}

async function listModels(
	deps: ModelsServiceDeps,
	requestedBaseUrl: string | undefined,
	options: {
		path: string;
		providerId: string;
		parse(payload: unknown): string[];
		/** Local servers need no key by default; sending a stored one only risks leaking it to a different host. */
		useStoredAuth?: boolean;
	},
): Promise<string[]> {
	const stored = deps.selection();
	const baseUrl = trimBaseUrl(requestedBaseUrl || stored?.baseUrl || "");
	if (!baseUrl) {
		return [];
	}
	try {
		new URL(baseUrl);
	} catch {
		throw new Error(`"${baseUrl}" is not a valid base URL.`);
	}
	if (!deps.fetch) {
		throw new Error("This host has no HTTP bridge, so it cannot list models from the endpoint.");
	}
	const headers: Record<string, string> = { ...(stored?.headers ?? {}) };
	if (options.useStoredAuth !== false && stored?.apiKey) {
		headers.Authorization = `Bearer ${stored.apiKey}`;
	}
	const url = `${baseUrl}/${options.path.replace(/^\/+/, "")}`;
	const response = (await deps.fetch(url, { headers })) as FetchResponseLike;
	if (!response?.ok) {
		throw new Error(`${url} responded ${response?.status ?? "?"}. Check the base URL and API key.`);
	}
	const ids = options.parse(await response.json());
	deps.log(`[models] ${options.providerId}: ${ids.length} model(s) from ${url}`);
	return ids;
}

/**
 * The settings screen's per-provider "give me the whole list" RPCs, and the provider each one stands for.
 *
 * Each is a legacy door onto one piece of data. On the desktop they are one-line delegations to
 * `resolveProviderModelsRecord(controller, <providerId>)` — the SDK catalog — which this host already reaches through
 * `deps.providerModels`. The panels that call them (`OpenRouterModelPicker`, `VercelModelPicker`, `GroqModelPicker`,
 * `RequestyModelPicker`, `HicapModelPicker`, `HuggingFaceModelPicker`, and Baseten through the extension-state context)
 * build their dropdown out of this response alone, so an unanswered RPC there is not a degraded provider but one that
 * cannot be configured at all: the list stays empty and no model can be chosen.
 *
 * A table rather than seven near-identical handlers, because the behavior differs only by the provider id. Adding a
 * provider whose list comes from the catalog means one line here — never a new handler.
 */
export const CATALOG_MODEL_REFRESH_RPCS: ReadonlyArray<{ method: string; providerId: string }> = [
	{ method: "refreshOpenRouterModelsRpc", providerId: "openrouter" },
	{ method: "refreshVercelAiGatewayModelsRpc", providerId: "vercel-ai-gateway" },
	{ method: "refreshGroqModelsRpc", providerId: "groq" },
	{ method: "refreshBasetenModelsRpc", providerId: "baseten" },
	{ method: "refreshRequestyModels", providerId: "requesty" },
	{ method: "refreshHicapModels", providerId: "hicap" },
	{ method: "refreshHuggingFaceModels", providerId: "huggingface" },
];

export function registerModelsService(router: RpcRouter, deps: ModelsServiceDeps): void {
	/** Credentials this provider has outside `provider.json` — the Cline account token for `cline` / `cline-pass`. */
	const storedAuth = (providerId: string): HostStoredAuth | undefined => deps.storedAuth?.(providerId);

	router.registerUnary("ModelsService", "readProviderConfig", (message: { value?: string }) => {
		const providerId = message?.value?.trim() || "";
		return providerConfigResponse(deps.selection(), providerId, storedAuth(providerId));
	});

	router.registerUnary(
		"ModelsService",
		"writeProviderConfig",
		async (message: { providerId?: string; patch?: WriteProviderConfigPatchShape }) => {
			const providerId = message?.providerId?.trim() ?? "";
			if (!providerId) {
				throw new Error("providerId is required.");
			}
			const stored = deps.selection();
			if (stored && !sameProvider(stored.providerId, providerId)) {
				// Switching providers. Nothing carries across — a key or endpoint from another provider would be sent to
				// this one's servers — so the target starts from its own stored profile (or nothing) and needs its model
				// chosen. The provider being left keeps its settings, so switching back restores it.
				deps.log(`[models] switching provider ${stored.providerId} -> ${providerId}; re-pick the model`);
			}
			await deps.persist({
				...patchFromWriteProviderConfig(message?.patch),
				providerId,
			});
			return providerConfigResponse(deps.selection(), providerId, storedAuth(providerId));
		},
	);

	router.registerUnary(
		"ModelsService",
		"commitModelSelection",
		async (message: {
			providerId?: string;
			modelId?: string;
			overrides?: {
				maxTokens?: number | null;
				contextWindow?: number | null;
				temperature?: number | null;
				supportsVision?: boolean | null;
			} | null;
		}) => {
			const providerId = message?.providerId?.trim() ?? "";
			const modelId = message?.modelId?.trim() ?? "";
			if (!providerId || !modelId) {
				throw new Error("A provider and a model id are both required.");
			}
			await deps.persist({
				providerId,
				modelId,
				...patchFromModelOverrides(message?.overrides),
			});
			return {};
		},
	);

	router.registerUnary("ModelsService", "refreshOpenAiModels", async (message: { baseUrl?: string }) => ({
		values: await listModels(deps, message?.baseUrl, {
			path: "models",
			providerId: "openai-compatible",
			parse: modelIdsFromOpenAiPayload,
		}),
	}));

	router.registerUnary("ModelsService", "getOllamaModels", async (message: { value?: string }) => ({
		values: await listModels(deps, message?.value, {
			path: "api/tags",
			providerId: "ollama",
			parse: modelIdsFromOllamaTags,
			useStoredAuth: false,
		}),
	}));

	router.registerUnary("ModelsService", "getLmStudioModels", async (message: { value?: string }) => ({
		values: await listModels(deps, message?.value, {
			path: "api/v0/models",
			providerId: "lm-studio",
			parse: modelIdsFromOpenAiPayload,
			useStoredAuth: false,
		}),
	}));

	/* One model's metadata: the composer footer, the context-window ring and the cost line all read it through
	 * `useNormalizedApiConfiguration`.
	 *
	 * Precedence follows the desktop handler, minus its cache-then-await split (the bridge caches inside the core bundle,
	 * so one awaited call is the same thing): what this host has stored wins — those are the numbers the user typed into
	 * the overrides fields — then the SDK catalog fills the rest, and only then `unknown`. The catalog is worth asking
	 * because context window, output cap and prices are exactly what this host does *not* store, so without it a phone
	 * shows no context size for an OpenRouter or Groq model and the cost line stays blank.
	 *
	 * Two rules keep it honest: a requested id the catalog does not list is never answered with a different model (every
	 * provider you can point at a hand-typed id — openai-compatible, ollama, lm-studio — would otherwise report someone
	 * else's context window, which budget maths then trusts), and nothing here throws: the page reads a rejection as
	 * "still loading" and sits on a spinner, while `unknown` renders the neutral placeholder it was designed for.
	 */
	const catalogLookup = async (
		providerId: string,
		modelId: string,
	): Promise<{ modelId: string; row: HostModelInfo } | undefined> => {
		if (!deps.providerModels || !providerId) {
			return undefined;
		}
		try {
			const catalog = await deps.providerModels(providerId);
			const direct = modelId ? catalog?.models?.[modelId] : undefined;
			if (direct) {
				return { modelId, row: direct };
			}
			if (modelId) {
				return undefined;
			}
			const fallbackId = catalog?.defaultModelId?.trim() ?? "";
			const row = fallbackId ? catalog?.models?.[fallbackId] : undefined;
			return row ? { modelId: fallbackId, row } : undefined;
		} catch (error) {
			deps.log(`[models] resolveModelInfo ${providerId}/${modelId || "?"}: no catalog (${String(error)})`);
			return undefined;
		}
	};

	router.registerUnary(
		"ModelsService",
		"resolveModelInfo",
		async (message: { providerId?: string; modelId?: string }) => {
			const providerId = message?.providerId?.trim() ?? "";
			const requested = message?.modelId?.trim() ?? "";
			const stored = deps.selection();
			const known =
				stored && sameProvider(stored.providerId, providerId) && (!requested || requested === stored.modelId)
					? stored
					: undefined;
			if (known) {
				const needsCatalog = !known.contextWindow || !known.maxOutputTokens;
				const fromCatalog = needsCatalog ? await catalogLookup(providerId, known.modelId) : undefined;
				return {
					providerId,
					modelId: known.modelId,
					source: "config",
					modelInfo: {
						...(fromCatalog ? modelInfoRow(fromCatalog.row) : {}),
						// Stored overrides go last: they are what the user asked for, catalog defaults are only what the
						// provider would have picked.
						...(known.contextWindow ? { contextWindow: known.contextWindow } : {}),
						...(known.maxOutputTokens ? { maxTokens: known.maxOutputTokens } : {}),
					},
				};
			}
			const fromCatalog = await catalogLookup(providerId, requested);
			if (fromCatalog) {
				return { providerId, modelId: fromCatalog.modelId, source: "catalog", modelInfo: modelInfoRow(fromCatalog.row) };
			}
			return { providerId, modelId: requested, source: "unknown" };
		},
	);

	// The provider picker's list. The webview sources its whole provider list from this RPC (`useProviderListings`), so
	// without a handler the dropdown opens as an empty box and there is no way to name a provider on the device at all.
	// An empty list plus a log line is answered on purpose when the registry is missing or throws: the page renders that
	// as "no providers", while an error frame only reaches logcat and leaves the user staring at nothing.
	router.registerUnary("ModelsService", "listProviders", async () => {
		if (!deps.listProviders) {
			deps.log("[models] listProviders: no provider registry in this build (core bundle not attached)");
			return { providers: [] };
		}
		try {
			const response = providerListingResponse(await deps.listProviders());
			deps.log(`[models] listProviders: ${response.providers.length} provider(s) from the SDK registry`);
			return response;
		} catch (error) {
			deps.log(`[models] listProviders failed: ${String(error)}`);
			return { providers: [] };
		}
	});

	// The model pickers' data source (`useProviderModels`). Without it every dropdown is empty, which is survivable for
	// a provider whose ids you can type — and fatal for ClinePass, whose panel renders one card per catalog entry with
	// `allowsCustomIds: false`. A failure therefore answers `ok: false` with the message rather than throwing: the page
	// shows "couldn't load models" with a retry, while an error frame only reaches logcat.
	if (deps.providerModels) {
		router.registerUnary(
			"ModelsService",
			"resolveProviderModels",
			async (message: { providerId?: string; forceRefresh?: boolean; requestId?: string }) => {
				const providerId = message?.providerId?.trim() ?? "";
				if (!providerId) {
					throw new Error("providerId is required.");
				}
				const requestId = message?.requestId?.trim() ?? "";
				try {
					const catalog = await deps.providerModels!(providerId, {
						forceRefresh: message?.forceRefresh === true,
					});
					const response = providerModelsResponse(providerId, requestId, catalog);
					deps.log(
						`[models] resolveProviderModels ${providerId}: ${Object.keys(response.models).length} model(s)` +
							`${response.defaultModelId ? `, default ${response.defaultModelId}` : ""}`,
					);
					return response;
				} catch (error) {
					const reason = String((error as Error)?.message ?? error);
					deps.log(`[models] resolveProviderModels ${providerId} failed: ${reason}`);
					return {
						providerId,
						requestId,
						fetchedAt: Date.now(),
						ok: false,
						models: {},
						error: { kind: "unknown", message: reason },
					};
				}
			},
		);
	}

	// Cline's curated lists, which feed the featured cards on the Cline and ClinePass panels. Not answering is what left
	// those tabs blank; the page falls back to its bundled list when this comes back empty.
	if (deps.clineRecommendedModels) {
		router.registerUnary("ModelsService", "refreshClineRecommendedModelsRpc", async () => {
			try {
				const response = recommendedModelsResponse(await deps.clineRecommendedModels!());
				deps.log(
					`[models] cline recommended models: ${response.clinePass.length} ClinePass, ${response.free.length} free`,
				);
				return response;
			} catch (error) {
				deps.log(`[models] cline recommended models failed: ${String(error)}`);
				return { recommended: [], free: [], clinePass: [] };
			}
		});
	}

	/* The per-provider list refreshers named by `CATALOG_MODEL_REFRESH_RPCS`: one catalog call each, shaped as
	 * `OpenRouterCompatibleModelInfo`.
	 *
	 * A failure rejects rather than answering `{ models: {} }`, deliberately. Every caller seeds its dropdown from a
	 * bundled default and layers this response over it, so an empty map *replaces* what the panel already had with
	 * nothing, while a rejection is caught by the page and leaves that seed in place — which is also what the desktop does,
	 * since `resolveProviderModelsRecord` throws on a catalog error. The reason goes to logcat, the only place a host-side
	 * catalog failure can be seen at all.
	 */
	if (deps.providerModels) {
		for (const { method, providerId } of CATALOG_MODEL_REFRESH_RPCS) {
			router.registerUnary("ModelsService", method, async () => {
				try {
					const models = modelInfoRows(await deps.providerModels!(providerId));
					deps.log(`[models] ${method}: ${Object.keys(models).length} model(s) for ${providerId}`);
					return { models };
				} catch (error) {
					deps.log(`[models] ${method} (${providerId}) failed: ${String(error)}`);
					throw error;
				}
			});
		}
	}

	// AIhubmix is the one list here that the SDK catalog does not serve — it comes off AIhubmix's own public endpoint, so
	// it goes straight out through the app's HTTP bridge (`aihubmix-models.ts`).
	registerAihubmixModels(router, { ...(deps.fetch ? { fetch: deps.fetch } : {}), log: deps.log });
}
/** `ProviderModelsResponse` as this host answers it (field names match the proto's JSON spelling). */
export interface ProviderModelsResponseShape {
	providerId: string;
	requestId: string;
	configFingerprint: string;
	fetchedAt: number;
	ok: boolean;
	models: Record<string, Record<string, unknown>>;
	defaultModelId?: string;
	source?: string;
}

/**
 * A catalog's rows in the field names `OpenRouterModelInfo` carries, dropping rows and values the page cannot use.
 *
 * Two doors are built from it: `ProviderModelsResponse` (what `useProviderModels` reads) and the per-provider
 * `refreshXxxModelsRpc`s (`OpenRouterCompatibleModelInfo`), whose panels — OpenRouter, Vercel AI Gateway, Groq, Baseten,
 * Requesty, Hicap, Hugging Face — build their entire dropdown out of that map. Sharing the row shape is the point: a
 * model listed in one picker has to appear in the other with the same context window and prices, or the budget maths and
 * the reasoning-effort control disagree depending on which screen the user happened to open.
 */
/** One catalog row in the wire spelling, dropping values the page could not use (`0`/`NaN` token counts etc.). */
export function modelInfoRow(info: HostModelInfo): Record<string, unknown> {
	return {
		...(info.name ? { name: info.name } : {}),
		...(info.description ? { description: info.description } : {}),
		...(positiveNumber(info.contextWindow) !== undefined ? { contextWindow: info.contextWindow } : {}),
		...(positiveNumber(info.maxTokens) !== undefined ? { maxTokens: info.maxTokens } : {}),
		...(typeof info.supportsImages === "boolean" ? { supportsImages: info.supportsImages } : {}),
		...(typeof info.supportsReasoning === "boolean" ? { supportsReasoning: info.supportsReasoning } : {}),
		...(typeof info.supportsPromptCache === "boolean" ? { supportsPromptCache: info.supportsPromptCache } : {}),
		...(nonNegative(info.inputPrice) !== undefined ? { inputPrice: info.inputPrice } : {}),
		...(nonNegative(info.outputPrice) !== undefined ? { outputPrice: info.outputPrice } : {}),
		...(nonNegative(info.cacheReadsPrice) !== undefined ? { cacheReadsPrice: info.cacheReadsPrice } : {}),
		...(nonNegative(info.cacheWritesPrice) !== undefined ? { cacheWritesPrice: info.cacheWritesPrice } : {}),
	};
}

export function modelInfoRows(catalog: HostProviderModels | undefined): Record<string, Record<string, unknown>> {
	const models: Record<string, Record<string, unknown>> = {};
	for (const [modelId, info] of Object.entries(catalog?.models ?? {})) {
		if (!modelId || typeof info !== "object" || info === null) {
			continue;
		}
		models[modelId] = modelInfoRow(info);
	}
	return models;
}

/** Shape a catalog for `ProviderModelsResponse`, dropping rows and values the page could not use. */
export function providerModelsResponse(
	providerId: string,
	requestId: string,
	catalog: HostProviderModels,
): ProviderModelsResponseShape {
	const models = modelInfoRows(catalog);
	const defaultModelId = catalog?.defaultModelId?.trim();
	return {
		providerId,
		requestId,
		configFingerprint: "",
		fetchedAt: Date.now(),
		ok: true,
		models,
		...(defaultModelId ? { defaultModelId } : {}),
		...(catalog?.source ? { source: catalog.source } : {}),
	};
}

/** One card row of Cline's curated lists. */
interface RecommendedModelRow {
	id: string;
	name?: string;
	description?: string;
}

/** Shape the curated lists for `ClineRecommendedModelsResponse`, dropping rows with no id. */
export function recommendedModelsResponse(data: HostClineRecommendedModels): {
	recommended: RecommendedModelRow[];
	free: RecommendedModelRow[];
	clinePass: RecommendedModelRow[];
} {
	const list = (models: readonly HostRecommendedModel[] | undefined): RecommendedModelRow[] =>
		(models ?? [])
			.map((model): RecommendedModelRow | undefined => {
				const id = typeof model?.id === "string" ? model.id.trim() : "";
				if (!id) {
					return undefined;
				}
				return {
					id,
					...(model?.name ? { name: model.name } : {}),
					...(model?.description ? { description: model.description } : {}),
				};
			})
			.filter((entry): entry is RecommendedModelRow => entry !== undefined);
	return {
		recommended: list(data?.recommended),
		free: list(data?.free),
		clinePass: list(data?.clinePass),
	};
}

/** A usable token count, or nothing — a catalog row with `0` or `NaN` must not reach the page's budget maths. */
function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Prices are zero-meaningful (free models), so unlike token counts, zero is kept. */
function nonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

