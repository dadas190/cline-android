/**
 * Display paths: what a tool row says about where a file is.
 *
 * The pins here are the two that decide whether the transcript is readable on a phone and whether tapping a filename
 * finds the file: paths inside the workspace go relative, everything else keeps its absolute form, and a read row
 * keeps an absolute open target even while its displayed path shrinks.
 */

import { describe, expect, it } from "bun:test";
import {
	relativizePatchPaths,
	toDisplayPath,
	toDisplaySayTool,
	toOpenTarget,
	type DisplayPathTool,
} from "../src/agent/display-path";
import { buildToolRow, toolRowPayload } from "../src/agent/tool-row";

const ROOT = "/data/data/com.termux/files/home/proj";

describe("toDisplayPath", () => {
	it("shortens a path inside the workspace to the part a phone screen can show", () => {
		expect(toDisplayPath(`${ROOT}/src/a.ts`, ROOT)).toBe("src/a.ts");
	});

	it("leaves a path outside the workspace absolute, so it does not look like a project file", () => {
		expect(toDisplayPath("/data/data/com.termux/files/home/AGENTS.md", ROOT)).toBe(
			"/data/data/com.termux/files/home/AGENTS.md",
		);
	});

	it("shows the workspace root by name rather than as an empty string", () => {
		expect(toDisplayPath(ROOT, ROOT)).toBe("proj");
		expect(toDisplayPath(`${ROOT}/`, ROOT)).toBe("proj");
	});

	it("resolves a relative path against the workspace instead of trusting it", () => {
		expect(toDisplayPath("src/../src/b.ts", ROOT)).toBe("src/b.ts");
		// A relative path that escapes the root is not a project file, and must not be shown as one.
		expect(toDisplayPath("../../etc/passwd", ROOT)).toBe("../../etc/passwd");
	});

	it("folds backslashes, which models write into paths for an SSH target", () => {
		expect(toDisplayPath(`${ROOT}\\src\\a.ts`, ROOT)).toBe("src/a.ts");
	});

	it("tolerates a root with a trailing slash and one that is the filesystem root", () => {
		expect(toDisplayPath(`${ROOT}/src/a.ts`, `${ROOT}/`)).toBe("src/a.ts");
		expect(toDisplayPath("/home/a.ts", "/")).toBe("home/a.ts");
	});

	it("returns meaningless input untouched", () => {
		expect(toDisplayPath(undefined, ROOT)).toBeUndefined();
		expect(toDisplayPath("", ROOT)).toBe("");
		expect(toDisplayPath(".", ROOT)).toBe(".");
		expect(toDisplayPath("/a/b.ts", undefined)).toBe("/a/b.ts");
	});
});

describe("relativizePatchPaths", () => {
	it("rewrites every path-bearing patch marker and nothing else", () => {
		const patch = [
			"*** Begin Patch",
			`*** Update File: ${ROOT}/src/a.ts`,
			"@@ func",
			"-old",
			"+new",
			`*** Move to: ${ROOT}/src/b.ts`,
			`*** Add File: ${ROOT}/src/c.ts`,
			`*** Delete File: ${ROOT}/src/d.ts`,
			"*** End Patch",
		].join("\n");

		expect(relativizePatchPaths(patch, ROOT)).toBe(
			[
				"*** Begin Patch",
				"*** Update File: src/a.ts",
				"@@ func",
				"-old",
				"+new",
				"*** Move to: src/b.ts",
				"*** Add File: src/c.ts",
				"*** Delete File: src/d.ts",
				"*** End Patch",
			].join("\n"),
		);
	});

	it("leaves the patch alone without a workspace, and passes non-string input through", () => {
		const patch = `*** Update File: ${ROOT}/src/a.ts`;
		expect(relativizePatchPaths(patch, undefined)).toBe(patch);
		expect(relativizePatchPaths(undefined, ROOT)).toBeUndefined();
	});
});

describe("toDisplaySayTool", () => {
	it("gives a read row a relative path and an absolute target to open", () => {
		const input: DisplayPathTool = { tool: "readFile", path: `${ROOT}/src/a.ts` };
		const tool = toDisplaySayTool(input, ROOT);
		expect(tool.path).toBe("src/a.ts");
		// `ChatRow`'s read card calls `FileService/openFile` with `content`, so it has to stay absolute.
		expect(tool.content).toBe(`${ROOT}/src/a.ts`);
	});

	it("relativizes an edit row's path and the file lines of its patch", () => {
		const tool = toDisplaySayTool(
			{
				tool: "editedExistingFile",
				path: `${ROOT}/src/a.ts`,
				content: `*** Update File: ${ROOT}/src/a.ts\n@@\n-x\n+y`,
			},
			ROOT,
		);
		expect(tool.path).toBe("src/a.ts");
		expect(tool.content).toBe("*** Update File: src/a.ts\n@@\n-x\n+y");
	});

	it("ignores kinds whose text is not a workspace path", () => {
		const command = { tool: "command", path: `${ROOT}/x` };
		expect(toDisplaySayTool(command, ROOT)).toBe(command);
	});

	it("is a no-op without a workspace root", () => {
		const tool = { tool: "readFile", path: `${ROOT}/src/a.ts` };
		expect(toDisplaySayTool(tool, undefined)).toBe(tool);
	});
});

describe("toOpenTarget", () => {
	it("resolves a relative path and keeps an absolute one", () => {
		expect(toOpenTarget("src/a.ts", ROOT)).toBe(`${ROOT}/src/a.ts`);
		expect(toOpenTarget("/tmp/a.ts", ROOT)).toBe("/tmp/a.ts");
		expect(toOpenTarget("src/a.ts", undefined)).toBe("src/a.ts");
	});
});

describe("tool rows with a workspace root", () => {
	it("shortens the path an approval card shows", () => {
		const row = buildToolRow("editor", { path: `${ROOT}/src/a.ts`, old_text: "a", new_text: "b" }, 1, "ask", ROOT);
		const payload = JSON.parse(row.text ?? "{}");
		expect(payload.path).toBe("src/a.ts");
	});

	it("keeps the patch readable by relativizing its file lines", () => {
		const row = buildToolRow(
			"apply_patch",
			{ input: `*** Begin Patch\n*** Update File: ${ROOT}/src/a.ts\n@@\n-x\n+y\n*** End Patch` },
			1,
			"say",
			ROOT,
		);
		const payload = JSON.parse(row.text ?? "{}");
		expect(payload.content).toContain("*** Update File: src/a.ts");
		expect(payload.path).toBe("");
	});

	it("leaves a command row's shell line untouched", () => {
		const row = buildToolRow("run_commands", { commands: [`cat ${ROOT}/src/a.ts`] }, 1, "ask", ROOT);
		expect(row.text).toBe(`cat ${ROOT}/src/a.ts`);
	});

	it("does not touch anything without a root, so existing rows are unchanged", () => {
		expect(toolRowPayload("read_file", { path: `${ROOT}/a.ts` })).toEqual({
			tool: "readFile",
			path: `${ROOT}/a.ts`,
		});
	});
});
