/**
 * The child-process shape the shared MCP stdio client expects, backed by a socket to a process running elsewhere.
 *
 * `StdioMcpClient` in `@cline/core` talks to `node:child_process.spawn`'s handle: it writes JSON-RPC to `stdin`, reads
 * framed messages off `stdout`, keeps `stderr` for the error message, and treats `exit`/`close` as "the server is gone".
 * On Android nothing can be forked inside the app's sandbox, so {@link TargetPipe} carries the same three streams over a
 * loopback socket to a process running on the execution target. This adapter is deliberately tiny and event-shaped rather
 * than a real `stream.Readable`: the client only ever calls `on`/`once`/`write`/`end`/`kill`, and a Javet isolate should not
 * pay for Node stream machinery it cannot pump.
 */

import type { TargetPipe } from "../exec/pipe";

type Listener = (...args: unknown[]) => void;

/** A minimal event target: `on`, `once`, `emit`, nothing else. */
class Signals {
	private readonly listeners = new Map<string, Set<Listener>>();

on(event: string, listener: Listener): void {
		const existing = this.listeners.get(event);
		if (existing) {
			existing.add(listener);
			return;
		}
		this.listeners.set(event, new Set([listener]));
	}

	once(event: string, listener: Listener): void {
		const wrapped: Listener = (arg) => {
			this.listeners.get(event)?.delete(wrapped);
			listener(arg);
		};
		this.on(event, wrapped);
	}

	emit(event: string, ...args: unknown[]): void {
		for (const listener of [...(this.listeners.get(event) ?? [])]) {
			try {
				listener(...args);
			} catch {
				// A listener throwing must not stop the others — the client's own cleanup is one of them.
			}
		}
	}
}

function toBuffer(bytes: Uint8Array): Uint8Array {
	const bufferCtor = (globalThis as { Buffer?: typeof Buffer }).Buffer;
	return bufferCtor ? bufferCtor.from(bytes) : bytes;
}

/**
 * Wrap a pipe as the handle `StdioMcpClient` wants.
 *
 * Closing semantics mirror a child: the peer hanging up is an `exit` then a `close`, and `kill()` closes our end, which is
 * how a stdio MCP server is normally asked to stop (EOF on stdin).
 */
export function createPipeChildProcess(pipe: TargetPipe, serverName: string): {
	stdin: {
		write(chunk: string | Uint8Array, cb?: (error?: Error) => void): boolean;
		end(): void;
		readonly writable: boolean;
		readonly destroyed: boolean;
		on(event: string, listener: Listener): void;
	};
	stdout: Signals;
	stderr: Signals;
	on(event: string, listener: Listener): void;
	once(event: string, listener: Listener): void;
	kill(signal?: string): boolean;
	pid: number;
	killedBy?: string;
} {
	const stdout = new Signals();
	const stderr = new Signals();
	const lifecycle = new Signals();
	const stdinSignals = new Signals();
	let killedSignal: string | undefined;
	/** True once *we* asked for the close, so a shutdown Cline ordered is not reported to the user as a dropped server. */
	let hangupRequested = false;
	let closed = false;

	pipe.onData((bytes) => stdout.emit("data", toBuffer(bytes)));
	pipe.onClosed((reason) => {
		closed = true;
		// The client's error text comes from the exit event plus whatever stderr said, so say something readable here — but
		// only when the hang-up was not ours. A disconnect Cline asked for would otherwise append "cline: ddgs disconnected"
		// to the next error the client reports about that server.
		lifecycle.emit("exit", null, killedSignal ?? null);
		stdout.emit("end");
		lifecycle.emit("close", null, killedSignal ?? null);
		if (!hangupRequested) {
			stderr.emit("data", toBuffer(new TextEncoder().encode(`\ncline: ${serverName} disconnected: ${reason}\n`)));
		}
	});

	/** Hang up once. Closing the socket is what kills the server, by EOF. */
	const hangUp = (signal?: string): void => {
		if (closed) {
			return;
		}
		hangupRequested = true;
		killedSignal = killedSignal ?? signal;
		try {
			pipe.close(`Cline stopped ${serverName}${signal === "SIGKILL" ? " (forced)" : ""}`);
		} catch {
			// A socket the app can no longer close is still gone as far as this handle is concerned.
		}
		closed = true;
	};

	return {
		pid: 0,
		get killedBy() {
			return killedSignal;
		},
		stdin: {
			/**
			 * The gate every request passes: `StdioMcpClient.request` and `.notify` both do
			 * `if (!child?.stdin.writable) throw new Error('MCP server "x" is not connected.')`. Leaving this undefined made
			 * the very first `initialize` fail before a byte was written, so the client tore the connection down and spawned
			 * again for its framed-protocol retry — on device that read as two servers dialing in and an instant
			 * *"not connected"*, while the socket itself was perfectly healthy. True for as long as the pipe is open.
			 */
			get writable() {
				return !closed;
			},
			get destroyed() {
				return closed;
			},
			write(chunk: string | Uint8Array, cb?: (error?: Error) => void): boolean {
				const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
				pipe.write(bytes).then(
					() => cb?.(),
					(error: unknown) => {
						const failure = error instanceof Error ? error : new Error(String(error));
						stdinSignals.emit("error", failure);
						cb?.(failure);
					},
				);
				return true;
			},
			end(): void {
				// One socket carries both directions, so "no more input" is the same act as shutting the server down: our FIN
				// is the EOF a well-behaved MCP server exits on. `disconnect()` calls this *first* and only escalates to
				// kill()/SIGKILL after a grace window, so hanging up here is also what keeps a clean disconnect from burning
				// 250 ms per attempt waiting for a close that would never come.
				hangUp();
			},
			on(event: string, listener: Listener): void {
				stdinSignals.on(event, listener);
			},
		},
		stdout,
		stderr,
		on: (event, listener) => lifecycle.on(event, listener),
		once: (event, listener) => lifecycle.once(event, listener),
		kill(signal?: string): boolean {
			hangUp(signal ?? "SIGTERM");
			return true;
		},
	};
}

const stdinSignals = new Signals();
