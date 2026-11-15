/**
 * The MCP runtime's SDK half, exercised where a typecheck cannot reach: what it writes to the settings file, and what the
 * panel would show for each entry in it.
 *
 * `core-runtime.ts` is excluded from this package's typecheck (it imports `@cline/core`), so without this file nothing ever
 * *runs* it — the conformance gate compiles it, and a device is the next step down. The import is computed rather than
 * literal for two reasons: TypeScript would otherwise pull that module into the normal typecheck and break every machine
 * where the SDK is not linked (the trap `tsconfig.json` documents), and CI's host-test job has no SDK at all — there this
 * suite skips itself instead of failing for a missing dependency.
 *
 * Nothing here connects to anything: `autoConnect: false`, and the fetch stub throws if it is ever called. What is under
 * test is the file and the view, which is where the cross-client shape (VS Code reads the same file) actually lives.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type AnyRuntime = any;

let createMcpRuntime: ((options: Record<string, unknown>) => AnyRuntime) | null = null;
try {
	const moduleId = "../src/mcp/core-runtime";
	const module = (await import(moduleId)) as { createMcpRuntime?: (options: Record<string, unknown>) => AnyRuntime };
	createMcpRuntime = module.createMcpRuntime ?? null;
} catch {
	// No `@cline/core` link here — the runtime belongs to the core bundle, and this package builds without it.
	createMcpRuntime = null;
}

const suite = createMcpRuntime ? describe : describe.skip;

let dir = "";
let settingsPath = "";

/** The never-called transport: a connect during these tests would mean `autoConnect: false` stopped being honoured. */
function refusingFetch(): AnyRuntime {
	return (async () => {
		throw new Error("this test expects no network call");
	}) as AnyRuntime;
}

function readSettings(): Record<string, AnyRuntime> {
	return JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, AnyRuntime>;
}

suite("MCP runtime against the real settings file", () => {
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "cline-mcp-"));
		settingsPath = join(dir, "settings", "cline_mcp_settings.json");
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("a file written on a desktop reads back with its state and reason per entry", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					mcpServers: {
						weather: {
							type: "streamableHttp",
							url: "https://mcp.example.com/mcp",
							headers: { Authorization: "Bearer x" },
							timeout: 30,
						},
						"legacy-sse": { url: "http://127.0.0.1:8787/sse", disabled: true },
						local: { command: "npx", args: ["-y", "some-server"], env: { TOKEN: "secret" } },
					},
				},
				null,
				2,
			),
		);

		const runtime = createMcpRuntime!({ fetch: refusingFetch(), settingsPath, autoConnect: false });
		const servers = runtime.servers() as AnyRuntime[];

		expect(servers.map((server) => server.name)).toEqual(["legacy-sse", "local", "weather"]);

		const remote = servers.find((server) => server.name === "weather");
		expect(remote.transport).toBe("streamableHttp");
		expect(remote.url).toBe("https://mcp.example.com/mcp");
		expect(remote.timeoutSeconds).toBe(30);
		expect(remote.disabled).toBe(false);
		// Disconnected is honest here: nothing was connected, and the panel must not imply otherwise.
		expect(remote.state).toBe("disconnected");

		const disabled = servers.find((server) => server.name === "legacy-sse");
		expect(disabled.disabled).toBe(true);
		// An untyped URL entry is SSE — the same default the SDK's parser applies.
		expect(disabled.transport).toBe("sse");

		const stdio = servers.find((server) => server.name === "local");
		expect(stdio.transport).toBe("stdio");
		expect(stdio.error).toMatch(/process this app cannot start/);

		// No tool cache with nothing connected, so a turn gets no MCP tools rather than stale ones.
		expect(runtime.extraTools()).toEqual([]);

		await runtime.dispose();
	});

	test("edits land in the file in the shape VS Code and the CLI read", async () => {
		writeFileSync(settingsPath, JSON.stringify({ mcpServers: {} }, null, 2));
		const runtime = createMcpRuntime!({ fetch: refusingFetch(), settingsPath, autoConnect: false });

		await runtime.addServer({ name: "notes", url: "https://notes.test/mcp", transport: "streamableHttp" });
		await runtime.setTimeoutSeconds("notes", 90);
		await runtime.setDisabled("notes", true);
		await runtime.setToolAutoApprove("notes", ["create_note", "search"], true);

		const entry = readSettings().mcpServers.notes;
		expect(entry.type).toBe("streamableHttp");
		expect(entry.url).toBe("https://notes.test/mcp");
		expect(entry.timeout).toBe(90);
		expect(entry.disabled).toBe(true);
		expect(entry.autoApprove).toEqual(["create_note", "search"]);

		await runtime.setToolAutoApprove("notes", ["search"], false);
		expect(readSettings().mcpServers.notes.autoApprove).toEqual(["create_note"]);

		await runtime.setDisabled("notes", false);
		// Enabling removes the key rather than writing `false`, matching what desktop writes.
		expect("disabled" in readSettings().mcpServers.notes).toBe(false);

		await runtime.deleteServer("notes");
		expect(readSettings().mcpServers).toEqual({});

		await runtime.dispose();
	});

	test("a file that does not exist yet reads as no servers, and the first add creates it", async () => {
		const fresh = join(dir, "fresh", "cline_mcp_settings.json");
		expect(existsSync(fresh)).toBe(false);

		const runtime = createMcpRuntime!({ fetch: refusingFetch(), settingsPath: fresh, autoConnect: false });
		expect(runtime.servers()).toEqual([]);

		await runtime.addServer({ name: "first", url: "https://first.test/mcp" });

		expect(existsSync(fresh)).toBe(true);
		expect(readFileSync(fresh, "utf8")).toContain("https://first.test/mcp");
		expect(runtime.servers()[0]?.name).toBe("first");

		await runtime.dispose();
	});

	test("a file that will not parse reports nothing rather than throwing at the panel", () => {
		const broken = join(dir, "broken", "cline_mcp_settings.json");
		writeFileSync(broken, "{ this is not json");

		const runtime = createMcpRuntime!({ fetch: refusingFetch(), settingsPath: broken, autoConnect: false });

		expect(runtime.servers()).toEqual([]);
	});
});
