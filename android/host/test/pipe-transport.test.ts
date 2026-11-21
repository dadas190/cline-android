/**
 * The stdio pipe: the script a server is launched with, and the registry that pumps bytes to it.
 *
 * Nothing here can be tried on a laptop — `/dev/tcp` is Termux's bash and the socket is Kotlin's — so what these tests hold
 * are the two things a device cannot tell you apart when they break: *what the launched command line says* (a wrong fd, an
 * unquoted argument, or a missing `exec` produces a server that starts and answers nothing), and *whether bytes that arrive
 * before the client subscribes survive* (an `initialize` reply that beats the reader is otherwise silently dropped, which
 * looks like a server that refuses to handshake).
 */

import { describe, expect, test } from "bun:test";
import { PipeRegistry, type PipeNative, dialInRequest, dialInScript, pipeLogPath } from "../src/exec/pipe";
import { findShellGroupErrors } from "./support/shell-syntax";

interface FakeOptions {
	port?: number;
	token?: string;
	/** What `openMcpPipe` answers instead of a socket — the app refusing or failing to bind. */
	openError?: string;
	/** The exception the launcher raises, e.g. Termux refusing a second command. */
	launchThrows?: string;
	/**
	 * When set, `writeMcpPipe` refuses until this returns true — exactly what the app does while the launched server has not
	 * dialled in yet ("nothing has connected to <id> yet"). Tests that need the real race use it; everything else writes freely.
	 */
	writesAccepted?: () => boolean;
}

function fakeNative(options: FakeOptions = {}) {
	const launched: string[] = [];
	const written: [string, string][] = [];
	const closed: string[] = [];
	const native: PipeNative = {
		openMcpPipe: () =>
			options.openError
				? JSON.stringify({ error: options.openError })
				: JSON.stringify({ port: options.port ?? 41_234, token: options.token ?? "tok" }),
		writeMcpPipe: (id, base64) => {
			if (options.writesAccepted && !options.writesAccepted()) {
				return `nothing has connected to ${id} yet`;
			}
			written.push([id, base64]);
			return "";
		},
		closeMcpPipe: (id) => {
			closed.push(id);
		},
		runCommand: (json) => {
			if (options.launchThrows) {
				throw new Error(options.launchThrows);
			}
			launched.push(json);
		},
	};
	return { native, launched, written, closed };
}

/** The command line the app will hand Termux, decoded out of the launch request. */
function scriptOf(launched: string[]): string {
	const request = JSON.parse(launched[0] ?? "{}") as { command: string };
	return request.command;
}

describe("dialInScript", () => {
	test("hands the socket to the runtime and nothing else", () => {
		const script = dialInScript({ name: "echo", command: "node", args: ["/home/srv.js"], port: 41_234, token: "tok" });

		expect(script).toContain("exec 3<>/dev/tcp/127.0.0.1/41234");
		expect(script.indexOf("printf %s 'tok")).toBeLessThan(script.indexOf(">&3"));
		// `exec` in front of the runtime is what makes EOF reach the server: without it a bash stays in between, keeps the
		// socket open, and the next connect finds a process that thinks it is still talking to someone.
		expect(
			script.endsWith("exec 'node' '/home/srv.js' <&3 >&3 2>>'/data/data/com.termux/files/home/.cline/mcp/echo.log'"),
		).toBe(true);
		expect(script).not.toContain("proot-distro");
	});

	test("runs the runtime inside the guest but dials from native bash", () => {
		const script = dialInScript({
			name: "echo",
			command: "node",
			args: ["srv.js"],
			port: 41_234,
			token: "tok",
			distroAlias: "ubuntu",
		});

		expect(script).toContain("exec proot-distro login 'ubuntu' -- 'node' 'srv.js' <&3 >&3");
	});

	test("sets the environment only when there is something to set", () => {
		const plain = dialInScript({ name: "a", command: "npx", args: ["-y", "mcp"], port: 1, token: "t" });
		expect(plain).not.toContain(" env ");

		const configured = dialInScript({
			name: "a",
			command: "node",
			args: [],
			env: { LOG_LEVEL: "debug", HOME_DIR: "/data/x y" },
			port: 1,
			token: "t",
		});
		expect(configured).toContain("exec env 'LOG_LEVEL=debug' 'HOME_DIR=/data/x y' 'node' <&3 >&3");
	});

	test("quotes an argument that contains a quote", () => {
		const script = dialInScript({ name: "a", command: "sh", args: ["it's"], port: 1, token: "t" });

		expect(script).toContain("'it'\\''s'");
	});

	test("changes directory without refusing to start when it is missing", () => {
		const script = dialInScript({ name: "a", command: "node", args: [], cwd: "/data/x y", port: 1, token: "t" });

		expect(script).toContain("cd '/data/x y' 2>/dev/null || true");
	});

	test("says so when loopback cannot be reached, rather than hanging on a connect", () => {
		const script = dialInScript({ name: "a", command: "node", args: [], port: 1, token: "t" });

		expect(script).toContain("exit 1; }");
	});

	test("parses as shell", () => {
		const script = dialInScript({
			name: "a b",
			command: "node",
			args: ["one two", "it's"],
			cwd: "/tmp/a b",
			env: { K: "v" },
			distroAlias: "debian",
			port: 41_234,
			token: "t",
		});

		expect(findShellGroupErrors(script)).toEqual([]);
	});
});

describe("pipeLogPath", () => {
	test("keeps a server name out of the path", () => {
		expect(pipeLogPath("..")).toBe("/data/data/com.termux/files/home/.cline/mcp/-.log");
		expect(pipeLogPath("My Server (v2)")).toBe("/data/data/com.termux/files/home/.cline/mcp/My-Server--v2-.log");
	});
});

describe("dialInRequest", () => {
	test("launches in the background, because a dial-in never exits", () => {
		const request = JSON.parse(dialInRequest("exec 3<>/dev/tcp/127.0.0.1/1")) as {
			command: string;
			background: boolean;
		};

		expect(request.background).toBe(true);
		expect(request.command).toContain("/dev/tcp");
	});
});

describe("PipeRegistry", () => {
	test("binds, launches, and hands back a pipe in one synchronous call", () => {
		const { native, launched } = fakeNative({ port: 40_111, token: "abc" });
		const registry = new PipeRegistry(native);
		registry.install();

		const pipe = registry.open({ name: "echo", command: "node", args: ["s.js"] });

		expect(pipe.id).toContain("mcp-echo");
		expect(launched).toHaveLength(1);
		expect(scriptOf(launched)).toContain("exec 3<>/dev/tcp/127.0.0.1/40111");
		expect(scriptOf(launched)).toContain("printf %s 'abc");
	});

	test("refuses to launch when the app could not bind a socket", () => {
		const { native, launched } = fakeNative({ openError: "no loopback address is available" });
		const registry = new PipeRegistry(native);

		expect(() => registry.open({ name: "echo", command: "node" })).toThrow("no loopback address is available");
		expect(launched).toEqual([]);
	});

	test("closes the socket again when launching fails", () => {
		const { native, closed } = fakeNative({ launchThrows: "Termux is busy" });
		const registry = new PipeRegistry(native);

		expect(() => registry.open({ name: "echo", command: "node" })).toThrow("Could not start echo: Termux is busy");
		expect(closed).toHaveLength(1);
	});

	test("keeps bytes that arrive before anyone subscribed", () => {
		const { native } = fakeNative();
		const registry = new PipeRegistry(native);
		registry.install();

		const pipe = registry.open({ name: "echo", command: "node" });
		const globals = globalThis as unknown as { __clineMcpPipeData: (id: string, base64: string) => void };
		globals.__clineMcpPipeData(pipe.id, Buffer.from('{"jsonrpc":"2.0"}\n').toString("base64"));

		const seen: string[] = [];
		pipe.onData((bytes) => seen.push(Buffer.from(bytes).toString("utf8")));

		expect(seen).toEqual(['{"jsonrpc":"2.0"}\n']);
	});

	test("writes base64 out and refuses once closed", async () => {
		const { native, written } = fakeNative();
		const registry = new PipeRegistry(native);
		registry.install();

		const pipe = registry.open({ name: "echo", command: "node" });
		await pipe.write(new Uint8Array([1, 2, 3]));
		expect(written).toEqual([[pipe.id, Buffer.from([1, 2, 3]).toString("base64")]]);

		pipe.close("the server went away");
		await expect(pipe.write(new Uint8Array([1]))).rejects.toThrow("the server went away");
	});

	test("reports the close reason from the app exactly once", () => {
		const { native } = fakeNative();
		const registry = new PipeRegistry(native);
		registry.install();

		const pipe = registry.open({ name: "echo", command: "node" });
		const globals = globalThis as unknown as { __clineMcpPipeClosed: (id: string, reason?: string) => void };

		const reasons: string[] = [];
		pipe.onClosed((reason) => reasons.push(reason));
		globals.__clineMcpPipeClosed(pipe.id, "peer closed");
		globals.__clineMcpPipeClosed(pipe.id, "peer closed again");

		expect(reasons).toEqual(["peer closed"]);
	});

	test("closeAll drops every pipe", () => {
		const { native, closed } = fakeNative();
		const registry = new PipeRegistry(native);
		registry.install();

		registry.open({ name: "one", command: "node" });
		registry.open({ name: "two", command: "node" });
		registry.closeAll("workspace changed");

		expect(closed).toHaveLength(2);
	});
});

describe("PipeRegistry idle tracking", () => {
	test("names a quiet pipe and leaves one marked persistent alone", () => {
		const { native } = fakeNative();
		const registry = new PipeRegistry(native);
		registry.open({ name: "search", command: "node" });
		registry.open({ name: "kept", command: "node", persistent: true });

		// Nothing has been quiet long enough yet.
		expect(registry.idleNames({ timeoutMs: 1_000, now: Date.now() + 500 })).toEqual([]);
		expect(registry.idleNames({ timeoutMs: 1_000, now: Date.now() + 5_000 })).toEqual(["search"]);

		// A turn touching the runtime is what keeps a bridge across the gap between two messages.
		const touched = Date.now() + 6_000;
		registry.touchAll(touched);
		expect(registry.idleNames({ timeoutMs: 1_000, now: touched })).toEqual([]);
	});

	test("a pipe the app already closed is not offered for teardown twice", () => {
		const { native } = fakeNative();
		const registry = new PipeRegistry(native);
		registry.install();
		const pipe = registry.open({ name: "search", command: "node" });
		;(globalThis as unknown as { __clineMcpPipeClosed: (id: string, reason?: string) => void }).__clineMcpPipeClosed(
			pipe.id,
			"the server exited",
		);

		expect(registry.idleNames({ timeoutMs: 0, now: Date.now() + 10_000 })).toEqual([]);
	});
});
describe("writing before the server dials in", () => {
	const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
	const decode = (base64: string): string => new TextDecoder().decode(new Uint8Array(Buffer.from(base64, "base64")));

	test("bytes written before the peer arrives are queued, not fatal", async () => {
		// The launch is fire-and-forget: bash has to start, and in a distro `proot-distro login` plus an interpreter import come
		// after that. A stdio client writes `initialize` immediately, so the app refuses it ("nothing has connected … yet") —
		// and treating that refusal as fatal is what closed the pipe ~50 ms into every connect on device, after which the SDK
		// respawned for its framed-protocol retry and a second server dialled in. The queue is what a real spawn's kernel
		// buffer provides, so this is the difference between one working bridge and two failing ones.
		let accepted = false;
		const { native, written } = fakeNative({ writesAccepted: () => accepted });
		const registry = new PipeRegistry(native);
		const pipe = registry.open({ name: "ddgs", command: "ddgs", args: ["mcp"] });

		let closed = "";
		pipe.onClosed((reason) => {
			closed = reason;
		});

		const first = pipe.write(encode('{"method":"initialize"}\n'));
		const second = pipe.write(encode('{"method":"notifications/initialized"}\n'));

		// Long enough for several retries to have been refused already.
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(closed).toBe("");
		expect(written).toEqual([]);

		accepted = true;
		await Promise.all([first, second]);
		// Both land, in the order they were written — a reordered handshake is as broken as a missing one.
		expect(written.map(([, base64]) => decode(base64))).toEqual([
			'{"method":"initialize"}\n',
			'{"method":"notifications/initialized"}\n',
		]);

		pipe.close("done");
	});

	test("bytes queued while refused also go out when inbound traffic proves the peer", async () => {
		let accepted = false;
		const { native, written } = fakeNative({ writesAccepted: () => accepted });
		const registry = new PipeRegistry(native);
		registry.install();
		const pipe = registry.open({ name: "srv", command: "node" });
		const received: string[] = [];
		pipe.onData((bytes) => received.push(new TextDecoder().decode(bytes)));

		const pending = pipe.write(encode("ping\n"));
		// Inbound bytes are the same proof the write refusal is waiting for, so the queued request must not sit behind a retry
		// timer when it could go now.
		accepted = true;
		;(globalThis as unknown as { __clineMcpPipeData: (id: string, base64: string) => void }).__clineMcpPipeData(
			pipe.id,
			Buffer.from("pong\n").toString("base64"),
		);

		await pending;
		expect(received).toEqual(["pong\n"]);
		expect(written.map(([, base64]) => decode(base64))).toEqual(["ping\n"]);

		pipe.close("done");
	});

	test("once connected, a refused write is the socket dying: the pipe closes and the writer hears why", async () => {
		let accepted = true;
		const { native } = fakeNative({ writesAccepted: () => accepted });
		const registry = new PipeRegistry(native);
		const pipe = registry.open({ name: "srv", command: "node" });

		let closed = "";
		pipe.onClosed((reason) => {
			closed = reason;
		});
		await pipe.write(encode("hello\n"));
		expect(closed).toBe("");

		accepted = false;
		const failure = await pipe.write(encode("gone\n")).then(
			() => undefined,
			(error: unknown) => String(error),
		);
		expect(failure).toContain("nothing has connected");
		expect(closed).toContain("nothing has connected");
	});
});

