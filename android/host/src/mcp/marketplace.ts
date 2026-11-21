/**
 * `MarketplaceService` handlers: the catalog browser inside the MCP screen.
 *
 * The catalog is a public JSON file and every entry describes itself as a `cline mcp install …` command line, so
 * browsing it needs only HTTP — which this host has through the app's bridge. What the desktop does with an entry
 * differs per type: an **mcp** entry becomes a settings-file server, a **skill** entry runs `npx -y skills-cli add … -g`
 * into a global directory, and a **plugin** clones a repository into `~/.cline`.
 *
 * **Skills install here.** A catalog skill is markdown in a GitHub repository, and this host has HTTP plus a private
 * directory Cline's skill loader reads (`<CLINE_DIR>/skills`) — so `installMarketplaceSkill` in `skills.ts` fetches the
 * commit tree and downloads that directory file by file. No npm, no git, and nothing executed, which matters because a
 * skill is somebody else's text. Plugins stay refused: they bring a process model this runtime does not run, and that
 * sentence is the backstop for an older page or a hand-built request rather than the main path.
 *
 * Field names on the way out are camelCase because the page decodes frames with generated protobufjs `fromJSON`, the
 * same contract `payload.ts` documents for `McpService`.
 */

import { normalizeServerName } from "./payload";
import {
	installMarketplaceSkill,
	installedSkillDirectory,
	listInstalledSkills,
	setSkillDisabled,
	uninstallMarketplaceSkill,
	type InstalledSkill,
	type SkillDeps,
} from "./skills";
import type { HostFetch } from "../agent/provider-config";
import type { RpcRouter } from "../rpc/router";
import type { McpPort } from "./types";

/** The published catalog. Deliberately not `{appBaseUrl}`: the desktop reads this exact URL, and it is a static file. */
export const MARKETPLACE_CATALOG_URL = "https://cline.github.io/marketplace/catalog.json";

/** The part of the bridged `Response` these handlers read (see `net/http-bridge.ts`). */
interface BridgeResponse {
	ok?: boolean;
	status?: number;
	json(): Promise<unknown>;
}

export interface MarketplaceDeps {
	/** The MCP runtime; absent when the app carries no core bundle, in which case reads answer empty. */
	port?: McpPort;
	log(message: string): void;
	/** The app's bridged fetch. The runtime's own `globalThis.fetch` never settles on this host. */
	fetch?: HostFetch;
	/** Overridable for tests and for a future self-hosted catalog. */
	catalogUrl?(): string;
	/**
	 * The skills directories this host lists, switches and deletes, in loader order: `<CLINE_DIR>/skills` then
	 * `$HOME/.agents/skills`, both app-private, and index 0 is where an install lands. Overridable so a test does not write
	 * into the app's own directory.
	 */
	skillRoots?(): string[];
}

const NO_PORT = "The MCP marketplace needs the SDK core bundle (cline-core.cjs), which this app build does not carry.";

function text(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
/**
 * One catalog row → the `MarketplaceEntry` shape, keeping only what the page renders or an install needs.
 *
 * The published file spells source and homepage `repo` / `homepage` while older rows use `sourceUrl` / `homepageUrl`;
 * both are accepted so an enterprise allowlist id matches either spelling. A row with no id or no name is dropped — it
 * cannot be installed, and a blank card that does nothing when tapped is worse than one fewer result.
 */
function sanitizeEntry(raw: unknown): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object") {
		return undefined;
	}
	const record = raw as Record<string, unknown>;
	const id = text(record.id);
	const type = text(record.type);
	const name = text(record.name) ?? id;
	if (!id || !type || !name) {
		return undefined;
	}
	const install = record.install && typeof record.install === "object" ? (record.install as Record<string, unknown>) : undefined;
	const entry: Record<string, unknown> = { id, type, name, tags: stringArray(record.tags) };
	const tagline = text(record.tagline);
	const description = text(record.description);
	const author = text(record.author);
	const sourceUrl = text(record.sourceUrl) ?? text(record.repo);
	const homepageUrl = text(record.homepageUrl) ?? text(record.homepage);
	if (tagline) {
		entry.tagline = tagline;
	}
	if (description) {
		entry.description = description;
	}
	if (author) {
		entry.author = author;
	}
	if (sourceUrl) {
		entry.sourceUrl = sourceUrl;
	}
	if (homepageUrl) {
		entry.homepageUrl = homepageUrl;
	}
	if (install) {
		const env = Array.isArray(install.env)
			? install.env
					.map((item) => {
						if (!item || typeof item !== "object") {
							return undefined;
						}
						const pair = item as Record<string, unknown>;
						const envName = text(pair.name);
						if (!envName) {
							return undefined;
						}
						const envVar: Record<string, unknown> = { name: envName, required: pair.required === true };
						const envDescription = text(pair.description);
						const envUrl = text(pair.url);
						if (envDescription) {
							envVar.description = envDescription;
						}
						if (envUrl) {
							envVar.url = envUrl;
						}
						return envVar;
					})
					.filter((item): item is Record<string, unknown> => item !== undefined)
			: [];
		entry.install = {
			args: stringArray(install.args),
			env,
			...(text(install.command) ? { command: text(install.command) } : {}),
			...(text(install.notes) ? { notes: text(install.notes) } : {}),
		};
	}
	return entry;
}

/**
 * `{ entries: [...] }` → the rows this host can act on: MCP servers and skills.
 *
 * Filtering here rather than in the page keeps `listMarketplaceInstalledEntries` honest (it is handed back whatever the
 * page was shown). Plugins stay out because there is no way to run one here — a card that installs nothing is worse
 * than one fewer result, and the page's own plugin tab is already hidden on every platform.
 */
export function catalogRows(payload: unknown): Record<string, unknown>[] {
	const body = (payload ?? {}) as { entries?: unknown };
	const rows = Array.isArray(body.entries) ? body.entries : [];
	const entries: Record<string, unknown>[] = [];
	for (const row of rows) {
		const entry = sanitizeEntry(row);
		if (entry?.type === "mcp" || entry?.type === "skill") {
			entries.push(entry);
		}
	}
	return entries;
}

/** `Header-Name: value`, as `cline mcp install --header` takes it. Mirrors the SDK's parser, including its errors. */
function parseHeader(value: string): [string, string] {
	const separator = value.indexOf(":");
	const name = separator <= 0 ? "" : value.slice(0, separator).trim();
	const headerValue = separator <= 0 ? "" : value.slice(separator + 1).trim();
	if (!name || !headerValue || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
		throw new Error(`Invalid MCP header "${value}". Expected "Header-Name: header value".`);
	}
	return [name, headerValue];
}

/** `http` / `streamable-http` / `stdio` / `sse` → the transport names this host's `McpPort` takes. */
function normalizeTransport(value: string): "stdio" | "sse" | "streamableHttp" {
	const normalized = value.trim();
	if (normalized === "http" || normalized === "streamable-http") {
		return "streamableHttp";
	}
	if (normalized === "stdio" || normalized === "sse" || normalized === "streamableHttp") {
		return normalized;
	}
	throw new Error(`Unknown MCP transport "${value}". Use stdio, http, or sse.`);
}

function isHttpUrl(value: string): boolean {
	if (!/^https?:\/\//i.test(value)) {
		return false;
	}
	try {
		new URL(value);
		return true;
	} catch {
		return false;
	}
}

export interface MarketplaceMcpInstall {
	name: string;
	transport: "stdio" | "sse" | "streamableHttp";
	command?: string;
	args?: string[];
	url?: string;
	headers?: Record<string, string>;
}

/**
 * `install.args` → what to write into the settings file.
 *
 * The catalog's own format, parsed the way `@cline/core`'s `parseMcpInstallArgs` does so both hosts read the same row
 * identically: args[0] is the server name, `--transport` and `--header` are options, a bare `--` ends option parsing and
 * makes everything after it the verbatim stdio command (without that the separator itself becomes the command), and a
 * remote entry is exactly one URL. It is reimplemented rather than imported because `@cline/*` stays external in this
 * bundle, and an RPC service file that pulled the SDK in would fail on device while typechecking fine on a laptop with
 * the SDK linked — the same class of seam `boot-host-options.test.ts` exists to catch.
 */
export function parseMarketplaceMcpInstall(args: readonly string[]): MarketplaceMcpInstall {
	const [rawName, ...rest] = args;
	const name = normalizeServerName(rawName);
	let transport = "stdio";
	const headerValues: string[] = [];
	const target: string[] = [];
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index] as string;
		if (arg === "--") {
			target.push(...rest.slice(index + 1).filter((item) => typeof item === "string"));
			break;
		}
		if (arg === "--transport") {
			const value = text(rest[index + 1]);
			if (!value) {
				throw new Error("--transport requires a value.");
			}
			transport = value;
			index++;
			continue;
		}
		if (arg.startsWith("--transport=")) {
			transport = arg.slice("--transport=".length);
			continue;
		}
		if (arg === "--header") {
			const value = text(rest[index + 1]);
			if (!value) {
				throw new Error("--header requires a value.");
			}
			headerValues.push(value);
			index++;
			continue;
		}
		if (arg.startsWith("--header=")) {
			const inline = text(arg.slice("--header=".length));
			if (!inline) {
				throw new Error("--header requires a value.");
			}
			headerValues.push(inline);
			continue;
		}
		target.push(arg);
	}

	const kind = normalizeTransport(transport);
	const headers: Record<string, string> = {};
	for (const header of headerValues) {
		const [headerName, headerValue] = parseHeader(header);
		headers[headerName] = headerValue;
	}

	if (kind === "stdio") {
		if (headerValues.length > 0) {
			throw new Error("A local (stdio) MCP server cannot take request headers — set environment variables instead.");
		}
		const [command, ...commandArgs] = target;
		if (!text(command)) {
			throw new Error("This marketplace entry has no command. It expects a process to run, and there is nothing to start.");
		}
		const launch: MarketplaceMcpInstall = { name, transport: kind, command: (command as string).trim() };
		if (commandArgs.length > 0) {
			launch.args = commandArgs;
		}
		return launch;
	}

	if (target.length !== 1) {
		throw new Error(
			target.length === 0
				? "This marketplace entry has no server URL."
				: `Expected exactly one URL for a ${kind} MCP server, but the entry lists ${String(target.length)} arguments.`,
		);
	}
	const url = text(target[0]);
	if (!url || !isHttpUrl(url)) {
		throw new Error(`"${String(target[0] ?? "")}" is not an http(s) URL, which a remote MCP server needs.`);
	}
	const remote: MarketplaceMcpInstall = { name, transport: kind, url };
	if (Object.keys(headers).length > 0) {
		remote.headers = headers;
	}
	return remote;
}

/** The args of a catalog entry (or of the echo the page sent back), defensively. */
function entryArgs(entry: Record<string, unknown> | undefined): string[] {
	const install = entry?.install && typeof entry.install === "object" ? (entry.install as Record<string, unknown>) : undefined;
	return stringArray(install?.args);
}

/** Env vars the catalog marks required — named in the install result so the user knows what to fill in next. */
function requiredEnvNames(entry: Record<string, unknown> | undefined): string[] {
	const install = entry?.install && typeof entry.install === "object" ? (entry.install as Record<string, unknown>) : undefined;
	if (!Array.isArray(install?.env)) {
		return [];
	}
	return (install.env as unknown[])
		.map((item) => (item && typeof item === "object" ? text((item as Record<string, unknown>).name) : undefined))
		.filter((item): item is string => item !== undefined);
}

/** Matches the desktop's `normalizeMatchValue`, so both hosts call the same server installed. */
function matchKey(value: string | undefined): string {
	return (value ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/**
 * The configured server this entry installs, if any.
 *
 * Three candidates because the catalog is not consistent about naming: the install args carry the settings-file name,
 * while `id` and `name` are display spellings of it. Same rule the desktop uses, so a server shows as installed in both
 * hosts or neither.
 */
function installedServerName(port: McpPort, entry: Record<string, unknown>): string | undefined {
	const args = entryArgs(entry);
	const candidates = new Set([matchKey(args[0]), matchKey(text(entry.id)), matchKey(text(entry.name))]);
	candidates.delete("");
	return port.servers().find((server) => candidates.has(matchKey(server.name)))?.name;
}

/** Why a plugin cannot be installed here — the backstop for an older page or a hand-built request. */
function refusePlugin(name: string): never {
	throw new Error(
		`A plugin cannot be installed from here on Android: it brings a process model this runtime does not run (${name}). ` +
			`Install its MCP server instead, or use a computer.`,
	);
}

/**
 * The phone's own servers and skills as `MarketplaceLocalInstalledEntry` rows: switch plus trash, matched to catalog
 * rows by name.
 *
 * Skills carry `source: "global"` because both directories they come from are app-global (`<CLINE_DIR>/skills`,
 * `$HOME/.agents/skills`); the desktop labels the first one "Global" too. Workspace skill rows stay out — see
 * `defaultSkillRoots` for why reading the workspace would cost a transport round trip per panel open.
 */
function localEntries(port: McpPort | undefined, skills: readonly InstalledSkill[]): Record<string, unknown>[] {
	const servers = (port?.servers() ?? []).map((server) => {
		const row: Record<string, unknown> = {
			id: server.name,
			type: "mcp",
			name: server.name,
			// The desktop passes its connection status here; a failure is the only part a phone user can act on, and the
			// MCP panel already shows the plain state.
			enabled: server.disabled !== true,
		};
		if (server.error) {
			row.description = server.error;
		}
		return row;
	});
	return [
		...servers,
		...skills.map((skill) => {
			const row: Record<string, unknown> = {
				id: skill.name,
				type: "skill",
				name: skill.name,
				path: skill.path,
				source: "global",
				enabled: !skill.disabled,
			};
			// The summary is what turns a list of directory names into something readable on a phone, and the page shows it
			// under the name when present.
			if (skill.description) {
				row.description = skill.description;
			}
			return row;
		}),
	];
}
export function registerMarketplaceService(router: RpcRouter, deps: MarketplaceDeps): void {
	const { port } = deps;
	const catalogUrl = () => deps.catalogUrl?.() ?? MARKETPLACE_CATALOG_URL;

	/**
	 * The skills helpers read and write app-private storage, so they need neither the MCP runtime nor a core bundle —
	 * only the fetch. Listing, toggling and deleting never touch the network, which is why a build without an HTTP
	 * bridge can still show and remove what is already installed; the sentence below is what an install says there.
	 */
	const skillRuntime: SkillDeps = {
		fetch: async (url, init) => {
			if (!deps.fetch) {
				throw new Error("Installing a skill needs the app's HTTP bridge, which this build does not have.");
			}
			return (await deps.fetch(url, init)) as Awaited<ReturnType<SkillDeps["fetch"]>>;
		},
		...(deps.skillRoots ? { skillRoots: deps.skillRoots } : {}),
		log: deps.log,
	};
	const installedSkills = () => listInstalledSkills(skillRuntime);

	const requirePort = (): McpPort => {
		if (!port) {
			throw new Error(NO_PORT);
		}
		return port;
	};

	router.registerUnary("MarketplaceService", "getMarketplaceCatalog", async () => {
		if (!deps.fetch) {
			// Rejecting rather than answering `{ entries: [] }`: the page keeps its seeded state and shows the failure on a
			// rejection, while an empty catalog renders as "the marketplace has nothing in it" — a different, wrong claim.
			throw new Error("This host has no HTTP bridge, so it cannot reach the MCP marketplace catalog.");
		}
		let response: BridgeResponse;
		try {
			response = (await deps.fetch(catalogUrl(), { headers: { Accept: "application/json" } })) as BridgeResponse;
		} catch (error) {
			deps.log(`[marketplace] catalog request failed: ${String((error as Error)?.message ?? error)}`);
			throw new Error(`Could not reach the marketplace: ${String((error as Error)?.message ?? error)}`);
		}
		if (!response?.ok) {
			const status = String(response?.status ?? "?");
			deps.log(`[marketplace] catalog responded ${status}`);
			throw new Error(`The marketplace catalog responded ${status}.`);
		}
		const entries = catalogRows(await response.json());
		deps.log(`[marketplace] catalog: ${String(entries.length)} MCP entry(s)`);
		return { entries };
	});

	router.registerUnary("MarketplaceService", "listMarketplaceInstalledEntries", (message: { entries?: unknown }) => {
		const rows = Array.isArray(message?.entries) ? (message.entries as Record<string, unknown>[]) : [];
		const keys: string[] = [];
		for (const entry of rows) {
			if (entry.type === "mcp") {
				if (port && installedServerName(port, entry)) {
					keys.push(`mcp:${String(entry.id ?? "")}`);
				}
				continue;
			}
			if (entry.type === "skill" && installedSkillDirectory(entry, skillRuntime)) {
				keys.push(`skill:${String(entry.id ?? "")}`);
			}
		}
		return { installedKeys: keys };
	});

	router.registerUnary(
		"MarketplaceService",
		"listMarketplaceLocalInstalledEntries",
		() => ({ entries: localEntries(port, installedSkills()) }),
	);

	router.registerUnary("MarketplaceService", "installMarketplaceEntry", async (message: { entry?: Record<string, unknown> }) => {
		const entry = message?.entry;
		if (!entry) {
			throw new Error("A marketplace entry is required.");
		}
		const id = text(entry.id) ?? "";
		const type = text(entry.type) ?? "";
		const name = text(entry.name) ?? id;
		if (type === "plugin") {
			refusePlugin(name);
		}
		if (type === "skill") {
			const installed = await installMarketplaceSkill(entry, skillRuntime);
			return {
				id,
				type: "skill",
				status: "installed",
				message: `Installed ${installed.name} (${installed.files} file(s)).`,
				...(installed.skipped.length > 0
					? { output: `Skipped ${installed.skipped.length} file(s) too large for a skill.` }
					: {}),
			};
		}
		const args = entryArgs(entry);
		if (args.length === 0) {
			throw new Error(`"${name}" has no install arguments, so there is nothing to add.`);
		}
		const runtime = requirePort();
		const install = parseMarketplaceMcpInstall(args);
		if (runtime.servers().some((server) => server.name === install.name)) {
			throw new Error(
				`An MCP server named "${install.name}" already exists. Remove it from the installed list first, then install again.`,
			);
		}
		if (install.transport === "stdio" && runtime.canRunStdio && !runtime.canRunStdio()) {
			throw new Error(
				`"${name}" runs as a process, and this workspace is on another machine that cannot reach the app's pipe. ` +
					`Expose the server over http(s) instead, or pick a remote entry.`,
			);
		}
		await runtime.addServer({
			name: install.name,
			transport: install.transport,
			...(install.url ? { url: install.url } : {}),
			...(install.headers ? { headers: install.headers } : {}),
			...(install.command ? { command: install.command } : {}),
			...(install.args ? { args: install.args } : {}),
		});
		deps.log(`[marketplace] installed ${install.name} (${install.transport})`);
		const required = requiredEnvNames(entry);
		const result: Record<string, unknown> = { id, type: "mcp", status: "installed", message: `Installed ${name}.` };
		if (required.length > 0) {
			// The catalog declares what a server needs and the desktop makes you edit the settings file to supply it. Naming
			// them in the result is the most this RPC can do — the page does not render `output`, but the host log keeps it.
			result.output = `It expects ${required.join(", ")}. Set those with "Add MCP Server" → Environment variables.`;
		}
		return result;
	});

	router.registerUnary("MarketplaceService", "uninstallMarketplaceEntry", async (message: { entry?: Record<string, unknown> }) => {
		const entry = message?.entry;
		if (!entry) {
			throw new Error("A marketplace entry is required.");
		}
		const type = text(entry.type) ?? "";
		const name = text(entry.name) ?? text(entry.id) ?? "";
		if (type === "plugin") {
			refusePlugin(name);
		}
		if (type === "skill") {
			const removed = uninstallMarketplaceSkill(entry, skillRuntime);
			return {
				id: text(entry.id) ?? removed.name,
				type: "skill",
				status: "uninstalled",
				message: `Removed ${removed.name}.`,
			};
		}
		const runtime = requirePort();
		const existing = installedServerName(runtime, entry);
		if (!existing) {
			throw new Error(`No MCP server named "${name}" is installed, so there is nothing to remove.`);
		}
		await runtime.deleteServer(existing);
		deps.log(`[marketplace] removed ${existing}`);
		return { id: text(entry.id) ?? existing, type: "mcp", status: "uninstalled", message: `Removed ${existing}.` };
	});

	router.registerUnary(
		"MarketplaceService",
		"toggleMarketplaceLocalInstalledEntry",
		async (message: { entry?: Record<string, unknown>; enabled?: boolean }) => {
			const entry = message?.entry;
			const type = text(entry?.type) ?? "";
			if (type === "plugin") {
				refusePlugin(text(entry?.name) ?? text(entry?.id) ?? "that item");
			}
			if (type === "skill") {
				// The switch is the skill's own frontmatter flag — the one the loader reads — so this takes effect on the
				// next turn with no reload, and no settings file anywhere near it.
				setSkillDisabled(entry ?? {}, message?.enabled !== true, skillRuntime);
				return { entries: localEntries(port, installedSkills()) };
			}
			const runtime = requirePort();
			const name = normalizeServerName(text(entry?.id) ?? text(entry?.name));
			if (!runtime.servers().some((server) => server.name === name)) {
				throw new Error(`No MCP server named "${name}" is configured.`);
			}
			await runtime.setDisabled(name, message?.enabled !== true);
			return { entries: localEntries(runtime, installedSkills()) };
		},
	);

	router.registerUnary(
		"MarketplaceService",
		"uninstallMarketplaceLocalInstalledEntry",
		async (message: { entry?: Record<string, unknown> }) => {
			const entry = message?.entry;
			const type = text(entry?.type) ?? "";
			if (type === "plugin") {
				refusePlugin(text(entry?.name) ?? text(entry?.id) ?? "that item");
			}
			if (type === "skill") {
				const removed = uninstallMarketplaceSkill(entry ?? {}, skillRuntime);
				return {
					id: removed.name,
					type: "skill",
					status: "uninstalled",
					message: `Removed ${removed.name}.`,
				};
			}
			const runtime = requirePort();
			const name = normalizeServerName(text(entry?.id) ?? text(entry?.name));
			if (!runtime.servers().some((server) => server.name === name)) {
				throw new Error(`No MCP server named "${name}" is configured.`);
			}
			await runtime.deleteServer(name);
			deps.log(`[marketplace] removed ${name}`);
			return { id: name, type: "mcp", status: "uninstalled", message: `Removed ${name}.` };
		},
	);
}


