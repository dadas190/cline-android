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

import type { HostFetch, HostProviderSelection } from "../../agent/provider-config";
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
	log(message: string): void;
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

/** Ids that mean the same endpoint family. `openai-compatible` is our spelling of the SDK's `openai`. */
const PROVIDER_FAMILY: Record<string, string> = {
	openai: "openai",
	"openai-compatible": "openai",
	ollama: "ollama",
	"lm-studio": "ollama",
	lmstudio: "ollama",
};

function providerFamily(providerId: string | undefined): string | undefined {
	return providerId ? PROVIDER_FAMILY[providerId.trim().toLowerCase()] : undefined;
}

/** True when both ids name the same provider, so config for one answers a question about the other. */
export function sameProvider(stored: string | undefined, requested: string | undefined): boolean {
	if (!stored || !requested) {
		return false;
	}
	const storedFamily = providerFamily(stored);
	return storedFamily !== undefined ? storedFamily === providerFamily(requested) : stored === requested;
}

/** `ProviderConfigResponse` without the secret: length only, plus what is selected per mode. */
export function providerConfigResponse(
	selection: HostProviderSelection | undefined,
	requestedProviderId: string,
): Record<string, unknown> {
	if (!selection || !sameProvider(selection.providerId, requestedProviderId)) {
		// Not this provider's config. Empty fields are honest here, and they keep the panel from editing one
		// provider's endpoint into another provider's record.
		return {
			providerId: requestedProviderId,
			apiKeyLength: 0,
			hasAccessToken: false,
			hasRefreshToken: false,
		};
	}
	const modelInfo = {
		...(selection.contextWindow ? { contextWindow: selection.contextWindow } : {}),
		...(selection.maxInputTokens ? { maxInputTokens: selection.maxInputTokens } : {}),
		...(selection.maxOutputTokens ? { maxTokens: selection.maxOutputTokens } : {}),
		...(selection.temperature !== undefined ? { temperature: selection.temperature } : {}),
	};
	const committed = {
		providerId: selection.providerId,
		modelId: selection.modelId,
		...(Object.keys(modelInfo).length > 0 ? { modelInfo } : {}),
	};
	return {
		providerId: requestedProviderId,
		...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}),
		...(selection.headers ? { headers: selection.headers } : {}),
		apiKeyLength: selection.apiKey?.length ?? 0,
		hasAccessToken: false,
		hasRefreshToken: false,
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
		next.reasoningEffort = effort === "low" || effort === "medium" || effort === "high" ? effort : undefined;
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

export function registerModelsService(router: RpcRouter, deps: ModelsServiceDeps): void {
	router.registerUnary("ModelsService", "readProviderConfig", (message: { value?: string }) =>
		providerConfigResponse(deps.selection(), message?.value?.trim() || ""),
	);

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
				// Switching providers. The previous model id is kept because a config with no model cannot be saved
				// at all — the alternative is losing the base URL the user just typed. The panel shows the stale id,
				// and this line says why.
				deps.log(`[models] switching provider ${stored.providerId} -> ${providerId}; re-pick the model`);
			}
			await deps.persist({
				...patchFromWriteProviderConfig(message?.patch),
				providerId,
			});
			return providerConfigResponse(deps.selection(), providerId);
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

	// No catalog behind this yet, so answer `unknown`: the webview renders a neutral placeholder rather than
	// inventing a context window that budget maths would then trust.
	router.registerUnary("ModelsService", "resolveModelInfo", (message: { providerId?: string; modelId?: string }) => {
		const providerId = message?.providerId?.trim() ?? "";
		const requested = message?.modelId?.trim() ?? "";
		const stored = deps.selection();
		const known =
			stored && sameProvider(stored.providerId, providerId) && (!requested || requested === stored.modelId)
				? stored
				: undefined;
		if (!known) {
			return { providerId, modelId: requested, source: "unknown" };
		}
		return {
			providerId,
			modelId: known.modelId,
			source: "config",
			modelInfo: {
				...(known.contextWindow ? { contextWindow: known.contextWindow } : {}),
				...(known.maxOutputTokens ? { maxTokens: known.maxOutputTokens } : {}),
			},
		};
	});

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
}
