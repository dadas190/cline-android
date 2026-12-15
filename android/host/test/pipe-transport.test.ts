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
import {
	PipeRegistry,
	StdioCommandProbe,
	dialInRequest,
	dialInScript,
	interpretProbe,
	pipeLogPath,
	probeCommandScript,
	remoteStdioRequest,
	remoteStdioScript,
	type PipeNative,
} from "../src/exec/pipe";
import { shq } from "../src/exec/shell";
import { findShellGroupErrors } from "./support/shell-syntax";

interface FakeOptions {
	port?: number;
	token?: string;
	/** What `openMcpPipe` answers instead of a socket — the app refusing or failing to bind. */
	openError?: string;
	/**
	 * A raw answer for `openMcpPipe`, overriding the port/token shape. An SSH channel needs neither — there is nothing to
	 * dial into and nobody to authenticate to — so a test exercising that path answers `{}` the way `McpSshPipeServer` does.
	 */
	openAnswer?: string;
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
	/** Every `openMcpPipe` call as `[id, requestJson]` — on an SSH workspace the request *is* the command line. */
	const opened: [string, string][] = [];
	const native: PipeNative = {
		openMcpPipe: (id, json) => {
			opened.push([id, json]);
			return (
				options.openAnswer ??
				(options.openError
					? JSON.stringify({ error: options.openError })
					: JSON.stringify({ port: options.port ?? 41_234, token: options.token ?? "tok" }))
			);
		},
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
	return { native, launched, written, closed, opened };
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

describe("remoteStdioScript", () => {
	test("starts a server on a channel that is already its stdin and stdout", () => {
		const script = remoteStdioScript({ name: "echo", command: "node", args: ["/home/srv.js"] });

		// No socket, no token, no dial-in: there is nothing on this side to launch and nothing to prove to.
		expect(script).not.toContain("/dev/tcp");
		expect(script).not.toContain(">&3");
		expect(script).not.toContain("proot-distro");
		// `exec` in front of the runtime is still what makes EOF reach the server: a wrapper left in between would be the
		// thing handed SIGPIPE when the channel closes, and the server would keep running behind it.
		expect(script).toBe("exec 'node' '/home/srv.js'");
	});

	test("leaves stderr on the channel instead of pointing it at a file", () => {
		const script = remoteStdioScript({ name: "echo", command: "node", args: [], logPath: "/tmp/echo.log" });

		// The log file exists because bash needs somewhere to put stderr. A channel has a second stream, and
		// `McpSshPipeServer` keeps the tail of it to answer "why did this server die" — so a redirect here would trade a
		// stream for a file nobody has a shell on the far side to open.
		expect(script).not.toContain("2>");
		expect(script).not.toContain("/tmp/echo.log");
	});

	test("sets the environment only when there is something to set", () => {
		expect(remoteStdioScript({ name: "a", command: "npx", args: ["-y", "mcp"] })).not.toContain(" env ");
		expect(remoteStdioScript({ name: "a", command: "node", args: [], env: { LOG_LEVEL: "debug" } })).toBe(
			"exec env 'LOG_LEVEL=debug' 'node'",
		);
	});

	test("changes directory without refusing to start when it is missing", () => {
		const script = remoteStdioScript({ name: "a", command: "node", args: [], cwd: "/data/x y" });

		expect(script).toBe("cd '/data/x y' 2>/dev/null || true; exec 'node'");
	});

	test("parses as shell", () => {
		const script = remoteStdioScript({
			name: "a b",
			command: "node",
			args: ["one two", "it's"],
			cwd: "/tmp/a b",
			env: { K: "v" },
		});

		expect(findShellGroupErrors(script)).toEqual([]);
	});
});

describe("remoteStdioRequest", () => {
	test("travels as one quoted `sh -c` argument, the way every other remote script does", () => {
		const request = remoteStdioRequest({ name: "echo", command: "node", args: ["srv.js"] });

		expect(request.name).toBe("echo");
		// Wrapped the same way `nativeSshTransport` wraps everything else: a login shell that is not `sh` would choke on
		// the quoting, and the far side's PATH is what the server gets looked up in.
		expect(request.command).toBe(`sh -c ${shq("exec 'node' 'srv.js'")}`);
		expect(request.command).not.toContain("/dev/tcp");
	});

	test("parses as shell once the quote is put back", () => {
		const request = remoteStdioRequest({ name: "echo", command: "node", args: ["it's", "a b"] });

		expect(findShellGroupErrors(request.command)).toEqual([]);
	});
});

describe("a pipe on an SSH workspace", () => {
	test("opens a channel and launches nothing — there is no dial-in to fire", () => {
		const { native, launched, opened } = fakeNative({ openAnswer: JSON.stringify({ channel: true }) });
		const registry = new PipeRegistry(native);
		registry.install();

		const pipe = registry.open({ name: "echo", command: "node", args: ["srv.js"], remote: true });

		expect(pipe.id).toContain("mcp-echo");
		expect(launched).toEqual([]);
		// The command line is what the app needs — it opens the channel with it — so it rides in the open request rather
		// than in a launch script fired afterwards.
		const [id, json] = opened[0] ?? ["", "{}"];
		expect(id).toBe(pipe.id);
		const request = JSON.parse(json) as { name: string; command: string };
		expect(request.name).toBe("echo");
		// The request is the script wrapped as one `sh -c` argument, exactly the way `nativeSshTransport` wraps every other
		// command — so the far side runs `sh` explicitly rather than whatever its login shell happens to be.
		const spec = { name: "echo", command: "node", args: ["srv.js"] };
		expect(remoteStdioScript(spec)).toBe("exec 'node' 'srv.js'");
		expect(request.command).toBe(`sh -c ${shq(remoteStdioScript(spec))}`);
	});

	test("needs no port and no token in the answer", () => {
		// `McpSshPipeServer` answers `{channel:true}`, but anything without an `error` is an answer: there is nothing here
		// that could be dialled into or authenticated to, so there is nothing to demand back.
		const { native, launched } = fakeNative({ openAnswer: "{}" });
		const registry = new PipeRegistry(native);
		registry.install();

		expect(() => registry.open({ name: "echo", command: "node", remote: true })).not.toThrow();
		expect(launched).toEqual([]);
	});

	test("still refuses when the app could not open a channel", () => {
		const { native, launched } = fakeNative({ openError: "could not reach user@host:22" });
		const registry = new PipeRegistry(native);

		expect(() => registry.open({ name: "echo", command: "node", remote: true })).toThrow("could not reach user@host:22");
		expect(launched).toEqual([]);
	});

	test("names the channel, not the socket, when the app does not answer", () => {
		const { native } = fakeNative({ openAnswer: "" });
		const registry = new PipeRegistry(native);

		expect(() => registry.open({ name: "echo", command: "node", remote: true })).toThrow(
			"did not answer when asked for a channel",
		);
	});

	test("carries bytes and the far side's own words about why it died", () => {
		const { native } = fakeNative({ openAnswer: JSON.stringify({ channel: true }) });
		const registry = new PipeRegistry(native);
		registry.install();

		const pipe = registry.open({ name: "echo", command: "node", remote: true });
		const globals = globalThis as unknown as {
			__clineMcpPipeData: (id: string, base64: string) => void;
			__clineMcpPipeClosed: (id: string, reason?: string) => void;
		};
		const seen: string[] = [];
		pipe.onData((bytes) => seen.push(Buffer.from(bytes).toString("utf8")));
		globals.__clineMcpPipeData(pipe.id, Buffer.from("hello\n").toString("base64"));

		const reasons: string[] = [];
		pipe.onClosed((reason) => reasons.push(reason));
		globals.__clineMcpPipeClosed(pipe.id, "the server exited with code 1: command not found");

		expect(seen).toEqual(["hello\n"]);
		expect(reasons).toEqual(["the server exited with code 1: command not found"]);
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

/**
 * The pre-flight check for a stdio server's executable.
 *
 * A marketplace row whose command is `npx` used to fail with core's `MCP process exited for "x" (code=null, signal=null)`, which
 * never says the thing that is true: Termux has no Node. These tests hold the two halves of the fix — the script that asks (it
 * must ask **inside the guest** when the server would run there, or it answers about the wrong filesystem) and the rule that an
 * inconclusive answer must never cost a user a working server.
 */
describe("checking for a server's command before launching it", () => {
	/** A target whose replies are scripted; `calls` is what the probe actually ran. */
	function fakeTarget(reply: (script: string) => { stdout?: string; exitCode?: number | null } | Error) {
		const calls: string[] = [];
		return {
			calls,
			runner: async (script: string) => {
				calls.push(script);
				const result = reply(script);
				if (result instanceof Error) {
					throw result;
				}
				return result;
			},
		};
	}

	test("asks the target with `command -v`, and prints a sentinel rather than relying on the exit code", () => {
		const script = probeCommandScript("ddgs");

		expect(script).toContain("command -v 'ddgs'");
		expect(script).toContain("cline-present");
		expect(script).toContain("cline-missing");
	});

	test("asks inside the guest when the server would run there", () => {
		const script = probeCommandScript("npx", "alpine");

		expect(script).toContain("proot-distro login 'alpine'");
		// One quoted `sh -c` argument: three loose words after `login --` would be the guest's argv, not a shell command.
		expect(script).toMatch(/sh -c 'command -v/);
	});

	test("quotes a command that could otherwise run something here", () => {
		const script = probeCommandScript("x; rm -rf /");

		// The whole thing is one argument to `command -v`, so the semicolon is data.
		expect(script).toContain("'x; rm -rf /'");
		expect(findShellGroupErrors(script)).toEqual([]);
	});

	test("reads both sentinels, and calls anything else unknown", () => {
		expect(interpretProbe({ stdout: "cline-present\n" }).state).toBe("present");
		expect(interpretProbe({ stdout: "cline-missing\n" }).state).toBe("missing");
		expect(interpretProbe({ stdout: "" , exitCode: 127 }).state).toBe("unknown");
		expect(interpretProbe({ stdout: "proot info: nothing mounted" }).state).toBe("unknown");
	});

	test("a missing `npx` names Node.js, because that is what Termux is missing", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		const probe = new StdioCommandProbe(target.runner);

		expect(await probe.check("npx")).toMatch(/"npx" is not installed.*Node\.js/);
	});

	test("a missing `uvx` says uv, not Node", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		const probe = new StdioCommandProbe(target.runner);

		expect(await probe.check("uvx")).toMatch(/uv — `uvx` ships with it/);
	});

	test("on a remote host, says where and stops rather than naming a package manager", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		const probe = new StdioCommandProbe(target.runner);

		const blocker = await probe.check("npx", undefined, true);

		// We have a shell on that host and nothing else, so `pkg install nodejs` would be a guess — and a wrong
		// instruction is worse than none, which is the whole reason this message exists.
		expect(blocker).toMatch(/"npx" is not installed on the remote host this workspace runs on/);
		expect(blocker).not.toMatch(/Termux|pkg install/);
		// The question itself is unchanged: `command -v` travels the same command channel, so the answer is just as good.
		expect(target.calls).toEqual([probeCommandScript("npx")]);
	});

	test("does not let a remote verdict answer for Termux", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		const probe = new StdioCommandProbe(target.runner);

		expect(await probe.check("npx", undefined, true)).toMatch(/remote host/);
		// Same command, different wall: the two hosts have different PATHs, so a cached answer must not cross over.
		expect(await probe.check("npx")).toMatch(/Node\.js/);
		expect(target.calls).toHaveLength(2);
	});

	test("names the distro when that is where the command would have run, with a command that works inside it", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		const probe = new StdioCommandProbe(target.runner);

		const message = await probe.check("npx", "debian");
		expect(message).toContain('the "debian" distro');
		expect(message).toContain("proot-distro login debian");
		expect(message).toContain("apk add nodejs npm");
		expect(message).toContain("apt install nodejs npm");
		// Termux's `pkg` does not exist inside a guest; this was the advice, and it sent people to a command that wasn't there.
		expect(message).not.toContain("pkg install");
	});

	test("on native Termux the advice is Termux's own", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		const probe = new StdioCommandProbe(target.runner);

		expect(await probe.check("npx")).toContain("pkg install nodejs-lts");
	});

	test("an inconclusive answer launches anyway — this may only sharpen a message", async () => {
		const target = fakeTarget(() => ({ stdout: "proot-distro: command not found", exitCode: 127 }));
		const logs: string[] = [];
		const probe = new StdioCommandProbe(target.runner, (message) => logs.push(message));

		expect(await probe.check("npx")).toBeNull();
		expect(logs.join("\n")).toContain("inconclusive");
	});

	test("a channel that fails does not block a server that might work", async () => {
		const target = fakeTarget(() => new Error("Termux requires allow-external-apps"));
		const probe = new StdioCommandProbe(target.runner);

		expect(await probe.check("npx")).toBeNull();
	});

	test("answers are cached, so a turn verifying five servers does not run five checks for one command", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-present\n", exitCode: 0 }));
		let clock = 1_000;
		const probe = new StdioCommandProbe(target.runner, () => {}, () => clock);

		await probe.check("npx");
		await probe.check("npx");
		expect(target.calls).toHaveLength(1);

		// The same command in another guest is a different question.
		await probe.check("npx", "alpine");
		expect(target.calls).toHaveLength(2);

		clock += 6 * 60_000;
		await probe.check("npx");
		expect(target.calls).toHaveLength(3);
	});

	test("a missing answer goes stale fast, because installing the package is the point of the message", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		let clock = 0;
		const probe = new StdioCommandProbe(target.runner, () => {}, () => clock);

		expect(await probe.check("npx")).not.toBeNull();
		clock += 90_000;
		target.calls.length = 0;
		// Still reported missing (the target said so again), but only because it was asked again.
		expect(await probe.check("npx")).not.toBeNull();
		expect(target.calls).toHaveLength(1);
	});

	test("invalidate makes the next check re-ask, which is what Retry is for", async () => {
		const target = fakeTarget(() => ({ stdout: "cline-missing\n", exitCode: 0 }));
		const probe = new StdioCommandProbe(target.runner);

		await probe.check("npx");
		expect(await probe.check("npx")).not.toBeNull();
		expect(target.calls).toHaveLength(1);

		probe.invalidate();
		expect(await probe.check("npx")).not.toBeNull();
		expect(target.calls).toHaveLength(2);
	});
});

