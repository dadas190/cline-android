import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "bun:test";

import {
	createRemoteSessionBridge,
	manifestToRecord,
	parseRemoteManifests,
	parseRemoteProbe,
} from "../src/agent/remote-sessions";
import { sessionsDirFor } from "../src/agent/chat-history-export";
import { ExecutionTargetError } from "../src/exec/types";
import { FakeTarget } from "./support/minishell";

/**
 * The remote-session bridge runs its real scripts against the minishell fake — the same contract as the
 * Termux backend's own tests: a broken script fails here instead of on a device. `$HOME` is seeded the
 * way the transport would expand it, and the store is posed as a real CLI install's tree.
 */
const HOME = "/data/data/com.termux/files/home";
const SESSIONS = `${HOME}/.cline/data/sessions`;

function backendOver(target: FakeTarget, options: { reads?: boolean; writes?: boolean } = {}) {
	const writes: Array<{ path: string; bytes: Uint8Array }> = [];
	const commands: string[] = [];
	return {
		writes,
		commands,
		async exec(request: { command: string }) {
			commands.push(request.command);
			const result = target.run(request.command);
			return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, truncated: false };
		},
		...(options.reads
			? {
					async readBytes(path: string) {
						const bytes = target.read(path);
						if (!bytes) {
							throw new Error(`readBytes: no such file ${path}`);
						}
						return bytes;
					},
				}
			: {}),
		...(options.writes
			? {
					async writeBytes(path: string, data: Uint8Array) {
						target.write(path, data);
						writes.push({ path, bytes: data });
						return { bytesWritten: data.byteLength };
					},
				}
			: {}),
	};
}

/** A manifest in the store's own pretty-printed shape — multi-line, because real ones are. */
function manifest(id: string, overrides: Record<string, unknown> = {}): string {
	return JSON.stringify(
		{
			session_id: id,
			source: "cli",
			started_at: "2026-06-01T10:00:00.000Z",
			ended_at: "2026-06-01T10:05:00.000Z",
			status: "completed",
			interactive: false,
			provider: "anthropic",
			model: "claude-test",
			cwd: "/work/proj",
			workspace_root: "/work/proj",
			prompt: `remote task ${id}`,
			messages_path: `${SESSIONS}/${id}/${id}.messages.json`,
			metadata: { tokensIn: 100, tokensOut: 50 },
			...overrides,
		},
		null,
		2,
	);
}

describe("remote probe parsing", () => {
	it("splits stdout into home, availability and session ids, dropping what is not a directory", () => {
		const stdout = [
			HOME,
			"CLINE=1",
			"1797431577984_krfbl/",
			"1700000000000_older/",
			"loose-file",
			"1797;;bad/",
			"",
		].join("\n");

		expect(parseRemoteProbe(stdout)).toEqual({
			home: HOME,
			available: true,
			sessionIds: ["1797431577984_krfbl", "1700000000000_older"],
		});
	});

	it("answers not-available when the store is absent or the shell could not say where it is", () => {
		expect(parseRemoteProbe(`${HOME}\n`).available).toBe(false);
		expect(parseRemoteProbe("").available).toBe(false);
		expect(parseRemoteProbe("\nCLINE=1\nsome/\n").available).toBe(false);
	});
});

describe("remote manifest parsing", () => {
	it("splits fetch output back into per-session manifests, newlines intact", () => {
		const fetched = parseRemoteManifests(
			`@@CLINE_SESSION_MANIFEST@@ a\n{\n  "started_at": "2026-06-01T10:00:00.000Z"\n}\n` +
				`@@CLINE_SESSION_MANIFEST@@ b\n{"started_at":"2026-06-02T10:00:00.000Z"}\n`,
		);

		expect(fetched.get("a")).toContain('\n  "started_at"');
		expect(JSON.parse(fetched.get("b") as string).started_at).toBe("2026-06-02T10:00:00.000Z");
	});

	it("maps a manifest to a record tagged for the remote badge, and flags subagent runs", () => {
		const record = manifestToRecord("1797431577984_krfbl", manifest("1797431577984_krfbl"));

		expect(record?.sessionId).toBe("1797431577984_krfbl");
		expect(record?.metadata?.executionTarget).toBe("remote");
		expect(record?.metadata?.tokensIn).toBe(100);
		expect(record?.prompt).toBe("remote task 1797431577984_krfbl");
		expect(record?.isSubagent).toBe(false);

		const sub = manifestToRecord("1600000000000_sub", manifest("1600000000000_sub", { parent_session_id: "root" }));
		expect(sub?.isSubagent).toBe(true);
	});

	it("rejects what cannot be a session: unparseable, non-object, or without a start time", () => {
		expect(manifestToRecord("x", "not json")).toBeUndefined();
		expect(manifestToRecord("x", JSON.stringify([1, 2]))).toBeUndefined();
		expect(manifestToRecord("x", manifest("x", { started_at: "" }))).toBeUndefined();
		expect(manifestToRecord("x", manifest("x", { started_at: "yesterday" }))).toBeUndefined();
	});
});

describe("remote session bridge", () => {
	it("lists the target's sessions through the real script shapes, newest first", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		target.write(`${SESSIONS}/1797431577984_krfbl/1797431577984_krfbl.json`, manifest("1797431577984_krfbl"));
		target.write(`${SESSIONS}/1797431577984_krfbl/1797431577984_krfbl.messages.json`, "[]\n");
		target.write(
			`${SESSIONS}/1700000000000_older/1700000000000_older.json`,
			manifest("1700000000000_older", { started_at: "2025-01-01T00:00:00.000Z" }),
		);
		target.write(`${SESSIONS}/1600000000000_sub/1600000000000_sub.json`, manifest("1600000000000_sub", { parent_session_id: "1797431577984_krfbl" }));
		const bridge = createRemoteSessionBridge({ backend: () => backendOver(target) });

		const records = await bridge.list();

		expect(records.map((record) => record.sessionId)).toEqual([
			"1797431577984_krfbl",
			"1700000000000_older",
			"1600000000000_sub",
		]);
		expect(records[0]?.metadata?.executionTarget).toBe("remote");
		// Subagent runs come back flagged, for `queryHistory` to drop exactly like local ones.
		expect(records[2]?.isSubagent).toBe(true);
		// One probe plus one fetch: the channel serialises, so the listing is two execs whatever it carries.
		expect(target.execCalls).toBe(2);
	});

	it("answers an empty list when the target has no install, and when there is no target at all", async () => {
		const bare = new FakeTarget({ vars: { HOME } });
		const noInstall = createRemoteSessionBridge({ backend: () => backendOver(bare) });
		await expect(noInstall.list()).resolves.toEqual([]);

		const noTarget = createRemoteSessionBridge({ backend: () => null });
		await expect(noTarget.list()).resolves.toEqual([]);
		await expect(noTarget.importSession("1797431577984_krfbl")).resolves.toBe(false);
		await expect(noTarget.syncAfterTurn("1797431577984_krfbl")).resolves.toBeUndefined();
		await expect(noTarget.deleteRemote(["1797431577984_krfbl"])).resolves.toBeUndefined();
	});

	it("copies a remote session into the phone's store, index row included", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id));
		target.write(`${SESSIONS}/${id}/${id}.messages.json`, "[]\n");
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const sessionsDir = sessionsDirFor(clineDir);
		mkdirSync(sessionsDir, { recursive: true });
		writeFileSync(join(sessionsDir, "sessions.index.json"), JSON.stringify({ version: 1, sessions: { local1: { sessionId: "local1" } } }));
		const bridge = createRemoteSessionBridge({
			backend: () => backendOver(target, { reads: true }),
			clineDir: () => clineDir,
		});

		expect(await bridge.importSession(id)).toBe(true);

		// The conversation landed, with the manifest's path fields renamed to this machine.
		const localManifest = JSON.parse(readFileSync(join(sessionsDir, id, `${id}.json`), "utf8")) as Record<string, unknown>;
		expect(localManifest.messages_path).toBe(join(sessionsDir, id, `${id}.messages.json`));
		expect(readFileSync(join(sessionsDir, id, `${id}.messages.json`), "utf8")).toBe("[]\n");
		// The runtime lists from the index alone, so the row must be there — beside the one already in it.
		const index = JSON.parse(readFileSync(join(sessionsDir, "sessions.index.json"), "utf8")) as {
			sessions: Record<string, Record<string, unknown>>;
		};
		expect(Object.keys(index.sessions).sort()).toEqual([id, "local1"]);
		expect(index.sessions[id]?.messagesPath).toBe(join(sessionsDir, id, `${id}.messages.json`));
		expect(index.sessions[id]?.prompt).toBe(`remote task ${id}`);
	});

	it("mirrors a changed session back to the target, and skips an unchanged one", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id, { ended_at: null }));
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const localDir = join(sessionsDirFor(clineDir), id);
		mkdirSync(localDir, { recursive: true });
		writeFileSync(join(localDir, `${id}.json`), manifest(id, { status: "running" }));
		writeFileSync(join(localDir, `${id}.messages.json`), "[]\n");
		const backend = backendOver(target, { writes: true });
		const bridge = createRemoteSessionBridge({ backend: () => backend, clineDir: () => clineDir });

		await bridge.syncAfterTurn(id);

		// Messages first, manifest last: a reader that catches the mirror mid-write sees a whole turn.
		expect(backend.writes.map((write) => write.path)).toEqual([
			`${SESSIONS}/${id}/${id}.messages.json`,
			`${SESSIONS}/${id}/${id}.json`,
		]);
		const mirrored = JSON.parse(Buffer.from(backend.writes[1]?.bytes ?? new Uint8Array()).toString("utf8")) as Record<string, unknown>;
		expect(mirrored.status).toBe("running");
		// The mirrored manifest names the target's own paths, not the phone's.
		expect(mirrored.messages_path).toBe(`${SESSIONS}/${id}/${id}.messages.json`);

		// Nothing changed: the fingerprint says so, and no second probe is spent.
		const callsBefore = target.execCalls;
		await bridge.syncAfterTurn(id);
		expect(target.execCalls).toBe(callsBefore);

		// The turn wrote again: the new bytes go back.
		writeFileSync(join(localDir, `${id}.messages.json`), "[]\n");
		writeFileSync(join(localDir, `${id}.json`), manifest(id, { status: "completed" }));
		await bridge.syncAfterTurn(id);
		expect(target.execCalls).toBe(callsBefore + 1);
		const mirroredAgain = JSON.parse(
			Buffer.from(target.read(`${SESSIONS}/${id}/${id}.json`) ?? new Uint8Array()).toString("utf8"),
		) as Record<string, unknown>;
		expect(mirroredAgain.status).toBe("completed");
	});

	it("removes the target's copies in one batched exec, and never lets an id reach the script as anything but a word", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id));
		target.write(`${SESSIONS}/${id}/${id}.messages.json`, "[]\n");
		const backend = backendOver(target);
		const bridge = createRemoteSessionBridge({ backend: () => backend });

		await bridge.deleteRemote([id, "../escape", ""]);

		expect(target.read(`${SESSIONS}/${id}/${id}.json`)).toBeUndefined();
		expect(target.read(`${SESSIONS}/${id}/${id}.messages.json`)).toBeUndefined();
		// The invalid id never reached a script: an id from the wire is a word in `rm`, nothing more.
		expect(backend.commands.join("\n")).not.toContain("escape");
		// One exec for every valid id — the channel serialises.
		expect(target.execCalls).toBe(1);
	});
});

describe("the backend the bridge runs on", () => {
	it("is a confinement-free instance in the real wiring, because the store lives outside every workspace root", () => {
		const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/javet-entry.ts"), "utf8");
		// The confined backend's assertPath refuses every `$HOME/.cline/...` path with `outside_workspace`,
		// which made opening a remote session a dead tap on a device: the import failed, the transcript
		// read that followed died on a session the phone never held, and the webview swallowed the
		// rejection. The pin is the wiring — the bridge must never be handed the workspace backend.
		expect(source).toContain("backend: () => storeBackend");
		const twinAt = source.indexOf("storeBackend = new TermuxRunCommandBackend");
		expect(twinAt).toBeGreaterThan(-1);
		expect(source.slice(twinAt, twinAt + 400)).toContain("enforceWorkspace: false");
	});

	it("degrades to a failed import when the backend confines paths to the workspace", async () => {
		// What the wiring looked like before the store backend existed. The bridge answers false and says
		// nothing louder here; `showTaskWithId` turns the false into the error the user can act on.
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id));
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const inner = backendOver(target, { reads: true });
		const confined = {
			...inner,
			async readBytes(path: string) {
				throw new ExecutionTargetError("outside_workspace", `${path} is outside the workspace root /work/proj`, "ssh-test");
			},
		};
		const bridge = createRemoteSessionBridge({ backend: () => confined, clineDir: () => clineDir });

		await expect(bridge.importSession(id)).resolves.toBe(false);
	});
});
