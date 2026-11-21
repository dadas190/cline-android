/**
 * The pipe-as-child-process handle, against a fake socket.
 *
 * `StdioMcpClient` in `@cline/core` treats this object exactly like `spawn()`'s return value, and it gates every JSON-RPC
 * request on one boolean: `if (!child?.stdin.writable) throw new Error('MCP server "x" is not connected.')`. That flag was
 * missing for a release, and nothing caught it — `@cline/core` is external in this package's bundle, so no typecheck compares
 * the handle against `ChildProcessWithoutNullStreams`, and the runtime suite that would have executed it skips wherever the SDK
 * is not linked. On device every stdio server therefore failed `initialize` before a byte was written, then got launched a
 * second time by the client's framed-protocol retry, and the panel said "not connected" over a healthy socket. This file is
 * what stands between that class of bug (a member the SDK reads that the handle does not have) and a phone.
 */

import { describe, expect, test } from "bun:test";
import type { TargetPipe } from "../src/exec/pipe";
import { createPipeChildProcess } from "../src/mcp/stdio-process";

/** A socket stand-in: records what was written, and lets the test play the peer. */
function fakePipe() {
	const written: string[] = [];
	let closeCount = 0;
	let closeReason = "";
	let dataListener: ((bytes: Uint8Array) => void) | undefined;
	let closedListener: ((reason: string) => void) | undefined;

	const pipe: TargetPipe = {
		id: "mcp-test-1",
		write: async (bytes) => {
			written.push(new TextDecoder().decode(bytes));
		},
		onData: (listener) => {
			dataListener = listener;
		},
		onClosed: (listener) => {
			closedListener = listener;
		},
		close: (reason) => {
			closeCount += 1;
			closeReason = reason ?? "closed";
			// PipeRecord finishes synchronously, and the SDK's disconnect waits on that event.
			closedListener?.(closeReason);
		},
	};

	return {
		pipe,
		written,
		closeCount: () => closeCount,
		closeReason: () => closeReason,
		deliver: (text: string) => dataListener?.(new TextEncoder().encode(text)),
		hangUp: (reason = "the server hung up") => closedListener?.(reason),
	};
}

/** Count the lifecycle events the client would see, in order. */
function watch(child: ReturnType<typeof createPipeChildProcess>, seen: string[]) {
	child.on("exit", () => seen.push("exit"));
	child.on("close", () => seen.push("close"));
	child.stderr.on("data", () => seen.push("stderr"));
	child.stdout.on("data", () => seen.push("stdout"));
}

describe("the stdio pipe handle the MCP client drives", () => {
	test("stdin reports itself writable while the socket is open", () => {
		const { pipe } = fakePipe();
		const child = createPipeChildProcess(pipe, "ddgs");

		// The whole bug: `undefined` here made the client throw before writing `initialize`, and then respawn.
		expect(child.stdin.writable).toBe(true);
		expect(child.stdin.destroyed).toBe(false);

		child.kill();
		expect(child.stdin.writable).toBe(false);
		expect(child.stdin.destroyed).toBe(true);
	});

	test("bytes reach the socket, and the server's replies reach stdout", async () => {
		const { pipe, written, deliver } = fakePipe();
		const child = createPipeChildProcess(pipe, "ddgs");
		const seen: string[] = [];
		watch(child, seen);

		child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(written.join("")).toContain('"method":"initialize"');

		deliver('{"jsonrpc":"2.0","id":1,"result":{}}\n');
		expect(seen).toEqual(["stdout"]);
	});

	test("ending stdin closes the socket once and reports exit then close", () => {
		const { pipe, closeCount } = fakePipe();
		const child = createPipeChildProcess(pipe, "ddgs");
		const seen: string[] = [];
		watch(child, seen);

		// `disconnect()` ends stdin first and only escalates after a grace window; hanging up here is what keeps a clean
		// disconnect from burning 250 ms waiting for a close that would otherwise never arrive.
		child.stdin.end();
		expect(closeCount()).toBe(1);
		expect(seen).toEqual(["exit", "close"]);
		expect(child.stdin.writable).toBe(false);

		// The client's escalation must not close a second time or emit a second lifecycle pair.
		child.kill();
		child.kill("SIGKILL");
		expect(closeCount()).toBe(1);
		expect(seen).toEqual(["exit", "close"]);
	});

	test("the peer hanging up is an exit and a close, plus a stderr line the client can show", () => {
		const { pipe, hangUp } = fakePipe();
		const child = createPipeChildProcess(pipe, "ddgs");
		const seen: string[] = [];
		watch(child, seen);

		hangUp("the server hung up");
		expect(seen).toEqual(["exit", "close", "stderr"]);
		expect(child.stdin.writable).toBe(false);

		// A close the client asked for is not a surprise, so it gets no stderr note — only an unrequested one does.
		const requested = fakePipe();
		const childTwo = createPipeChildProcess(requested.pipe, "ddgs");
		const seenTwo: string[] = [];
		watch(childTwo, seenTwo);
		childTwo.kill();
		expect(seenTwo).toEqual(["exit", "close"]);
	});

	test("kill reports the signal and stays quiet on stderr", () => {
		const { pipe, closeReason } = fakePipe();
		const child = createPipeChildProcess(pipe, "ddgs");
		const seen: string[] = [];
		watch(child, seen);

		child.kill("SIGKILL");
		expect(seen).toEqual(["exit", "close"]);
		expect(child.killedBy).toBe("SIGKILL");
		expect(closeReason()).toContain("(forced)");
	});
});