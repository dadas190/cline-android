import { describe, expect, it } from "bun:test";
import { HostStateStore } from "../src/rpc/host-state";

describe("HostStateStore", () => {
	it("seeds a complete snapshot so the webview's wholesale setState keeps every field", () => {
		const store = new HostStateStore({ platform: "android", workspaceRoot: "/sdcard/proj" });
		const state = store.get();

		expect(state.platform).toBe("android");
		expect(state.workspaceRoots).toEqual([{ path: "/sdcard/proj", id: "/sdcard/proj" }]);
		// Fields the UI reads unguarded; undefined here would blank a whole panel.
		for (const key of [
			"clineMessages",
			"taskHistory",
			"queuedPrompts",
			"autoApprovalSettings",
			"browserSettings",
			"mode",
			"mcpDisplayMode",
			"workspaceRoots",
			"multiRootSetting",
			"worktreesEnabled",
			"remoteConfigSettings",
			"favoritedModelIds",
		]) {
			expect(state[key], key).toBeDefined();
		}
	});

	it("defaults to conservative auto-approval: reads yes, edits and commands no", () => {
		const actions = new HostStateStore().get().autoApprovalSettings.actions;

		expect(actions.readFiles).toBe(true);
		expect(actions.editFiles).toBe(false);
		expect(actions.executeSafeCommands).toBe(false);
		expect(actions.useBrowser).toBe(false);
	});

	it("bumps stateVersion on every patch and stamps the epoch once", () => {
		const store = new HostStateStore();

		expect(store.patch({ mode: "plan" })).toBe(1);
		expect(store.patch({ mode: "act" })).toBe(2);

		const state = store.get();
		expect(state.stateVersion).toBe(2);
		expect(state.epoch).toBe(1);
	});

	it("notifies subscribers with the serialized snapshot and stops after unsubscribe", () => {
		const store = new HostStateStore();
		const seen: string[] = [];
		const unsubscribe = store.subscribe((json) => seen.push(json));

		store.patch({ mode: "plan" });
		unsubscribe();
		store.patch({ mode: "act" });

		expect(seen).toHaveLength(1);
		expect(JSON.parse(seen[0] as string).mode).toBe("plan");
	});

	it("hands out copies so callers cannot mutate stored state through get()", () => {
		const store = new HostStateStore();
		const leaked = store.get();
		leaked.mode = "plan";
		(leaked.clineMessages as unknown[]).push({ ts: 1 });

		expect(store.get().mode).toBe("act");
		expect(store.get().clineMessages).toEqual([]);
	});
});
