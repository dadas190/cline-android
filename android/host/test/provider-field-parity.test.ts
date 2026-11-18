/**
 * Parity guard for the per-provider settings fields the reused webview reads and writes.
 *
 * `apps/vscode/webview-ui` does not keep one model id: each provider has its own field — ClinePass's panel reads and
 * writes `actModeClinePassModelId`, OpenRouter's `actModeOpenRouterModelId`, and so on (see `getModeSpecificFields` /
 * `syncModeConfigurations` in `settings/utils/providerUtils.ts`). A provider missing from this host's tables therefore
 * round-trips through nothing: the value it stores goes where nobody looks, and the value the panel writes is dropped.
 * That is exactly how ClinePass looked broken from both directions — a saved model that never appeared in the field or
 * the chat footer, and a model chosen in the panel that never reached disk.
 *
 * So every provider the page gives its own field must round-trip here too. The list is parsed from the webview rather
 * than restated, because restating it is what let the two drift in the first place.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { apiConfigurationForWebview, selectionFromApiConfigurationPatch } from "../src/agent/provider-config";

const here = dirname(fileURLToPath(import.meta.url));
const PROVIDER_UTILS = join(here, "../../../apps/vscode/webview-ui/src/components/settings/utils/providerUtils.ts");

/**
 * `syncModeConfigurations`' switch: which provider writes which model-id field.
 *
 * Only dedicated fields are returned. `planModeApiModelId` (AWS Bedrock) is the generic slot every unlisted provider
 * already uses, and a case that assigns nothing (`dify`, whose model lives in its own application) has no entry.
 */
function dedicatedModelFields(): Array<{ providerId: string; field: string }> {
	if (!existsSync(PROVIDER_UTILS)) {
		throw new Error(`Missing ${PROVIDER_UTILS} — the webview moved, and this guard needs to know where to.`);
	}
	const source = readFileSync(PROVIDER_UTILS, "utf8");
	const start = source.indexOf("export async function syncModeConfigurations");
	if (start < 0) {
		throw new Error("syncModeConfigurations not found in providerUtils.ts — the guard's parsing must be updated.");
	}
	const body = source.slice(start);

	const pairs: Array<{ providerId: string; field: string }> = [];
	for (const caseMatch of body.matchAll(/case "([^"]+)":/g)) {
		const providerId = caseMatch[1] ?? "";
		const rest = body.slice((caseMatch.index ?? 0) + (caseMatch[0]?.length ?? 0));
		const stop = rest.search(/\n\t\t(case |default:)/);
		const clause = stop >= 0 ? rest.slice(0, stop) : rest;
		for (const fieldMatch of clause.matchAll(/updates\.planMode([A-Z]\w*ModelId)\s*=/g)) {
			const field = fieldMatch[1] ?? "";
			if (field === "ApiModelId" || !providerId) {
				continue;
			}
			pairs.push({ providerId, field: `planMode${field}` });
		}
	}
	return pairs;
}

describe("webview model-id fields round-trip", () => {
	const pairs = dedicatedModelFields();

	it("finds the providers the page gives a field of their own", () => {
		// A parse that silently returned nothing would make this guard pass while every provider stayed broken.
		expect(pairs.length).toBeGreaterThan(10);
		const byProvider = new Map(pairs.map((pair) => [pair.providerId, pair.field]));
		expect(byProvider.get("cline-pass")).toBe("planModeClinePassModelId");
		expect(byProvider.get("cline")).toBe("planModeClineModelId");
		expect(byProvider.get("openrouter")).toBe("planModeOpenRouterModelId");
	});

	it.each(pairs)("reads the model a %s save writes in its own field", ({ providerId, field }) => {
		const modelId = `${providerId}/chosen-model`;
		// The shape that arrives when the page names its provider…
		expect(selectionFromApiConfigurationPatch({ planModeApiProvider: providerId, [field]: modelId }, "plan").modelId).toBe(
			modelId,
		);
		// …and when it saves only the changed field, disambiguated by the provider already on disk.
		expect(selectionFromApiConfigurationPatch({ [field]: modelId }, "plan", providerId).modelId).toBe(modelId);
	});

	it.each(pairs)("publishes %s's model back into the field that provider's screen reads", ({ providerId, field }) => {
		const published = apiConfigurationForWebview({ providerId, modelId: "model-of-x" });
		expect(published?.[field]).toBe("model-of-x");
	});

	it("prefers the stored provider's field when a save carries several", () => {
		// The page keeps every provider's last value; only the active provider's field means "the model in use".
		const selection = selectionFromApiConfigurationPatch(
			{ actModeOpenRouterModelId: "stale/from-openrouter", actModeClinePassModelId: "cline-pass/kimi-k3.1-pro" },
			"act",
			"cline-pass",
		);
		expect(selection.modelId).toBe("cline-pass/kimi-k3.1-pro");
	});
});
