/**
 * Drift guard for inline diffs, which the reused webview decides about on its own.
 *
 * The Android host renders nothing itself: `ChatRow.tsx` picks between a diff view and a plain code accordion per row,
 * from `backgroundEditEnabled` in the state snapshot this host seeds. That makes a one-line default load-bearing, and
 * it broke silently once in the other direction — a flag the host ships off because it assumed the phone could not
 * support the feature, when nothing but the flag was stopping it. Three things have to stay true for the default to be
 * correct rather than lucky:
 *
 *  - **The flag is render-only.** No tool, approval rule, or SDK path acts on it. If that changes, an always-on
 *    default becomes a permission and has to be re-argued like `editFiles` in the auto-approval defaults.
 *  - **The webview still gates the diff view on it**, by the expression pinned below. A changed gate means the seed
 *    value may no longer be what turns diffs on.
 *  - **The rows we send satisfy the rest of that gate** — a non-empty `path` plus a `diff` or `content`. Seed the
 *    flag true and send a row without those, and the user sees the plain accordion anyway while a test still passes.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostStateStore, PERSISTED_STATE_KEYS } from "../src/rpc/host-state";
import { buildToolRow } from "../src/agent/tool-row";

const here = dirname(fileURLToPath(import.meta.url));
const DESKTOP = join(here, "../../../apps/vscode");
const CHAT_ROW = join(DESKTOP, "webview-ui/src/components/chat/ChatRow.tsx");
const DIFF_ROW = join(DESKTOP, "webview-ui/src/components/chat/DiffEditRow.tsx");
/** Where an execution-affecting consumer of the flag would live, if one ever did. */
const SDK_TOOLS = join(here, "../../../sdk/packages/core/src/extensions/tools");

function source(path: string): string {
	if (!existsSync(path)) {
		throw new Error(`Missing ${path} — the desktop moved it and this guard needs to follow.`);
	}
	return readFileSync(path, "utf8");
}

describe("backgroundEditEnabled default", () => {
	it("ships inline diffs on: the flag is render-only, and a phone needs the diff most", () => {
		expect(new HostStateStore().get().backgroundEditEnabled).toBe(true);
	});

	it("stays a user preference, so turning it off survives a restart", () => {
		expect(PERSISTED_STATE_KEYS as readonly string[]).toContain("backgroundEditEnabled");
	});

	it("is not consumed by the SDK's tool layer — if that changes, re-argue this default", () => {
		if (!existsSync(SDK_TOOLS)) {
			throw new Error(`Missing ${SDK_TOOLS} — the SDK moved, and this check needs to point somewhere real.`);
		}
		const consumers = tsFiles(SDK_TOOLS).filter((file) => readFileSync(file, "utf8").includes("backgroundEditEnabled"));
		expect(consumers).toEqual([]);
	});
});

describe("the webview's inline-diff contract", () => {
	it("still gates the diff view on backgroundEditEnabled, in the shape we seed for", () => {
		const chatRow = source(CHAT_ROW);
		// The flag comes straight from state (with cloud tasks forcing it on), so the host's seed is what decides.
		expect(chatRow).toMatch(/const backgroundEditEnabled = backgroundEditSetting \|\| !!currentCloudTask/);
		// Edit rows: a patch in `diff` or `content`. Create rows: `content` alone.
		expect(chatRow).toMatch(/backgroundEditEnabled && tool\.path && \(tool\.diff \|\| tool\.content\)/);
		expect(chatRow).toMatch(/backgroundEditEnabled && tool\.path && tool\.content/);
	});

	it("sends rows that satisfy that gate, for both edit and create", () => {
		const root = "/data/data/com.termux/files/home/proj";
		const edit = JSON.parse(buildToolRow("editor", { path: `${root}/a.ts`, old_text: "x", new_text: "y" }, 1, "ask", root).text ?? "{}");
		const created = JSON.parse(buildToolRow("write_to_file", { path: `${root}/b.ts`, content: "hello" }, 2, "say", root).text ?? "{}");

		for (const payload of [edit, created]) {
			expect(payload.path, JSON.stringify(payload)).toBeTruthy();
			expect(payload.diff || payload.content, JSON.stringify(payload)).toBeTruthy();
		}
	});

	it("still opens a diff's file through the RPC this host registers", () => {
		// `DiffEditRow` is what the flag turns on, and its filename tap is what makes `openFileRelativePath` load
		// bearing: unregistered, every tap fails inside the page with nothing on screen.
		expect(source(DIFF_ROW)).toMatch(/FileServiceClient\.openFileRelativePath/);
		// The read card uses the absolute door instead — and gets `content` for it; see `toDisplaySayTool`.
		expect(source(CHAT_ROW)).toMatch(/FileServiceClient\.openFile\(StringRequest\.create\(\{ value: tool\.content \}\)/);
	});
});

/** Every `.ts` file under `dir`, skipping anything that did not survive as source. */
function tsFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			found.push(...tsFiles(full));
		} else if (entry.isFile() && entry.name.endsWith(".ts") && statSync(full).isFile()) {
			found.push(full);
		}
	}
	return found;
}
