/**
 * `MarketplaceService` over a fake fetch and a fake port: what the phone's Customize screen can browse, install, and remove.
 *
 * Two shapes matter here. The catalog is somebody else's JSON — its rows spell URLs `repo`/`homepage`, mix an
 * `--transport http <url>` remote with a `-- npx -y pkg` stdio launch, and carry skill and plugin rows that this host
 * must not pretend to install. And every mutation goes through the same `McpPort` the "Add MCP Server" form uses, so an
 * entry that installs cleanly here has to look exactly like one typed into that form: same name, same transport, same
 * settings file.
 */

import { describe, expect, test } from "bun:test";
import { catalogRows, parseMarketplaceMcpInstall, registerMarketplaceService } from "../src/mcp/marketplace";
import { RpcRouter } from "../src/rpc/router";
import type { HostInbound, HostOutbound } from "../src/protocol";
import type { McpPort, McpServerView } from "../src/mcp/types";

/** A catalog with one remote row, one stdio row, and the two types a phone cannot install. */
const CATALOG = {
	version: 1,
	entries: [
		{
			id: "airtable",
			type: "mcp",
			name: "Airtable",
			tagline: "Manage data in Airtable bases",
			tags: ["data"],
			repo: "https://github.com/airtable/mcp",
			install: {
				args: ["airtable", "--transport", "http", "https://mcp.airtable.com/mcp"],
				env: [{ name: "AIRTABLE_TOKEN", required: true, description: "Personal access token" }],
			},
		},
		{
			id: "aikido",
			type: "mcp",
			name: "Aikido",
			homepage: "https://help.aikido.dev/ide-plugins/aikido-mcp",
			install: { args: ["aikido", "--", "npx", "-y", "@aikidosec/mcp@1.0.9"] },
		},
		{ id: "pdf-tools", type: "skill", name: "PDF Tools", install: { args: ["cline/pdf-skills"] } },
		{ id: "acme-plugin", type: "plugin", name: "Acme Plugin", install: { args: ["acme"] } },
		// A row the desktop drops and so must this one: nothing can install it, and a card that does nothing is worse than
		// one fewer result.
		{ type: "mcp", name: "Nameless" },
	],
};

function fakePort(initial: McpServerView[] = [], options: { canRunStdio?: boolean } = {}) {
	const servers: McpServerView[] = initial.map((server) => ({ ...server, tools: [...server.tools] }));
	const calls: string[] = [];
	const find = (name: string): McpServerView | undefined => servers.find((server) => server.name === name);

	const port: McpPort = {
		servers: () => servers,
		canRunStdio: () => options.canRunStdio !== false,
		onChanged: () => () => {},
		async addServer(input) {
			calls.push(
				input.command
					? `add ${input.name} stdio ${[input.command, ...(input.args ?? [])].join(" ")}`
					: `add ${input.name} ${input.transport ?? "?"} ${input.url}`,
			);
			servers.push({
				name: input.name,
				transport: (input.transport ?? "streamableHttp") as McpServerView["transport"],
				url: input.url,
				command: input.command,
				args: input.args ? [...input.args] : undefined,
				disabled: false,
				state: "connecting",
				tools: [],
			});
		},
		async deleteServer(name) {
			calls.push(`delete ${name}`);
			const index = servers.findIndex((server) => server.name === name);
			if (index >= 0) {
				servers.splice(index, 1);
			}
		},
		async setDisabled(name, disabled) {
			calls.push(`disabled ${name}=${disabled}`);
			const target = find(name);
			if (target) {
				target.disabled = disabled;
			}
		},
		async setTimeoutSeconds() {},
		async setToolAutoApprove() {},
		async restartServer() {},
		extraTools: () => [],
		dispose: async () => {},
	};

	return { port, calls, servers };
}

function harness(deps: Parameters<typeof registerMarketplaceService>[1]) {
	const frames: HostOutbound[] = [];
	const router = new RpcRouter((frame) => frames.push(frame));
	registerMarketplaceService(router, deps);

	const call = async (method: string, message: Record<string, unknown> = {}): Promise<HostOutbound> => {
		const inbound: HostInbound = {
			type: "grpc_request",
			grpc_request: { service: "cline.MarketplaceService", method, message, request_id: `req-${method}`, is_streaming: false },
		};
		await router.handle(inbound);
		return frames.at(-1) as HostOutbound;
	};
	/** The error sentence a rejected handler produced, so assertions read as the user reads them. */
	const failure = async (method: string, message: Record<string, unknown> = {}): Promise<string> => {
		const frame = await call(method, message);
		return String(frame.grpc_response.error ?? "");
	};

	return { call, failure, frames };
}

const bridgeReturning = (payload: unknown) => async () => ({ ok: true, status: 200, json: async () => payload });

describe("browsing the catalog", () => {
	test("the MCP rows come back with their URLs, and nothing else", async () => {
		const { port } = fakePort();
		const { call } = harness({ port, log: () => {}, fetch: bridgeReturning(CATALOG) });

		const frame = await call("getMarketplaceCatalog");
		expect(frame.grpc_response.error).toBeUndefined();

		const entries = (frame.grpc_response.message as { entries: Record<string, unknown>[] }).entries;
		expect(entries.map((entry) => entry.id)).toEqual(["airtable", "aikido"]);
		// The published file's `repo`/`homepage` are what the page shows and what an allowlist id matches against.
		expect(entries[0]?.sourceUrl).toBe("https://github.com/airtable/mcp");
		expect(entries[1]?.homepageUrl).toBe("https://help.aikido.dev/ide-plugins/aikido-mcp");
	});

	test("a catalog this host cannot reach is an error, not an empty marketplace", async () => {
		const { port } = fakePort();
		const offline = harness({ port, log: () => {} });
		expect(await offline.failure("getMarketplaceCatalog")).toContain("no HTTP bridge");

		const broken = harness({
			port,
			log: () => {},
			fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
		});
		expect(await broken.failure("getMarketplaceCatalog")).toContain("503");

		const refused = harness({
			port,
			log: () => {},
			fetch: async () => {
				throw new Error("Unable to resolve host");
			},
		});
		expect(await refused.failure("getMarketplaceCatalog")).toContain("Unable to resolve host");
	});

	test("rows with no id or an unknown type are dropped before the page sees them", () => {
		const rows = catalogRows({
			entries: [
				{ id: "ok", type: "mcp", name: "Ok" },
				{ type: "mcp", name: "No id" },
				{ id: "weird", type: "widget", name: "Widget" },
				null,
				"junk",
			],
		});
		expect(rows.map((row) => row.id)).toEqual(["ok"]);
	});
});

describe("reading a marketplace install command", () => {
	test("a stdio row keeps its command verbatim after the -- separator", () => {
		const install = parseMarketplaceMcpInstall(["aikido", "--", "npx", "-y", "@aikidosec/mcp@1.0.9"]);
		expect(install).toEqual({ name: "aikido", transport: "stdio", command: "npx", args: ["-y", "@aikidosec/mcp@1.0.9"] });
	});

	test("a remote row is one URL, with `http` meaning streamable HTTP", () => {
		const install = parseMarketplaceMcpInstall(["airtable", "--transport", "http", "https://mcp.airtable.com/mcp"]);
		expect(install).toEqual({ name: "airtable", transport: "streamableHttp", url: "https://mcp.airtable.com/mcp" });
	});

	test("headers ride along on a remote row and are rejected on a process", () => {
		const remote = parseMarketplaceMcpInstall(["x", "--transport=sse", "--header", "Authorization: Bearer t", "https://a.test/sse"]);
		expect(remote.headers).toEqual({ Authorization: "Bearer t" });
		expect(remote.transport).toBe("sse");

		expect(() => parseMarketplaceMcpInstall(["x", "--header", "A: b", "--", "npx", "-y", "p"])).toThrow(/environment variables/);
		expect(() => parseMarketplaceMcpInstall(["x", "--transport", "http", "--header", "not a header", "https://a.test"])).toThrow(
			/Header-Name/,
		);
	});

	test("an unusable row says what is wrong with it", () => {
		expect(() => parseMarketplaceMcpInstall(["x", "--transport"])).toThrow(/--transport requires a value/);
		expect(() => parseMarketplaceMcpInstall(["x", "--transport", "carrier-pigeon", "https://a.test"])).toThrow(/Unknown MCP transport/);
		expect(() => parseMarketplaceMcpInstall(["x", "--transport", "http", "ftp://a.test"])).toThrow(/not an http\(s\) URL/);
		expect(() => parseMarketplaceMcpInstall(["x", "--transport", "http", "https://a.test", "https://b.test"])).toThrow(
			/exactly one URL/,
		);
		expect(() => parseMarketplaceMcpInstall(["x", "--"])).toThrow(/no command/);
	});
});

function weatherServer(): McpServerView {
	return { name: "weather", transport: "streamableHttp", url: "https://mcp.example.com/mcp", disabled: false, state: "connected", tools: [] };
}

describe("installing and removing", () => {
	const entry = (over: Record<string, unknown>): Record<string, unknown> => ({ id: "aikido", type: "mcp", name: "Aikido", ...over });

	test("a stdio entry installs exactly like the Add MCP Server form would", async () => {
		const { port, calls } = fakePort();
		const { call } = harness({ port, log: () => {} });

		const frame = await call("installMarketplaceEntry", {
			entry: entry({ install: { args: ["aikido", "--", "npx", "-y", "@aikidosec/mcp@1.0.9"] } }),
		});

		expect(frame.grpc_response.error).toBeUndefined();
		expect((frame.grpc_response.message as { status: string }).status).toBe("installed");
		expect(calls).toEqual(["add aikido stdio npx -y @aikidosec/mcp@1.0.9"]);
	});

	test("a remote entry installs its URL, and names the env vars it still needs", async () => {
		const { port, calls } = fakePort();
		const { call } = harness({ port, log: () => {} });

		const frame = await call("installMarketplaceEntry", {
			entry: {
				id: "airtable",
				type: "mcp",
				name: "Airtable",
				install: {
					args: ["airtable", "--transport", "http", "https://mcp.airtable.com/mcp"],
					env: [{ name: "AIRTABLE_TOKEN", required: true }],
				},
			},
		});

		expect(calls).toEqual(["add airtable streamableHttp https://mcp.airtable.com/mcp"]);
		const message = frame.grpc_response.message as { output?: string };
		expect(message.output).toContain("AIRTABLE_TOKEN");
	});

	test("a skill or a plugin is refused with the reason, not a stack trace", async () => {
		const { port, calls } = fakePort();
		const { failure } = harness({ port, log: () => {} });

		const skill = await failure("installMarketplaceEntry", {
			entry: { id: "pdf-tools", type: "skill", name: "PDF Tools", install: { args: ["cline/pdf-skills"] } },
		});
		expect(skill).toContain("A skill cannot be installed from here on Android");
		expect(skill).toContain("workspace");
		expect(calls).toEqual([]);

		const plugin = await failure("uninstallMarketplaceEntry", { entry: { id: "p", type: "plugin", name: "P" } });
		expect(plugin).toContain("A plugin cannot be installed from here on Android");
	});

	test("installing what is already there is refused instead of duplicating the row", async () => {
		const configured: McpServerView = {
			name: "aikido",
			transport: "stdio",
			command: "npx",
			disabled: false,
			state: "connected",
			tools: [],
		};
		const { port, calls } = fakePort([configured]);
		const { failure } = harness({ port, log: () => {} });

		const message = await failure("installMarketplaceEntry", {
			entry: entry({ install: { args: ["aikido", "--", "npx", "-y", "p"] } }),
		});
		expect(message).toContain("already exists");
		expect(calls).toEqual([]);
	});

	test("a process cannot be installed onto a workspace that runs elsewhere", async () => {
		const { port, calls } = fakePort([], { canRunStdio: false });
		const { failure } = harness({ port, log: () => {} });

		const message = await failure("installMarketplaceEntry", { entry: entry({ install: { args: ["aikido", "--", "npx", "-y", "p"] } }) });
		expect(message).toContain("another machine");
		expect(calls).toEqual([]);

		// The same refusal must not stop a remote entry, which is exactly what that workspace should use.
		await harness({ port, log: () => {} }).call("installMarketplaceEntry", {
			entry: {
				id: "airtable",
				type: "mcp",
				name: "Airtable",
				install: { args: ["airtable", "--transport", "http", "https://mcp.airtable.com/mcp"] },
			},
		});
		expect(calls.some((call) => call.startsWith("add airtable streamableHttp"))).toBe(true);
	});

	test("installed keys match on the settings-file name, the entry id, or the display name", async () => {
		const configured: McpServerView = {
			name: "my-aikido",
			transport: "stdio",
			command: "npx",
			disabled: false,
			state: "connected",
			tools: [],
		};
		const { port } = fakePort([configured]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("listMarketplaceInstalledEntries", {
			entries: [
				{ id: "aikido", type: "mcp", name: "Aikido", install: { args: ["my-aikido", "--", "npx", "-y", "p"] } },
				// Matched by display-name normalisation, the case where a server was added by hand under a friendlier name.
				{ id: "other", type: "mcp", name: "My Aikido", install: { args: ["unrelated", "--", "npx", "-y", "p"] } },
				{ id: "airtable", type: "mcp", name: "Airtable", install: { args: ["airtable", "--transport", "http", "https://a.test"] } },
			],
		});

		expect((frame.grpc_response.message as { installedKeys: string[] }).installedKeys).toEqual(["mcp:aikido", "mcp:other"]);
	});

	test("the local list is this host's servers, with a failure worth acting on as the description", async () => {
		const broken: McpServerView = {
			name: "down-server",
			transport: "stdio",
			command: "node",
			disabled: false,
			state: "disconnected",
			error: "spawn node ENOENT",
			tools: [],
		};
		const { port } = fakePort([broken, { ...weatherServer(), disabled: true }]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("listMarketplaceLocalInstalledEntries");
		const entries = (frame.grpc_response.message as { entries: Record<string, unknown>[] }).entries;
		expect(entries[0]).toEqual({ id: "down-server", type: "mcp", name: "down-server", description: "spawn node ENOENT", enabled: true });
		expect(entries[1]?.enabled).toBe(false);
	});

	test("the switch disables a server and answers with the whole list", async () => {
		const { port, calls } = fakePort([weatherServer()]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("toggleMarketplaceLocalInstalledEntry", {
			entry: { id: "weather", type: "mcp", name: "weather" },
			enabled: false,
		});

		expect(calls).toEqual(["disabled weather=true"]);
		const entries = (frame.grpc_response.message as { entries: Record<string, unknown>[] }).entries;
		expect(entries[0]?.enabled).toBe(false);
	});

	test("toggling or removing something that is not configured says so", async () => {
		const { port, calls } = fakePort();
		const { failure } = harness({ port, log: () => {} });

		expect(await failure("toggleMarketplaceLocalInstalledEntry", { entry: { id: "ghost", type: "mcp" }, enabled: false })).toContain(
			"No MCP server named",
		);
		expect(await failure("uninstallMarketplaceLocalInstalledEntry", { entry: { id: "ghost", type: "mcp" } })).toContain(
			"No MCP server named",
		);
		expect(calls).toEqual([]);
	});

	test("uninstalling a catalog row resolves its server name and deletes it", async () => {
		const { port, calls } = fakePort([{ ...weatherServer(), name: "aikido" }]);
		const { call } = harness({ port, log: () => {} });

		const frame = await call("uninstallMarketplaceEntry", { entry: entry({ install: { args: ["aikido", "--", "npx", "-y", "p"] } }) });

		expect(calls).toEqual(["delete aikido"]);
		expect((frame.grpc_response.message as { status: string }).status).toBe("uninstalled");
	});

	test("with no core bundle attached, reads answer empty and installs explain the gap", async () => {
		const { call, failure } = harness({ log: () => {}, fetch: bridgeReturning(CATALOG) });

		expect(((await call("listMarketplaceLocalInstalledEntries")).grpc_response.message as { entries: unknown[] }).entries).toEqual([]);
		expect(
			(
				(await call("listMarketplaceInstalledEntries", { entries: [{ id: "aikido", type: "mcp", install: { args: ["aikido"] } }] }))
					.grpc_response.message as { installedKeys: string[] }
			).installedKeys,
		).toEqual([]);
		expect(
			await failure("installMarketplaceEntry", { entry: entry({ install: { args: ["aikido", "--", "npx", "-y", "p"] } }) }),
		).toContain("cline-core.cjs");
		// Browsing does not need the runtime, so it still works — which is why the phone can list a catalog at all.
		expect((await call("getMarketplaceCatalog")).grpc_response.error).toBeUndefined();
	});
});
