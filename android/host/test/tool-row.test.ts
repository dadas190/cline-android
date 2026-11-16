import { describe, expect, it } from "bun:test";
import { buildToolRow, toolRowPayload } from "../src/agent/tool-row";

const payload = (tool: string, input: unknown) => toolRowPayload(tool, input);

describe("toolRowPayload", () => {
	it("maps a codebase search onto the search row, not an edit row", () => {
		// The bug this pins: `search_codebase` had no case, so it fell through to `editedExistingFile` and the
		// phone showed "Cline wants to edit this file:" over an empty line — twice, in one turn.
		expect(payload("search_codebase", { queries: ["TODO", "FIXME"] })).toEqual({
			tool: "searchFiles",
			regex: "TODO, FIXME",
			path: undefined,
			filePattern: undefined,
		});

		// Every input shape the extension's translator accepts must yield a visible query.
		expect(payload("search_files", { queries: "single" }).regex).toBe("single");
		expect(payload("search_files", { regex: "legacy" }).regex).toBe("legacy");
		expect(payload("search_files", ["a", "b"]).regex).toBe("a, b");
		expect(payload("search_files", "bare text").regex).toBe("bare text");
		expect(payload("search_files", { queries: ["x"], path: "src", file_pattern: "*.ts" })).toMatchObject({
			path: "src",
			filePattern: "*.ts",
		});
	});

	it("names the file a read was pointed at, including the plural input", () => {
		expect(payload("read_files", { files: [{ path: "src/a.ts", start_line: 10, end_line: 20 }] })).toEqual({
			tool: "readFile",
			path: "src/a.ts",
			readLineStart: 10,
			readLineEnd: 20,
		});
		expect(payload("read_files", { files: ["b.ts"] }).path).toBe("b.ts");
		for (const key of ["path", "file_path", "filePath", "filename"]) {
			expect(payload("read_file", { [key]: "c.ts" }).path).toBe("c.ts");
		}
	});

	it("distinguishes an edit from a new file the way the extension does", () => {
		const edit = payload("editor", { path: "a.ts", old_text: "one", new_text: "two" });
		expect(edit.tool).toBe("editedExistingFile");
		// The search/replace block is what `DiffEditRow` parses out of `content`.
		expect(edit.content).toBe("------- SEARCH\none\n=======\ntwo\n+++++++ REPLACE");

		expect(payload("editor", { path: "new.ts", content: "body" }).tool).toBe("newFileCreated");
		// An insert targets a file that exists, so it is not a new-file card.
		expect(payload("editor", { path: "a.ts", content: "x", insert_line: 0 }).tool).toBe("editedExistingFile");
		expect(payload("replace_in_file", { path: "a.ts", old_str: "one", new_str: "two" })).toMatchObject({
			tool: "editedExistingFile",
			content: "------- SEARCH\none\n=======\ntwo\n+++++++ REPLACE",
		});
	});

	it("covers the write, patch and delete spellings the SDK uses", () => {
		expect(payload("write_to_file", { path: "n.ts", content: "x" })).toEqual({ tool: "newFileCreated", path: "n.ts", content: "x" });
		expect(payload("apply_patch", "*** Begin Patch\n*** Update File: a.ts")).toMatchObject({
			tool: "editedExistingFile",
			diff: "*** Begin Patch\n*** Update File: a.ts",
		});
		expect(payload("delete_file", { path: "gone.ts" })).toEqual({ tool: "fileDeleted", path: "gone.ts" });
	});

	it("puts a web search's query and a fetch's url where the renderer reads them", () => {
		// `ChatRow` prints `path` for both; the query used to go in `regex`, leaving an empty card.
		expect(payload("web_search", { query: "bun test" })).toEqual({ tool: "webSearch", path: "bun test" });
		expect(payload("web_search", { q: "alt" }).path).toBe("alt");
		expect(payload("fetch_web_content", { requests: [{ url: "https://example.com", prompt: "read it" }] }).path).toBe(
			"https://example.com",
		);
		expect(payload("web_fetch", { url: "https://example.com" }).path).toBe("https://example.com");
	});

	it("passes an unmapped tool through under its own name rather than calling it an edit", () => {
		// Same as the extension's default. Mislabelling something unknown as a change would tell the user the
		// wrong thing about what they are approving; the host log names the tool instead.
		expect(payload("brand_new_tool", { path: "x" })).toEqual({ tool: "brand_new_tool", path: "x" });
		expect(payload("brand_new_tool", { url: "https://x" })).toMatchObject({ path: "https://x" });
	});

	it("keeps MCP and command rows on their own renderers", () => {
		const mcp = buildToolRow("filesystem__read_file", { path: "/tmp/a" }, 1, "ask");
		expect(mcp.ask).toBe("use_mcp_server");
		expect(JSON.parse(mcp.text ?? "{}")).toMatchObject({ type: "use_mcp_tool", serverName: "filesystem", toolName: "read_file" });

		const command = buildToolRow("run_commands", { commands: ["ls"] }, 1, "say");
		expect(command.say).toBe("command");
	});

	it("emits the same payload for the approval card and the transcript row of one call", () => {
		const input = { queries: ["needle"] };
		const ask = buildToolRow("search_codebase", input, 5, "ask");
		const say = buildToolRow("search_codebase", input, 6, "say");

		expect(JSON.parse(ask.text ?? "{}")).toEqual(JSON.parse(say.text ?? "{}"));
		expect(ask.ask).toBe("tool");
		expect(say.say).toBe("tool");
	});
});
