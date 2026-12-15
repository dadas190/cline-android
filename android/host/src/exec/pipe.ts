/**
 * A byte pipe to a process the app started on the execution target — the transport a stdio MCP server needs.
 *
 * **Why a socket instead of the command channel.** `com.termux.RUN_COMMAND` is one-way and one-shot: a script goes in an
 * argv string, and stdout/stderr arrive buffered, once, when the process exits (see `android/docs/background-execution.md`).
 * MCP needs the opposite — a request, then its response, forever, with neither side allowed to close. So the bytes go the
 * other way round: this app binds a loopback socket, and the target *dials in* to it. That direction works from stock
 * Termux because bash there has `/dev/tcp` built in, and it works from a proot guest by dialing from native bash and
 * handing the connected socket to the guest runtime as stdin/stdout — a guest needs no `/dev/tcp` of its own.
 *
 * ```text
 * app    : ServerSocket(0) on 127.0.0.1  <-- one accepted connection per server
 *            token line first, then JSON-RPC both ways
 * Termux : bash -lc 'exec 3<>/dev/tcp/127.0.0.1/<port>; printf TOKEN >&3; exec proot-distro login <d> -- node x.js <&3 >&3'
 * ```
 *
 * **On an SSH workspace the direction reverses**, because nothing on another machine can dial a loopback port on this
 * phone. The app already holds an SSH session for that workspace, so it opens an exec channel on it and the channel *is*
 * the server's stdin and stdout — no port, no token, no dial-in (see {@link PipeProcessSpec.remote} and
 * `McpSshPipeServer.kt`). Everything below describes the loopback case, which is still the default.
 *
 * Three things follow from that shape and are load-bearing:
 *
 * - **The port is the kernel's.** `ServerSocket(0)` plus `localPort`: Android's ephemeral range is already 32768-60999, so
 *   probing a number inside it races every other socket on the device, and a fixed number can be squatted by any app.
 * - **The token is the only thing between a loopback listener and this server's traffic.** Any app on the phone can dial
 *   another app's loopback port, so nothing is honored until the expected first line arrives, and the socket closes if it
 *   does not. The token rides in the command line, which Termux can see — the same trust boundary a desktop stdio server
 *   lives inside: whatever can run your commands can already read what they pipe.
 * - **Closing the socket is the kill.** EOF is how a well-behaved server exits; `SIGKILL` after that is the app's job, and
 *   only of the pid it launched.
 */

import { shq } from "./shell";

/** The native half of a pipe, as `ClineNativeBridge` exposes it. */
export interface PipeNative {
	/** Bind a loopback listener for `id`. Returns `{port,token}` or `{error}` — synchronously, because binding is. */
	openMcpPipe?(id: string, json: string): string;
	/** Queue bytes for the connected peer. Returns "" on success, or why it failed. */
	writeMcpPipe?(id: string, base64: string): string;
	/** Close the connection and the listener, and kill what was launched for it. */
	closeMcpPipe?(id: string): void;
	/** Fire a background command — the one that dials in. It never settles; the pipe is the channel from then on. */
	runCommand(json: string): void;
}

/** What the caller wants running on the target. */
export interface PipeProcessSpec {
	/** The server's configured name; used for the log path and log lines. */
	name: string;
	command: string;
	args?: readonly string[];
	env?: Record<string, string>;
	cwd?: string;
	/** When set, the process runs inside this proot-distro guest rather than in native Termux. */
	distroAlias?: string;
	/**
	 * The server runs on another machine, reached over SSH, rather than on this phone.
	 *
	 * Nothing out there can dial a loopback socket on the device, so the arrangement is reversed: the app opens an exec
	 * channel on the session it already holds and the channel *is* the server's stdin and stdout (see `McpSshPipeServer.kt`).
	 * Three consequences for this spec:
	 *
	 * - **No dial-in.** {@link PipeRegistry.open} skips the launch script, because there is nothing on this side to launch
	 *   and nothing to prove — the session is already authenticated with a key in the app's private storage.
	 * - **No {@link logPath}.** The loopback path has to point stderr at a file because bash needs somewhere to put it and
	 *   stdout belongs to the protocol. A channel has a second stream, so stderr arrives on it and is quoted in the close
	 *   reason instead; `logStdioOutput` therefore does not apply here.
	 * - **No {@link distroAlias}.** A proot guest lives on the phone, and an SSH workspace is by definition not the phone.
	 */
	remote?: boolean;
	/**
	 * Keep the bridge open however long the server has been quiet. Off by default: a live server is a process holding memory
	 * and (with `proot-distro`) a mount, which costs battery for as long as the app runs, and the next turn pays only a fresh
	 * launch to get it back. Set when a server is expensive to start or keeps state in memory.
	 */
	persistent?: boolean;
	/**
	 * Where this server's stderr goes: a path to append to, or `null` to discard it. Omitting it uses {@link pipeLogPath}.
	 *
	 * Part of the spec rather than a dial-in-script detail because the caller decides it per server from the settings file
	 * (`logStdioOutput`) — and the launch's log location is what a "why did this server die" question gets answered from.
	 */
	logPath?: string | null;
}

/** A live pipe. Bytes go out with {@link write}; incoming bytes and the close arrive on the callbacks. */
export interface TargetPipe {
	readonly id: string;
	/** Send raw bytes to the server. Rejects once the pipe is closed. */
	write(bytes: Uint8Array): Promise<void>;
	/** Deliver every chunk received after this is set, plus anything that arrived before it. */
	onData(listener: (bytes: Uint8Array) => void): void;
	/** One-shot: the peer hung up, the launch failed, or {@link close} ran. `reason` is for a human. */
	onClosed(listener: (reason: string) => void): void;
	close(reason?: string): void;
}

/** Where a server's stderr goes when logging is on. Stdout is the protocol channel, so stderr has nowhere else to go. */
export function pipeLogPath(name: string, home = "/data/data/com.termux/files/home"): string {
	// Slashes are already gone, but a name of ".." would otherwise produce "...log" — a hidden file that no one would ever
	// open looking for a server's stderr. Leading dots become a dash so every log is visible with its server's name.
	const safe = name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "-");
	return `${home}/.cline/mcp/${safe}.log`;
}

/**
 * How a server's stderr is handled when nothing was decided for it: **discarded**.
 *
 * Nothing reads these files — not the panel, not the runtime, not a turn. They exist because bash needs somewhere to point
 * stderr, and they are the only evidence of a server that dies before it dials in. That made them worth writing while the
 * bridge was being built; left on forever they are an unbounded, uncapped append per server lifetime on a phone's storage,
 * for bytes nobody looks at. So the default is off and `logStdioOutput: true` in the MCP settings file turns it back on —
 * from a laptop too, since that file syncs, which is what makes "reproduce it with logging on" a sentence you can act on
 * remotely.
 */
export const STDIO_LOGGING_SETTING = "logStdioOutput";

/**
 * The script that starts a server and hands it this app's socket as its stdin/stdout.
 *
 * Written for `bash -lc` (Termux's shell), not `sh`, because `/dev/tcp` is a bash feature. Order matters: dial, prove the
 * token, then `exec` the runtime with `<&3 >&3` so it *becomes* the process on that socket — a wrapper left in between
 * would be the thing handed SIGPIPE when we close, and the server would keep running behind it.
 *
 * `logPath: null` sends stderr to `/dev/null`; a string writes there; omitting it uses {@link pipeLogPath}. The three cases
 * are separate on purpose: "discard" is a decision, while an omitted path is just the default location.
 */
export function dialInScript(spec: PipeProcessSpec & { port: number; token: string; logPath?: string | null }): string {
	const log = spec.logPath === null ? null : (spec.logPath ?? pipeLogPath(spec.name));
	const runtime = [spec.command, ...(spec.args ?? [])].map((part) => shq(part)).join(" ");
	// `env` only when there is something to set, so a server with no variables resolves its command the plain way.
	const envPrefix =
		spec.env && Object.keys(spec.env).length > 0
			? `env ${Object.entries(spec.env)
					.map(([key, value]) => shq(`${key}=${value ?? ""}`))
					.join(" ")} `
			: "";
	const launched = `${envPrefix}${runtime}`;
	const inGuest = spec.distroAlias ? `proot-distro login ${shq(spec.distroAlias)} -- ${launched}` : launched;
	return [
		`exec 3<>/dev/tcp/127.0.0.1/${spec.port} || { echo cline:\\ cannot\\ reach\\ the\\ app\\ on\\ loopback >&2; exit 1; }`,
		`printf %s ${shq(`${spec.token}\n`)} >&3`,
		// A missing cwd is the server's problem to report, not a reason to refuse to start it.
		spec.cwd ? `cd ${shq(spec.cwd)} 2>/dev/null || true` : "",
		// Bash opens `2>><log>` before exec'ing anything, so a directory that does not exist kills the launch with nothing
		// written anywhere to explain it — which is how a server that was failing at startup looked like a dead socket.
		log ? `mkdir -p ${shq(log.slice(0, Math.max(log.lastIndexOf("/"), 1)))} 2>/dev/null || true` : "",
		`exec ${inGuest} <&3 >&3 2>>${log ? shq(log) : "/dev/null"}`,
	]
		.filter((line) => line.length > 0)
		.join("; ");
}

/** The JSON handed to {@link PipeNative.runCommand} to launch a dial-in. Background: it must never be waited on. */
export function dialInRequest(script: string, timeoutMs = 30_000): string {
	return JSON.stringify({ command: script, timeoutMs, background: true });
}

/**
 * The command that starts a server on another machine, on a channel that is already its stdin and stdout.
 *
 * Written for `sh -c` rather than {@link dialInScript}'s `bash -lc` because there is nothing bash-shaped about it: no
 * `/dev/tcp`, no token to write. It still travels as one quoted `sh -c` argument (see `exec/target-transport.ts`) — a
 * login shell that is not `sh` would choke on the quoting, and the far side's `PATH` is what the server is looked up in.
 *
 * **No `2>` redirect.** The loopback script has to send stderr somewhere because bash needs it and stdout belongs to the
 * protocol. Here stderr is the channel's own second stream, and `McpSshPipeServer.kt` keeps the tail of it to answer
 * "why did this server die" — the question the log file exists for on Termux. Redirecting it into a file on the far side
 * would trade a stream for a file nobody has a shell to open.
 */
export function remoteStdioScript(spec: PipeProcessSpec): string {
	const runtime = [spec.command, ...(spec.args ?? [])].map((part) => shq(part)).join(" ");
	// `env` only when there is something to set, so a server with no variables resolves its command the plain way.
	const envPrefix =
		spec.env && Object.keys(spec.env).length > 0
			? `env ${Object.entries(spec.env)
					.map(([key, value]) => shq(`${key}=${value ?? ""}`))
					.join(" ")} `
			: "";
	return [
		// A missing cwd is the server's problem to report, not a reason to refuse to start it.
		spec.cwd ? `cd ${shq(spec.cwd)} 2>/dev/null || true` : "",
		`exec ${envPrefix}${runtime}`,
	]
		.filter((line) => line.length > 0)
		.join("; ");
}

/**
 * The JSON handed to `openMcpPipe` for a server that runs on an SSH workspace: the command line, wrapped exactly the way
 * `nativeSshTransport` wraps every other script, so the far side runs `sh` explicitly rather than whatever its login
 * shell happens to be.
 *
 * No port and no token ride along — see {@link PipeProcessSpec.remote} for why there is nothing to prove.
 */
export function remoteStdioRequest(spec: PipeProcessSpec): { name: string; command: string } {
	return { name: spec.name, command: `sh -c ${shq(remoteStdioScript(spec))}` };
}

/**
 * How long outbound bytes may sit queued before the pipe is declared dead, and how often it tries.
 *
 * The wait has to outlast a real cold start — bash, `proot-distro login`, then an interpreter import, which took 1-2 s in
 * Alpine on device and can take longer on a loaded phone — while staying under the launch's own 30 s budget, so that the last
 * word about a server that never dials in comes from here (with its log path) rather than from a socket nobody is holding.
 */
const WRITE_WAIT_MS = 25_000;
const WRITE_RETRY_MS = 150;

function toBase64(bytes: Uint8Array): string {
	const bufferCtor = (globalThis as { Buffer?: typeof Buffer }).Buffer;
	if (bufferCtor) {
		return bufferCtor.from(bytes).toString("base64");
	}
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	const encode = (globalThis as { btoa?: (data: string) => string }).btoa;
	return encode ? encode(binary) : "";
}

function fromBase64(text: string): Uint8Array {
	const bufferCtor = (globalThis as { Buffer?: typeof Buffer }).Buffer;
	if (bufferCtor) {
		return new Uint8Array(bufferCtor.from(text, "base64"));
	}
	const decode = (globalThis as { atob?: (data: string) => string }).atob;
	const binary = decode ? decode(text) : "";
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

/**
 * Pipes in flight, fed by `globalThis.__clineMcpPipeData` / `__clineMcpPipeClosed` — the app calling in on the host thread,
 * which is the same settling seam `__clineSettleCommand` uses because a Javet bridge marshals primitives and nothing else.
 */
export class PipeRegistry {
	private readonly pending = new Map<string, PipeRecord>();
	/**
	 * Per pipe: whose it is, whether the idle sweep may close it, and when bytes last moved.
	 *
	 * Traffic rather than a turn counter is the clock here, because it is what actually proves the server is being used — a
	 * bridge that has carried nothing for five minutes costs memory and battery for a tool call no one has made yet.
	 */
	private readonly lifetime = new Map<string, { name: string; persistent: boolean; lastActivity: number }>();

	constructor(
		private readonly native: PipeNative,
		private readonly log: (message: string) => void = () => {},
	) {}

	/** Install the global settle hooks. Idempotent; call once at startup. */
	install(): void {
		const globals = globalThis as Record<string, unknown>;
		globals.__clineMcpPipeData = (id: string, base64: string): void => {
			const entry = this.lifetime.get(id);
			if (entry) {
				entry.lastActivity = Date.now();
			}
			this.pending.get(id)?.deliver(base64);
		};
		globals.__clineMcpPipeClosed = (id: string, reason?: string): void => {
			const record = this.pending.get(id);
			if (!record) {
				return;
			}
			this.pending.delete(id);
			this.lifetime.delete(id);
			record.finish(reason ?? "the connection closed");
		};
	}

	/** Mark every pipe as used just now, so a sweep cannot fire while the app is doing something with them. */
	touchAll(now = Date.now()): void {
		for (const entry of this.lifetime.values()) {
			entry.lastActivity = now;
		}
	}

	/**
	 * Names of the live pipes that have carried nothing for `timeoutMs` and did not ask to stay up.
	 *
	 * The caller closes them through the MCP manager rather than here: a pipe can belong to a client that is mid-request, and
	 * only the manager can end that conversation cleanly (which then kills the process by EOF).
	 */
	idleNames(options: { timeoutMs: number; now?: number }): string[] {
		const at = options.now ?? Date.now();
		const idle: string[] = [];
		for (const [id, entry] of this.lifetime) {
			if (!this.pending.has(id) || entry.persistent) {
				continue;
			}
			if (at - entry.lastActivity >= options.timeoutMs) {
				idle.push(entry.name);
			}
		}
		return idle;
	}

	/**
	 * Bind a socket, launch the server against it, and hand back the pipe — synchronously, because both native calls are:
	 * binding is instant and the launch is fire-and-forget (a background command never settles). The launcher that needs a
	 * handle before anything has connected depends on this.
	 *
	 * A server that fails to start surfaces as {@link TargetPipe.onClosed} naming its stderr log, the same shape as desktop
	 * when the binary is missing.
	 *
	 * **On an SSH workspace there is nothing to bind and nothing to launch.** The app opens an exec channel instead, and the
	 * channel is the server's stdin and stdout, so this hands back the pipe at once and the bytes arrive whenever the channel
	 * is. A channel that never comes up surfaces through the same {@link TargetPipe.onClosed}, with the far side's own stderr
	 * quoted in it.
	 */
	open(spec: PipeProcessSpec): TargetPipe {
		const id = `mcp-${spec.name}-${Date.now().toString(36)}`;
		// The request carries the command line for a remote pipe and a name for a local one: the loopback side generates its
		// own port and token, which is the only thing it needs to answer with.
		const remote = spec.remote === true;
		const answer =
			this.native.openMcpPipe?.(id, JSON.stringify(remote ? remoteStdioRequest(spec) : { name: spec.name })) ?? "";
		const opened = parseOpen(id, answer, remote);
		if ("error" in opened) {
			throw new Error(opened.error);
		}
		const record = new PipeRecord(id, this.native, this.log, () => {
			const entry = this.lifetime.get(id);
			if (entry) {
				entry.lastActivity = Date.now();
			}
		});
		this.pending.set(id, record);
		this.lifetime.set(id, { name: spec.name, persistent: spec.persistent === true, lastActivity: Date.now() });

		if ("channel" in opened) {
			// Nothing to launch: the app is already opening the channel, and a server that never arrives comes back through
			// `onClosed` with the far side's own words — the same shape as a dial-in that fails.
			return record;
		}
		try {
			this.native.runCommand(dialInRequest(dialInScript({ ...spec, port: opened.port, token: opened.token })));
		} catch (error) {
			this.pending.delete(id);
			this.lifetime.delete(id);
			this.native.closeMcpPipe?.(id);
			throw new Error(`Could not start ${spec.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
		return record;
	}

	/** Drop every pipe — app shutdown, or a workspace change that invalidates them all. */
	closeAll(reason: string): void {
		for (const record of [...this.pending.values()]) {
			record.close(reason);
		}
		this.pending.clear();
		this.lifetime.clear();
	}
}

/**
 * Read `openMcpPipe`'s answer.
 *
 * A loopback answer must carry the port and token, because the launch command is built from them and a pipe with no port is
 * a pipe nothing can reach. An SSH answer carries neither — there is nothing to dial into and nobody to authenticate to — so
 * only a refusal is interesting.
 */
function parseOpen(
	id: string,
	json: string,
	remote: boolean,
): { port: number; token: string } | { channel: true } | { error: string } {
	const what = remote ? "channel" : "loopback socket";
	if (!json) {
		return { error: `${id}: the app did not answer when asked for a ${what}.` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return { error: `${id}: the ${what} answer was not JSON.` };
	}
	const record = (parsed ?? {}) as { port?: unknown; token?: unknown; error?: unknown };
	if (typeof record.error === "string" && record.error) {
		return { error: record.error };
	}
	if (remote) {
		return { channel: true };
	}
	if (typeof record.port !== "number" || typeof record.token !== "string" || !record.token) {
		return { error: `${id}: the loopback socket answer carried no port or token.` };
	}
	return { port: record.port, token: record.token };
}

/** One connected (or connecting) server. Buffering until a reader attaches is the whole point of this class. */
class PipeRecord implements TargetPipe {
	private dataListener?: (bytes: Uint8Array) => void;
	private closeListener?: (reason: string) => void;
	/** Bytes that arrived before the reader subscribed — an `initialize` reply can beat us there. */
	private buffered: Uint8Array[] = [];
	/**
	 * Bytes waiting to go out, in order, each with the promise its caller got back.
	 *
	 * **Why this exists.** The launch is asynchronous: `open()` binds the socket and fires the command, and the server dials in
	 * some time later (bash, then a distro login, then a Python import — 150 ms to 2 s on device). A stdio client writes
	 * `initialize` the instant it has a handle, so that first write lands while nothing is connected yet, and the app answers
	 * "nothing has connected to <id> yet". Treating that as fatal killed every stdio server on device ~50 ms after it started:
	 * the client saw stdin die and retried with the framed protocol, spawning a **second** server. A real `spawn()` buffers
	 * stdin in the kernel, so this queue is what makes the pipe behave like the handle the SDK believes it holds.
	 */
	private outbox: Array<{ bytes: Uint8Array; resolve: () => void; reject: (error: Error) => void }> = [];
	/** Set by the first write that lands; from then on a failed write is a dead socket, not a server that has not arrived. */
	private connected = false;
	private flushing = false;
	private retryTimer?: ReturnType<typeof setTimeout>;
	private readonly openedAt = Date.now();
	private closed = false;
	private closeReason = "";

	constructor(
		readonly id: string,
		private readonly native: PipeNative,
		private readonly log: (message: string) => void,
		/** Called with every outbound write so the registry's idle clock sees this pipe as used. */
		private readonly onActivity: () => void = () => {},
	) {}

	write(bytes: Uint8Array): Promise<void> {
		if (this.closed) {
			return Promise.reject(new Error(`${this.id}: ${this.closeReason}`));
		}
		this.onActivity();
		return new Promise<void>((resolve, reject) => {
			this.outbox.push({ bytes, resolve, reject });
			this.flush();
		});
	}

	onData(listener: (bytes: Uint8Array) => void): void {
		this.dataListener = listener;
		const queued = this.buffered;
		this.buffered = [];
		for (const bytes of queued) {
			listener(bytes);
		}
	}

	onClosed(listener: (reason: string) => void): void {
		this.closeListener = listener;
		if (this.closed) {
			listener(this.closeReason);
		}
	}

	close(reason = "Cline closed the connection"): void {
		try {
			this.native.closeMcpPipe?.(this.id);
		} catch (error) {
			this.log(`${this.id}: closing the socket raised ${error instanceof Error ? error.message : String(error)}`);
		}
		this.finish(reason);
	}

	deliver(base64: string): void {
		if (this.closed || !base64) {
			return;
		}
		const bytes = fromBase64(base64);
		if (bytes.byteLength === 0) {
			return;
		}
		// Bytes arriving prove the peer is there, so anything queued can go now — before this reply is handled, so the exchange
		// stays in the order the server sees it.
		this.flush();
		if (!this.dataListener) {
			this.buffered.push(bytes);
			return;
		}
		this.dataListener(bytes);
	}

	finish(reason: string): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.closeReason = reason;
		if (this.retryTimer !== undefined) {
			clearTimeout(this.retryTimer);
			this.retryTimer = undefined;
		}
		const waiting = this.outbox;
		this.outbox = [];
		for (const write of waiting) {
			write.reject(new Error(`${this.id}: ${reason}`));
		}
		const listener = this.closeListener;
		this.closeListener = undefined;
		listener?.(reason);
	}

	/**
	 * Push the queue out, stopping at the first byte that cannot go.
	 *
	 * Before the peer arrives a refusal is expected and only means "try again shortly"; once a write has landed, a refusal means
	 * the socket is gone — the same event a dying child's stdin error is on a desktop, so the pipe closes and whoever is waiting
	 * hears why rather than timing out in silence.
	 */
	private flush(): void {
		if (this.closed || this.flushing || this.outbox.length === 0) {
			return;
		}
		this.flushing = true;
		try {
			while (this.outbox.length > 0 && !this.closed) {
				const head = this.outbox[0];
				if (!head) {
					break;
				}
				const encoded = toBase64(head.bytes);
				if (!encoded && head.bytes.byteLength > 0) {
					this.failAll(`${this.id}: no base64 encoder is available in this runtime`);
					return;
				}
				const failure = this.native.writeMcpPipe?.(this.id, encoded);
				if (failure) {
					if (this.connected) {
						this.failAll(`${this.id}: ${failure}`);
						this.finish(failure);
						return;
					}
					this.scheduleFlush();
					return;
				}
				this.connected = true;
				this.outbox.shift();
				head.resolve();
			}
		} finally {
			this.flushing = false;
		}
	}

	/** Retry a queued write shortly, until the launch has had every chance it was given. */
	private scheduleFlush(): void {
		if (this.retryTimer !== undefined || this.closed) {
			return;
		}
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			if (this.closed) {
				return;
			}
			if (Date.now() - this.openedAt >= WRITE_WAIT_MS) {
				const why = `the server never connected back to Cline within ${Math.round(WRITE_WAIT_MS / 1000)}s`;
				this.failAll(`${this.id}: ${why}`);
				this.finish(why);
				return;
			}
			this.flush();
		}, WRITE_RETRY_MS);
		(this.retryTimer as unknown as { unref?: () => void }).unref?.();
	}

	/** Reject everything still queued. The caller that found the failure closes the pipe itself. */
	private failAll(message: string): void {
		const waiting = this.outbox;
		this.outbox = [];
		for (const write of waiting) {
			write.reject(new Error(message));
		}
	}
}

/**
 * Does a stdio server's executable exist where it would run?
 *
 * **Why this is worth a round trip.** A marketplace row whose command is `npx` or `uvx` starts and dies in the same instant on
 * stock Termux, which ships no Node, and what reaches the row is core's `MCP process exited for "x" (code=null, signal=null)`.
 * That sentence is true and useless: it never says *command not found*, because the launcher's stderr goes to a log file nobody
 * opens, and the process that would have printed it was never created. Asking `command -v` first turns that into the thing the
 * user can actually do.
 *
 * **An inconclusive answer never blocks a launch.** The probe runs through the same Termux channel as everything else, so it can
 * fail for reasons that say nothing about the command: permission revoked, `allow-external-apps` off, the watchdog firing, a
 * distro that is not mounted. Only an explicit "missing" counts as missing; anything unexpected means "unknown" and the server
 * is launched anyway, so this can only ever improve a message, never break a working server.
 */

/** Runs one shell script on the workspace target and reports what came back. Supplied by boot.js. */
export type StdioProbeRunner = (script: string) => Promise<{ stdout?: string; exitCode?: number | null }>;

/** What a probe decided, and how it knows. */
export interface StdioProbeVerdict {
	state: "present" | "missing" | "unknown";
	/** The raw answer, kept for the log line when the verdict is `unknown`. */
	detail?: string;
}

/** A "present" answer is trusted this long; a "missing" one only this long, so installing Node takes effect without a restart. */
const PRESENT_TTL_MS = 5 * 60_000;
const MISSING_TTL_MS = 60_000;

/** How long the target may take to answer `command -v`. Generous for a cold `proot-distro login`, which alone can take seconds. */
export const STDIO_PROBE_TIMEOUT_MS = 12_000;

/**
 * The script that answers the question, on the same side of the wall the server would run behind.
 *
 * For a distro this is its own `proot-distro login`, exactly as {@link dialInScript} does: the check only means something inside
 * the guest whose `PATH` the server will get, and boot.js runs it on the raw command channel so nothing wraps it twice.
 */
export function probeCommandScript(command: string, distroAlias?: string): string {
	const check = `command -v ${shq(command)} >/dev/null 2>&1 && echo cline-present || echo cline-missing`;
	if (!distroAlias) {
		return check;
	}
	// The guest's shell is whatever `login` hands over, so the check travels as one quoted `sh -c` argument, not as three.
	return `proot-distro login ${shq(distroAlias)} -- sh -c ${shq(check)}`;
}

/** Read a probe's answer. Only the two sentinels count; everything else is `unknown`. */
export function interpretProbe(answer: { stdout?: string; exitCode?: number | null }): StdioProbeVerdict {
	const stdout = typeof answer?.stdout === "string" ? answer.stdout : "";
	if (stdout.includes("cline-present")) {
		return { state: "present" };
	}
	if (stdout.includes("cline-missing")) {
		return { state: "missing" };
	}
	return { state: "unknown", detail: stdout.trim() || `exit ${answer?.exitCode ?? "null"}` };
}

/**
 * What to install, by the name the row asked for, on **native Termux**.
 *
 * These are Termux package names on purpose: that is where a stdio server runs when the workspace is Termux itself. A proot
 * guest has its own package manager and its own names, so {@link GUEST_PACKAGES} covers that case — telling someone inside an
 * Alpine guest to run `pkg install nodejs-lts` sends them to a command that does not exist there.
 */
const RUNTIME_HINTS: Record<string, string> = {
	node: "Install Node.js (open Termux and run `pkg install nodejs`).",
	npm: "Install Node.js with npm (open Termux and run `pkg install nodejs-lts`).",
	npx: "Install Node.js — `npx` ships with it (open Termux and run `pkg install nodejs-lts`).",
	pnpm: "Install pnpm (`pkg install nodejs-lts`, then `npm install -g pnpm`).",
	yarn: "Install yarn (`pkg install nodejs-lts`, then `npm install -g yarn`).",
	bun: "Install Bun (open Termux and run `curl -fsSL https://bun.sh/install | bash`).",
	bunx: "Install Bun — `bunx` ships with it (`curl -fsSL https://bun.sh/install | bash`).",
	deno: "Install Deno (open Termux and run `pkg install deno`).",
	python: "Install Python (open Termux and run `pkg install python`).",
	python3: "Install Python 3 (open Termux and run `pkg install python`).",
	pip: "Install pip, which comes with Python (`pkg install python`).",
	pipx: "Install pipx (open Termux and run `pkg install pipx`).",
	uv: "Install uv (`pip install uv`, or `pkg install uv` in Termux).",
	uvx: "Install uv — `uvx` ships with it (`pip install uv`).",
	go: "Install Go (open Termux and run `pkg install golang`).",
	php: "Install PHP (open Termux and run `pkg install php`).",
	docker: "Install Docker on that target, or run this server without a container.",
};

/**
 * The package to install **inside a proot guest**, by the command the row asked for.
 *
 * Only the two families that ship nearly every distro are named — Alpine's `apk` and Debian/Ubuntu's `apt` — because the guest's
 * flavour cannot be read from here without another round trip per server, and a wrong single command is worse than two right ones.
 */
const GUEST_PACKAGES: Record<string, string> = {
	node: "nodejs",
	npm: "nodejs npm",
	npx: "nodejs npm",
	pnpm: "nodejs npm",
	yarn: "nodejs npm",
	bun: "bun",
	deno: "deno",
	python: "python3",
	python3: "python3",
	pip: "python3-pip",
	pipx: "pipx",
	uv: "uv",
	uvx: "uv",
	go: "go",
	php: "php",
};

/**
 * The row text for a command that is not there.
 *
 * It names the command, says where it looked, and gives one concrete thing to run — because "exited with code null" sent people
 * to reinstall Cline, while this sends them to Termux with the right package name.
 *
 * `remote` is the one case with no concrete thing to run: we have a shell on that host and nothing else, so naming a package
 * manager there would be a guess. It says where and stops.
 */
export function missingRuntimeMessage(command: string, distroAlias?: string, remote = false): string {
	if (remote) {
		return (
			`MCP command "${command}" is not installed on ${targetLabel(distroAlias, true)}. ` +
			`Install it there, or change this server's command to one that host does have.`
		);
	}
	if (distroAlias) {
		const pkg = GUEST_PACKAGES[command];
		const how = pkg
			? `Open Termux, run \`proot-distro login ${distroAlias}\`, and install it inside the guest with that distro's package ` +
				`manager — Alpine: \`apk add ${pkg}\`; Debian or Ubuntu: \`apt install ${pkg}\`.`
			: `Open Termux, run \`proot-distro login ${distroAlias}\`, and install ${command} inside the guest.`;
		return (
			`MCP command "${command}" is not installed on ${targetLabel(distroAlias)}. ${how} ` +
			`Or change this server's command to one that distro does have.`
		);
	}
	const hint = RUNTIME_HINTS[command] ?? `Install ${command} on ${targetLabel(distroAlias)}.`;
	return (
		`MCP command "${command}" is not installed on ${targetLabel(distroAlias)}. ${hint} ` +
		`Or change this server's command to one that target does have.`
	);
}

/**
 * Cached "is the command there" answers, keyed by command and the wall it would run behind.
 *
 * The cache is what makes the probe affordable: a turn verifies its servers and the MCP panel gets opened more than once, and
 * each of those would otherwise pay ~400 ms per stdio server for a question whose answer almost never changes. A missing answer
 * expires faster than a present one — installing the package is the whole point of the message, so Retry should work immediately
 * rather than after five minutes.
 */
export class StdioCommandProbe {
	private readonly cache = new Map<string, { state: StdioProbeVerdict["state"]; at: number }>();

	constructor(
		private readonly runner: StdioProbeRunner,
		private readonly log: (message: string) => void = () => {},
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * `null` when the server may be launched, or the sentence explaining why it cannot.
	 *
	 * Only a `missing` verdict produces text; a probe that could not run logs and returns `null`, because refusing to start a
	 * server on the strength of a broken channel is worse than the vague message this replaces.
	 *
	 * `remote` says the probe ran on another machine — which changes the advice, not the question: `command -v` travels the
	 * same command channel there, so the answer is just as good, but "open Termux and run `pkg install`" is not.
	 */
	async check(command: string, distroAlias?: string, remote = false): Promise<string | null> {
		// The remote host is its own wall: a verdict cached for it must never answer for Termux, or for a distro.
		const key = `${remote ? "remote" : (distroAlias ?? "native")}\u0000${command}`;
		const cached = this.cache.get(key);
		if (cached) {
			const budget = cached.state === "missing" ? MISSING_TTL_MS : PRESENT_TTL_MS;
			if (this.now() - cached.at < budget) {
				return cached.state === "missing" ? missingRuntimeMessage(command, distroAlias, remote) : null;
			}
			this.cache.delete(key);
		}

		let verdict: StdioProbeVerdict;
		try {
			verdict = interpretProbe(await this.runner(probeCommandScript(command, distroAlias)));
		} catch (error) {
			// The channel failed, not the command. Say so in the log and let the launch report its own trouble.
			this.log(`[mcp] could not check for "${command}": ${error instanceof Error ? error.message : String(error)}`);
			return null;
		}
		if (verdict.state === "unknown") {
			this.log(`[mcp] the check for "${command}" was inconclusive (${verdict.detail}); launching anyway`);
			return null;
		}
		this.cache.set(key, { state: verdict.state, at: this.now() });
		return verdict.state === "missing" ? missingRuntimeMessage(command, distroAlias, remote) : null;
	}

	/**
	 * Forget cached verdicts so the next connect re-asks. Called on Retry and when a server's entry is edited — the two moments
	 * where the user has plausibly just installed something or changed which command to run.
	 */
	invalidate(command?: string): void {
		if (!command) {
			this.cache.clear();
			return;
		}
		for (const key of [...this.cache.keys()]) {
			if (key.endsWith(`\u0000${command}`)) {
				this.cache.delete(key);
			}
		}
	}
}

function targetLabel(distroAlias?: string, remote = false): string {
	if (remote) {
		return "the remote host this workspace runs on";
	}
	return distroAlias ? `the "${distroAlias}" distro this workspace uses` : "Termux, where this server would run";
}

