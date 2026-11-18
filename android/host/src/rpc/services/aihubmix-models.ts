/**
 * AIhubmix's model list (`ModelsService/getAihubmixModels`).
 *
 * Every other picker in the settings screen reads the SDK catalog; AIhubmix does not. Its panel calls this RPC, and the
 * desktop answers it from AIhubmix's own public endpoint, which returns a plain array under `{ success, data }` rather
 * than the `{ "<model-id>": … }` map every gateway hands back — so the rows have to be keyed here. Unanswered on Android
 * the panel had nothing but whatever id was already typed in, which made the provider impossible to select.
 *
 * The request goes out through the app's HTTP bridge for the same reason all provider traffic does: this runtime's own
 * sockets never fire (see `net/http-bridge.ts`, and boot.js installing that bridge as `globalThis.fetch`). No key is
 * sent — the list is public, and a stored AIhubmix key must not ride along to an endpoint that did not ask for it.
 */

import type { HostFetch } from "../../agent/provider-config";
import type { RpcRouter } from "../router";

/** The model browser AIhubmix's own app uses. `tag=coding` is what the desktop asks for. */
const AIHUBMIX_MODELS_URL = "https://aihubmix.com/call/mdl_info_platform?tag=coding";

/** Defaults the desktop applies when a row omits them, so a sparse row still produces a usable picker entry. */
const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_CONTEXT_WINDOW = 128000;

/** The part of the bridged `Response` this handler reads (see `net/http-bridge.ts`). */
interface BridgeResponse {
	ok?: boolean;
	status?: number;
	json(): Promise<unknown>;
}

function text(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** A usable positive whole, so a `null` or `"128k"` field falls back to the default instead of poisoning budgets. */
function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Prices are zero-meaningful, so unlike token counts only a non-number counts as missing. */
function price(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A field that may be an array of strings, flattened for capability matching. */
function words(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * `{ success, data: [{ model, max_output, context_window, modalities, features, pricing, … }] }` → the keyed map.
 *
 * Field names and fallbacks match the desktop handler so both hosts report the same numbers for the same row; capability
 * detection reads `modalities` and `features` together because AIhubmix uses both spellings across its catalog
 * (`vision` / `image`, `thinking`). A row with no model id is dropped: it cannot be selected, and an empty key in the map
 * renders as a blank option that does nothing when tapped.
 */
export function aihubmixModelRows(payload: unknown): Record<string, Record<string, unknown>> {
	const body = (payload ?? {}) as { success?: unknown; data?: unknown };
	const rows = Array.isArray(body.data) ? body.data : [];
	if (body.success === false || rows.length === 0) {
		return {};
	}

	const models: Record<string, Record<string, unknown>> = {};
	for (const entry of rows) {
		const row = (entry ?? {}) as Record<string, unknown>;
		const modelId = text(row.model);
		if (!modelId) {
			continue;
		}
		const pricing = (row.pricing ?? {}) as Record<string, unknown>;
		const input = price(pricing.input);
		const cacheRead = price(pricing.cache_read);
		const cacheRatio = typeof row.cache_ratio === "number" ? row.cache_ratio : undefined;
		const capabilities = [...words(row.modalities), ...words(row.features)];
		models[modelId] = {
			maxTokens: positiveInt(row.max_output) ?? DEFAULT_MAX_TOKENS,
			contextWindow: positiveInt(row.context_window) ?? DEFAULT_CONTEXT_WINDOW,
			supportsImages: capabilities.includes("vision") || capabilities.includes("image"),
			// A cache ratio of 1 means "billed like input" — no discount, nothing to model. A read price that differs from
			// the input price is the other way this payload says the same thing.
			supportsPromptCache:
				(cacheRatio !== undefined && cacheRatio !== 1) ||
				(cacheRead !== undefined && input !== undefined && cacheRead !== input),
			supportsReasoning: capabilities.includes("thinking") || capabilities.includes("reasoning"),
			inputPrice: input ?? 0,
			outputPrice: price(pricing.output) ?? 0,
			cacheWritesPrice: price(pricing.cache_write) ?? 0,
			cacheReadsPrice: cacheRead ?? 0,
			description: text(row.desc_en) ?? text(row.desc) ?? "",
		};
	}
	return models;
}

export function registerAihubmixModels(
	router: RpcRouter,
	deps: { fetch?: HostFetch; log(message: string): void },
): void {
	/* A failure rejects instead of answering `{ models: {} }`, unlike the desktop handler that swallows it into an empty
	 * map. The panel overwrites its list with whatever comes back — including nothing — so an empty answer quietly deletes
	 * the models a user could still pick, while a rejection is caught by the page and leaves its seeded list up.
	 */
	router.registerUnary("ModelsService", "getAihubmixModels", async () => {
		if (!deps.fetch) {
			throw new Error("This host has no HTTP bridge, so it cannot reach AIhubmix's model list.");
		}
		let response: BridgeResponse;
		try {
			response = (await deps.fetch(AIHUBMIX_MODELS_URL, {})) as BridgeResponse;
		} catch (error) {
			deps.log(`[models] aihubmix request failed: ${String(error)}`);
			throw new Error(`Could not reach AIhubmix: ${String((error as Error)?.message ?? error)}`);
		}
		if (!response?.ok) {
			const status = String(response?.status ?? "?");
			deps.log(`[models] aihubmix responded ${status}`);
			throw new Error(`AIhubmix's model endpoint responded ${status}.`);
		}
		const models = aihubmixModelRows(await response.json());
		deps.log(`[models] aihubmix: ${Object.keys(models).length} model(s)`);
		return { models };
	});
}
