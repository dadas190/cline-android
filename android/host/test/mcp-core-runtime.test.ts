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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
		// The suite writes `settingsPath` directly, so its parent has to exist — the runtime only creates directories when it
		// writes a file itself. Without this every test in here fails with ENOENT (and did, silently, while the suite skipped).
		mkdirSync(join(dir, "settings"), { recursive: true });
		settingsPath = join(dir, "settings", "cline_mcp_settings.json");
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("the first turn waits for boot's connects up to a cap, and only the first turn ever waits", async () => {
		// Nothing is connecting, so the wait must be free — a message never pays for a settle that already happened.
		writeFileSync(settingsPath, JSON.stringify({ mcpServers: {} }, null, 2));
		const idle = createMcpRuntime!({ fetch: refusingFetch(), settingsPath, autoConnect: false });
		const idleStart = Date.now();
		await idle.waitForInitialConnect(5_000);
		expect(Date.now() - idleStart).toBeLessThan(500);
		await idle.dispose();

		// A connect that never answers: the cap is the exit, so the first message still goes out — with whatever connected
		// by then, which here is nothing. Not disposed: its connect can never settle, and `dispose` would await it.
		writeFileSync(
			settingsPath,
			JSON.stringify({ mcpServers: { slow: { type: "streamableHttp", url: "http://127.0.0.1:1/mcp" } } }, null, 2),
		);
		const hanging = createMcpRuntime!({
			fetch: (() => new Promise<never>(() => {})) as AnyRuntime,
			settingsPath,
			autoConnect: true,
		});

		// Registration is async; wait for the connect to actually be in flight, otherwise this asserts nothing.
		const registered = Date.now() + 1_000;
		while (
			Date.now() < registered &&
			!(hanging.servers() as AnyRuntime[]).some((server) => server.state === "connecting")
		) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}

		const hangStart = Date.now();
		await hanging.waitForInitialConnect(80);
		expect(Date.now() - hangStart).toBeGreaterThanOrEqual(40);

		// One-shot: it returns at once now even though that server is still mid-connect, so a dead server cannot add latency to
		// every message after the first.
		const againStart = Date.now();
		await hanging.waitForInitialConnect(5_000);
		expect(Date.now() - againStart).toBeLessThan(500);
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

	test("a stdio launch carries only the entry's own env, never the app's Android environment", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({
				mcpServers: {
					ddgs: { type: "stdio", command: "ddgs", args: ["mcp"], env: { DDGS_REGION: "eu" } },
				},
			}),
		);

		const launched: string[] = [];
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			distroAlias: "alpine",
			pipe: {
				openMcpPipe: () => JSON.stringify({ port: 41234, token: "tok-1" }),
				writeMcpPipe: () => "",
				closeMcpPipe: () => undefined,
				runCommand: (json: string) => {
					launched.push(String((JSON.parse(json) as { command?: unknown }).command ?? ""));
				},
			},
		});

		// The launch happens before the handshake, so wait for the command rather than for the connect to settle — nothing
		// answers this pipe, so the connect never settles.
		const pending = runtime.restartServer("ddgs") as Promise<void>;
		pending.catch(() => undefined);
		for (let attempt = 0; attempt < 100 && launched.length === 0; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		const script = launched[0] ?? "";
		expect(script).toContain("exec 3<>/dev/tcp/127.0.0.1/41234");
		// The SDK merges `process.env` into every stdio launch, and on a phone that is Android's environment. Replaying it
		// with `env VAR=…` replaces the target's own PATH, which is how `ddgs mcp` died on device with
		// "env: can't execute 'ddgs': No such file or directory" while every unit test stayed green.
		// (Each part is shell-quoted by `shq`, so match the quoted form — an unquoted expectation here fails forever.)
		expect(script).toContain("proot-distro login 'alpine' -- env 'DDGS_REGION=eu' 'ddgs' 'mcp'");
		expect(script).not.toContain("PATH=");
		// Nothing reads a server's stderr — not the panel, not a turn — so by default it goes to /dev/null rather
		// than an append with no cap or rotation on a phone's storage. The next test covers flipping it back on.
		expect(script).toContain("2>>/dev/null");
		expect(script).not.toContain("mkdir -p ");

		// Not disposed: nothing answers this pipe, so `dispose` would sit on the pending initialize for its full 10 s budget.
	});

	test("an SSH workspace launches the server on a channel and fires no dial-in", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({ mcpServers: { ddgs: { type: "stdio", command: "ddgs", args: ["mcp"] } } }),
		);

		const opened: [string, string][] = [];
		const launched: string[] = [];
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			// Told, not guessed: boot.js reads this from `__clinePaths.stdioTransport`, which the engine writes when it
			// resolved a saved connection for the workspace — the same decision that decides where every command runs.
			remote: true,
			pipe: {
				openMcpPipe: (id: string, json: string) => {
					opened.push([id, json]);
					// What `McpSshPipeServer` answers: a channel is being opened, and there is no port or token to hand back.
					return JSON.stringify({ channel: true });
				},
				writeMcpPipe: () => "",
				closeMcpPipe: () => undefined,
				runCommand: (json: string) => {
					launched.push(json);
				},
			},
		});

		// The open happens before the handshake, so wait for that rather than for the connect to settle — nothing answers
		// this pipe, so the connect never settles.
		const pending = runtime.restartServer("ddgs") as Promise<void>;
		pending.catch(() => undefined);
		for (let attempt = 0; attempt < 100 && opened.length === 0; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		const [id, json] = opened[0] ?? ["", "{}"];
		expect(id).toContain("mcp-ddgs");
		const request = JSON.parse(json) as { name: string; command: string };
		expect(request.name).toBe("ddgs");
		// The command line rides in the open request, because the app opens the channel with it.
		expect(request.command).toContain("sh -c ");
		expect(request.command).toContain("ddgs");
		// The whole point of the reversal: nothing dials in, because nothing on the far side can reach a loopback port on
		// this phone. A dial-in script fired here would be a server that never starts and a 25 s wait to find out.
		expect(launched).toEqual([]);
	});

	test("a stdio command that is not on the target reports what to install instead of dying silently", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({ mcpServers: { search: { type: "stdio", command: "npx", args: ["-y", "some-server"] } } }),
		);

		const launched: string[] = [];
		const probes: string[] = [];
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			stdioProbe: async (script: string) => {
				probes.push(script);
				return { stdout: "cline-missing\n", exitCode: 0 };
			},
			pipe: {
				openMcpPipe: () => JSON.stringify({ port: 41234, token: "tok-1" }),
				writeMcpPipe: () => "",
				closeMcpPipe: () => undefined,
				runCommand: (json: string) => {
					launched.push(json);
				},
			},
		});

		await runtime.restartServer("search");

		expect(probes).toHaveLength(1);
		expect(probes[0]).toContain("command -v 'npx'");
		// The point of asking first: no Termux launch, so nothing can exit with a code that explains nothing.
		expect(launched).toEqual([]);
		const blocked = (runtime.servers() as AnyRuntime[]).find((server) => server.name === "search");
		expect(blocked.state).toBe("disconnected");
		expect(blocked.error).toMatch(/"npx" is not installed/);

		await runtime.dispose();
	});

	test("an inconclusive command check launches the server anyway — it may sharpen a message, not withhold a tool", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({ mcpServers: { search: { type: "stdio", command: "ddgs", args: ["mcp"] } } }),
		);

		const launched: string[] = [];
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			// Termux answering something unrelated (permission revoked, guest not mounted) says nothing about `ddgs`.
			stdioProbe: async () => ({ stdout: "proot-distro: no such distro", exitCode: 1 }),
			pipe: {
				openMcpPipe: () => JSON.stringify({ port: 41234, token: "tok-1" }),
				writeMcpPipe: () => "",
				closeMcpPipe: () => undefined,
				runCommand: (json: string) => {
					launched.push(json);
				},
			},
		});

		const pending = runtime.restartServer("search") as Promise<void>;
		pending.catch(() => undefined);
		for (let attempt = 0; attempt < 100 && launched.length === 0; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		expect(launched).toHaveLength(1);
		const row = (runtime.servers() as AnyRuntime[]).find((server) => server.name === "search");
		expect(row?.error ?? "").not.toMatch(/is not installed/);

		// Not disposed: nothing answers this pipe, so `dispose` would wait out the initialize timeout.
	});


	test("logStdioOutput puts stderr back in a file, and makes the directory first", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({
				logStdioOutput: true,
				mcpServers: { ddgs: { type: "stdio", command: "ddgs", args: ["mcp"] } },
			}),
		);

		const launched: string[] = [];
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			pipe: {
				openMcpPipe: () => JSON.stringify({ port: 41234, token: "tok-1" }),
				writeMcpPipe: () => "",
				closeMcpPipe: () => undefined,
				runCommand: (json: string) => {
					launched.push(String((JSON.parse(json) as { command?: unknown }).command ?? ""));
				},
			},
		});

		const pending = runtime.restartServer("ddgs") as Promise<void>;
		pending.catch(() => undefined);
		for (let attempt = 0; attempt < 100 && launched.length === 0; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		const script = launched[0] ?? "";
		expect(script).toContain("2>>'/data/data/com.termux/files/home/.cline/mcp/ddgs.log'");
		// Bash opens the redirect before exec'ing anything, so a directory that does not exist kills the launch with
		// nothing written anywhere to explain it — which is why the mkdir rides along when logging is on.
		expect(script).toContain("mkdir -p '/data/data/com.termux/files/home/.cline/mcp'");

		// Not disposed: nothing answers this pipe, so `dispose` would sit on the pending initialize for its full 10 s budget.
	});


	test("opening the MCP screen starts a stdio server instead of leaving it not connected", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({ mcpServers: { ddgs: { type: "stdio", command: "ddgs", args: ["mcp"] } } }),
		);

		const launched: string[] = [];
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			distroAlias: "alpine",
			pipe: {
				openMcpPipe: () => JSON.stringify({ port: 41234, token: "tok-1" }),
				writeMcpPipe: () => "",
				closeMcpPipe: () => undefined,
				runCommand: (json: string) => {
					launched.push(String((JSON.parse(json) as { command?: unknown }).command ?? ""));
				},
			},
		});

		// Boot starts nothing (a bridge costs a Termux launch), so the panel would sit on "not connected" until a message
		// forced it up. Opening the screen is intent enough.
		await runtime.wakeForUi(50);
		expect(launched.length).toBe(1);

		// The settings view and the chat's servers popover both ask within a frame of each other, and the server is still
		// mid-connect when the second asks — without the debounce that is a second bridge to the same entry.
		await runtime.wakeForUi(50);
		expect(launched.length).toBe(1);
		expect(launched[0]).toContain("exec 3<>/dev/tcp/127.0.0.1/");

		// Not disposed: nothing answers this pipe, so `dispose` would sit on the pending initialize for its full 10 s budget.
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
		mkdirSync(join(dir, "broken"), { recursive: true });
		writeFileSync(broken, "{ this is not json");

		const runtime = createMcpRuntime!({ fetch: refusingFetch(), settingsPath: broken, autoConnect: false });

		expect(runtime.servers()).toEqual([]);
	});

	test("an idle bridge closes without telling the user the server broke", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({
				mcpServers: {
					search: { type: "stdio", command: "ddgs", args: ["mcp"] },
					kept: { type: "stdio", command: "stateful", args: [], persistent: true },
				},
			}),
		);

		const launched: string[] = [];
		const logged: string[] = [];
		// The runtime's clock is injectable while the pipe registry stamps activity with the real one, so advancing this
		// offset past both budgets is what "this bridge has been quiet for five minutes" looks like from here.
		let extra = 0;
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			log: (message: string) => logged.push(message),
			idleTimeoutMs: 5_000,
			now: () => Date.now() + extra,
			pipe: {
				openMcpPipe: () => JSON.stringify({ port: 41234, token: "tok-1" }),
				writeMcpPipe: () => "",
				closeMcpPipe: () => undefined,
				runCommand: (json: string) => {
					launched.push(String((JSON.parse(json) as { command?: unknown }).command ?? ""));
				},
			},
		});

		await runtime.wakeForUi(50);
		expect(launched.length).toBe(2);

		// Opening the panel is activity. Without this window the sweep lands between two messages of one conversation, or
		// while someone is looking at the list.
		expect(runtime.sweepIdleBridges()).toBe(0);

		// Quiet past both the bridge budget and the activity grace — and only the non-persistent one goes. A
		// server that keeps state in memory, or costs seconds to start, asked to stay up and the sweep honours it.
		extra += 60_000;
		expect(runtime.sweepIdleBridges()).toBe(1);
		const closedSoFar = logged.filter((line) => line.startsWith("closing the bridge to "));
		expect(closedSoFar.length).toBe(1);
		expect(closedSoFar[0]).toContain("to search:");

		// The teardown goes through the manager rather than by yanking the socket, so what this can observe is the
		// count the sweep reports and the row it leaves behind. A client that holds a live connection hangs up on
		// stdin (EOF is what kills the process); these stubs never answer the handshake, so there is no client.

		const row = (runtime.servers() as AnyRuntime[]).find((server) => server.name === "search");
		// The process is gone and the next turn or panel open brings it back, so the row keeps saying connected. Marking it
		// red sends the user to Retry, which costs a Termux launch to arrive at the place they already were.
		expect(row?.state).toBe("connected");
		expect(row?.error).toBeUndefined();

		// Much later, the persistent one has still never been named. A bridge whose handshake never completes
		// stays in the registry until the client's own initialize timeout closes it — these stubs never answer, so
		// `search` may well be reported again; what must never appear is `kept`.
		extra += 60 * 60_000;
		runtime.sweepIdleBridges();
		expect(logged.filter((line) => line.includes("to kept:"))).toEqual([]);

		// Not disposed for the same reason as the other pipe tests: an unanswered initialize keeps `dispose` waiting.
	});


	test("idleTimeoutMs: 0 turns the sweep off entirely", async () => {
		writeFileSync(settingsPath, JSON.stringify({ mcpServers: { search: { type: "stdio", command: "ddgs", args: [] } } }));

		const closed: string[] = [];
		let extra = 0;
		const runtime = createMcpRuntime!({
			fetch: refusingFetch(),
			settingsPath,
			autoConnect: false,
			idleTimeoutMs: 0,
			now: () => Date.now() + extra,
			pipe: {
				openMcpPipe: () => JSON.stringify({ port: 41235, token: "tok-2" }),
				writeMcpPipe: () => "",
				closeMcpPipe: (id: string) => {
					closed.push(id);
				},
				runCommand: () => undefined,
			},
		});

		await runtime.wakeForUi(50);
		extra += 60 * 60_000;
		expect(runtime.sweepIdleBridges()).toBe(0);
		expect(closed).toEqual([]);
	});

	test("a server that will not start is not retried on every message", async () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({ mcpServers: { flaky: { type: "streamableHttp", url: "https://flaky.test/mcp" } } }),
		);

		let attempts = 0;
		let extra = 0;
		const runtime = createMcpRuntime!({
			fetch: (async () => {
				attempts += 1;
				throw new Error("no route to the host");
			}) as AnyRuntime,
			settingsPath,
			autoConnect: false,
			now: () => Date.now() + extra,
		});

		await runtime.wakeForUi(500);
		expect(attempts).toBeGreaterThan(0);

		// Opening the screen is intent, so it ignores the backoff. A message is not: without this every one of them pays
		// for a server that is not coming up — an offline entry used to slow down the whole chat.
		const afterWake = attempts;
		await runtime.verifyBeforeTurn(500);
		expect(attempts).toBe(afterWake);

		// Once the backoff has run out it is worth another try: the laptop may have started the server, or the phone found
		// a network. The advance is comfortably past `RETRY_BACKOFF_MS` rather than exact — that constant belongs to the
		// runtime, and a test pinned to its value would fail on a tuning change that breaks nothing.
		extra += 10 * 60_000;
		await runtime.verifyBeforeTurn(500);
		expect(attempts).toBeGreaterThan(afterWake);

		await runtime.dispose();
	});


});
