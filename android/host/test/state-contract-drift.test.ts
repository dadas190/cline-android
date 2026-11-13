/**
 * Drift guard for the state contract.
 *
 * The webview replaces its whole state object with each snapshot, so a field the host
 * never sends silently becomes `undefined` in the UI — usually a blank panel with no
 * error anywhere. This test reads the webview's own initial state and fails if the host
 * snapshot drops one of those keys.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HostStateStore } from "../src/rpc/host-state";

const WEBVIEW_CONTEXT = fileURLToPath(
	new URL("../../../apps/vscode/webview-ui/src/context/ExtensionStateContext.tsx", import.meta.url),
);

/** Keys of the object literal passed to `useState<ExtensionState>({ ... })`. */
function webviewInitialStateKeys(source: string): string[] {
	const start = source.indexOf("useState<ExtensionState>({");
	if (start === -1) {
		throw new Error("Could not find useState<ExtensionState>({ — the webview changed its state init shape");
	}
	const open = source.indexOf("{", start);
	let depth = 0;
	let end = -1;
	for (let index = open; index < source.length; index += 1) {
		const char = source[index];
		if (char === "{") {
			depth += 1;
		} else if (char === "}") {
			depth -= 1;
			if (depth === 0) {
				end = index;
				break;
			}
		}
	}
	if (end === -1) {
		throw new Error("Unbalanced braces while scanning the webview initial state");
	}
	const body = source.slice(open + 1, end);
	const keys: string[] = [];
	for (const line of body.split("\n")) {
		// Keys the webview itself seeds as `undefined` are optional by design and cannot
		// survive a JSON round trip, so they are not part of the contract.
		if (/^\s*[A-Za-z_$][\w$]*\??\s*:\s*undefined\s*,?\s*$/.test(line)) {
			continue;
		}
		const match = /^\s*([A-Za-z_$][\w$]*)\??\s*:/.exec(line);
		if (match?.[1]) {
			keys.push(match[1]);
		}
	}
	return [...new Set(keys)];
}

if (!existsSync(WEBVIEW_CONTEXT)) {
	// The host package can be vendored out of the monorepo; say so instead of passing silently.
	describe("webview state contract", () => {
		it("is checkable", () => {
			throw new Error(`Webview source not found at ${WEBVIEW_CONTEXT}; update WEBVIEW_CONTEXT path`);
		});
	});
} else {
	const keys = webviewInitialStateKeys(readFileSync(WEBVIEW_CONTEXT, "utf8"));

	describe("host state snapshot vs the webview's initial ExtensionState", () => {
		it("finds the keys to check", () => {
			expect(keys.length).toBeGreaterThan(30);
		});

		it("sends every field the webview seeds, so none becomes undefined on first paint", () => {
			const snapshot = new HostStateStore({ platform: "android" }).get();
			const missing = keys.filter((key) => !(key in snapshot));
			expect(missing).toEqual([]);
		});
	});
}
