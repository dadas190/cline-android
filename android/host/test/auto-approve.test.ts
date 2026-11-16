import { describe, expect, it } from "bun:test";
import { BROWSER_TOOLS, EDIT_TOOLS, READ_TOOLS, isToolAutoApproved } from "../src/agent/auto-approve";

const allOn = { actions: { readFiles: true, editFiles: true, executeSafeCommands: true, useBrowser: true, useMcp: true } };

describe("isToolAutoApproved", () => {
	it("maps each SDK tool family onto its AutoApproveBar toggle", () => {
		for (const tool of READ_TOOLS) {
			expect(isToolAutoApproved(tool, allOn)).toBe(true);
			expect(isToolAutoApproved(tool, { actions: { ...allOn.actions, readFiles: false } })).toBe(false);
		}
		for (const tool of EDIT_TOOLS) {
			expect(isToolAutoApproved(tool, allOn)).toBe(true);
			expect(isToolAutoApproved(tool, { actions: { ...allOn.actions, editFiles: false } })).toBe(false);
		}
		for (const tool of ["run_commands", "execute_command"]) {
			expect(isToolAutoApproved(tool, allOn)).toBe(true);
			expect(isToolAutoApproved(tool, { actions: { ...allOn.actions, executeSafeCommands: false } })).toBe(false);
		}
		for (const tool of BROWSER_TOOLS) {
			expect(isToolAutoApproved(tool, allOn)).toBe(true);
			expect(isToolAutoApproved(tool, { actions: { ...allOn.actions, useBrowser: false } })).toBe(false);
		}
	});

	it("puts MCP tools under the single useMcp toggle", () => {
		expect(isToolAutoApproved("filesystem__read_file", allOn)).toBe(true);
		expect(isToolAutoApproved("filesystem__read_file", { actions: { ...allOn.actions, useMcp: false } })).toBe(false);
	});

	it("asks rather than assuming for a tool it does not know", () => {
		// A tool nobody mapped is a tool nobody agreed to run silently — the same default the extension uses.
		expect(isToolAutoApproved("brand_new_tool", allOn)).toBe(false);
		expect(isToolAutoApproved("", allOn)).toBe(false);
	});

	it("asks when there are no settings at all", () => {
		expect(isToolAutoApproved("read_files", undefined)).toBe(false);
		expect(isToolAutoApproved("read_files", {})).toBe(false);
	});

	it("treats a leading underscore as a tool name, not an MCP separator", () => {
		// `parseMcpToolName` splits on the first `__`; a name that starts with one has no server.
		expect(isToolAutoApproved("__internal", allOn)).toBe(false);
	});
});
