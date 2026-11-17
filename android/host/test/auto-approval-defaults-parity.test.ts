/**
 * Drift guard for the auto-approval defaults, which live in two places by necessity and drifted once.
 *
 * `apps/vscode/src/shared/AutoApprovalSettings.ts` holds the desktop's; this host ships its own because a phone
 * must not edit files or run commands before the user says so. The duplication is fine — silently disagreeing is
 * not, and it already produced one bug that took a device session to find:
 *
 *  - **The version gate.** The webview keeps its bundled defaults and adopts an incoming snapshot only when
 *    `incomingVersion > currentVersion` (`ExtensionStateContext.tsx`). Android shipped at the same version as the
 *    page, so every comparison lost, the AutoApproveBar rendered desktop's permissive defaults, and the host
 *    quietly prompted for every edit — a bar advertising a permission that did not exist.
 *  - **A renamed or added flag.** If desktop adds `actions.something` and this copy does not have it, the toggle
 *    has no home: the switch moves, nothing is stored, and the next snapshot puts it back.
 *
 * So the values may differ on purpose; the version ordering and the flag names may not.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostStateStore } from "../src/rpc/host-state";

const here = dirname(fileURLToPath(import.meta.url));
const DESKTOP_DEFAULTS = join(here, "../../../apps/vscode/src/shared/AutoApprovalSettings.ts");

function desktopSource(): string {
	if (!existsSync(DESKTOP_DEFAULTS)) {
		throw new Error(`Missing ${DESKTOP_DEFAULTS} — the desktop moved its defaults and this guard needs to follow.`);
	}
	return readFileSync(DESKTOP_DEFAULTS, "utf8");
}

/** The `version:` literal inside `DEFAULT_AUTO_APPROVAL_SETTINGS`, which is what the page compares against. */
function desktopVersion(): number {
	const block = desktopSource().split("DEFAULT_AUTO_APPROVAL_SETTINGS")[1] ?? "";
	const match = /version:\s*(\d+)/.exec(block);
	if (!match) {
		throw new Error("Could not find the desktop's default auto-approval version — its shape changed.");
	}
	return Number(match[1]);
}

/** Every action flag the desktop declares, optional ones included. */
function desktopActionFlags(): string[] {
	const source = desktopSource();
	const start = source.indexOf("actions: {");
	if (start === -1) {
		throw new Error("Could not find the desktop's `actions` block — its shape changed.");
	}
	const end = source.indexOf("}", start);
	const flags: string[] = [];
	for (const line of source.slice(start, end).split("\n")) {
		const match = /^\s*([a-zA-Z]\w*)\??:\s*(boolean|string|number)/.exec(line);
		if (match) {
			flags.push(match[1] ?? "");
		}
	}
	return flags;
}

const hostDefaults = () => new HostStateStore({ platform: "android" }).get().autoApprovalSettings;

describe("auto-approval defaults vs the desktop", () => {
	it("ships a version the webview will actually adopt", () => {
		const desktop = desktopVersion();
		const host = hostDefaults().version;

		// Equal loses: the page only adopts an incoming snapshot when its version is strictly greater than the
		// one it bundled, so matching versions meant the bar showed desktop defaults for host settings.
		expect(host).toBeGreaterThan(desktop);
	});

	it("carries every action flag the desktop has", () => {
		const actions = hostDefaults().actions as Record<string, unknown>;
		const missing = desktopActionFlags().filter((flag) => !(flag in actions));

		// A flag the page can toggle and this host does not store is a switch that never sticks.
		expect(missing).toEqual([]);
	});

	it("still ships locked down on the capabilities a phone should ask for", () => {
		const actions = hostDefaults().actions;

		// Not a parity check but a policy one, and cheap to state next to it: nothing destructive is pre-approved
		// because someone copy-pasted the desktop's permissive block while fixing something else.
		expect(actions.editFiles).toBe(false);
		expect(actions.executeSafeCommands).toBe(false);
		expect(actions.useBrowser).toBe(false);
		expect(actions.useMcp).toBe(false);
	});
});
