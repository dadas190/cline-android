import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

		expect(records?.map((record) => record.sessionId)).toEqual([
			"1797431577984_krfbl",
			"1700000000000_older",
			"1600000000000_sub",
		]);
		expect(records?.[0]?.metadata?.executionTarget).toBe("remote");
		// Subagent runs come back flagged, for `queryHistory` to drop exactly like local ones.
		expect(records?.[2]?.isSubagent).toBe(true);
		// One probe plus one fetch: the channel serialises, so the listing is two execs whatever it carries.
		expect(target.execCalls).toBe(2);
	});

	it("answers an empty list when the target has no install, and null when there is no target at all", async () => {
		const bare = new FakeTarget({ vars: { HOME } });
		const noInstall = createRemoteSessionBridge({ backend: () => backendOver(bare) });
		await expect(noInstall.list()).resolves.toEqual([]);

		const noTarget = createRemoteSessionBridge({ backend: () => null });
		// No transport at all is "unreachable", not "no sessions": the history evicts its cached
		// listing on a null answer instead of caching an empty one for the TTL's duration.
		await expect(noTarget.list()).resolves.toBeNull();
		await expect(noTarget.importSession("1797431577984_krfbl")).resolves.toBe(false);
		await expect(noTarget.syncAfterTurn("1797431577984_krfbl")).resolves.toBeUndefined();
		await expect(noTarget.deleteRemote(["1797431577984_krfbl"])).resolves.toBeUndefined();
	});

	it("copies a remote session into the phone's store as a working copy, and writes no store row", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id));
		target.write(`${SESSIONS}/${id}/${id}.messages.json`, "[]\n");
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const sessionsDir = sessionsDirFor(clineDir);
		mkdirSync(sessionsDir, { recursive: true });
		const indexPath = join(sessionsDir, "sessions.index.json");
		writeFileSync(indexPath, JSON.stringify({ version: 1, sessions: { local1: { sessionId: "local1" } } }));
		const bridge = createRemoteSessionBridge({
			backend: () => backendOver(target, { reads: true }),
			clineDir: () => clineDir,
		});

		expect(await bridge.importSession(id)).toBe(true);

		// The conversation landed as files, with the manifest's path fields renamed to this machine.
		const localManifest = JSON.parse(readFileSync(join(sessionsDir, id, `${id}.json`), "utf8")) as Record<string, unknown>;
		expect(localManifest.messages_path).toBe(join(sessionsDir, id, `${id}.messages.json`));
		expect(readFileSync(join(sessionsDir, id, `${id}.messages.json`), "utf8")).toBe("[]\n");
		// And nothing else: the phone's runtime lists from its own session database, so an index row
		// here would be an orphan — and on a file-backend host, a phantom phone task for a conversation
		// that belongs to the target. The history row lists from the target's store instead, which is
		// what keeps it badged and every open re-fetching.
		const index = JSON.parse(readFileSync(indexPath, "utf8")) as { sessions: Record<string, unknown> };
		expect(Object.keys(index.sessions)).toEqual(["local1"]);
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

	it("remembers a mirror that failed, and forgets it once one gets through", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id, { ended_at: null }));
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const localDir = join(sessionsDirFor(clineDir), id);
		mkdirSync(localDir, { recursive: true });
		writeFileSync(join(localDir, `${id}.json`), manifest(id, { status: "running" }));
		writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"}]\n");
		const backend = backendOver(target, { writes: true });
		let broken = false;
		const bridge = createRemoteSessionBridge({
			clineDir: () => clineDir,
			backend: () =>
				broken
					? { ...backend, writeBytes: async () => { throw new Error("the target's disk is full"); } }
					: backend,
		});

		expect(bridge.hasUnmirroredChanges(id)).toBe(false);

		// The write fails: the turn exists on the phone and nowhere else, and the bridge must not throw
		// — the caller mirrors after a settled turn, where an exception would surface as a task error.
		broken = true;
		await bridge.syncAfterTurn(id);
		expect(bridge.hasUnmirroredChanges(id)).toBe(true);

		// The retry gets through: the mark clears and the next open re-fetches as usual.
		broken = false;
		await bridge.syncAfterTurn(id);
		expect(bridge.hasUnmirroredChanges(id)).toBe(false);
		expect(backend.writes.some((write) => write.path === `${SESSIONS}/${id}/${id}.messages.json`)).toBe(true);

		// The disconnect case marks the same way: the turn settled while the target could not be reached.
		// The mark is on disk now, so this is a genuinely new turn the dead target cannot receive —
		// an unchanged local copy matches the marker the retry above left behind, and the bridge
		// (rightly) spends no exec re-sending what the target already holds.
		writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"},{\"turn\":\"two\"}]\n");
		const dead = createRemoteSessionBridge({
			clineDir: () => clineDir,
			backend: () => ({
				async exec() {
					throw new Error("connection refused");
				},
				async writeBytes() {
					throw new Error("unreachable");
				},
			}),
		});
		await dead.syncAfterTurn(id);
		expect(dead.hasUnmirroredChanges(id)).toBe(true);
	});

	it("keeps a failed mirror across an app restart, and refuses to overwrite the phone's newer copy with the target's older state", async () => {
		// The reported bug: the marks used to live in the bridge closure, so a process death between
		// the failed mirror and the next open lost the only evidence that the phone's copy was ahead.
		// The reopen then re-fetched and overwrote the sole holder of the last turn.
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id, { ended_at: null }));
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const localDir = join(sessionsDirFor(clineDir), id);
		mkdirSync(localDir, { recursive: true });
		writeFileSync(join(localDir, `${id}.json`), manifest(id, { status: "running" }));
		writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"}]\n");
		const backend = backendOver(target, { reads: true, writes: true });
		let broken = false;
		// A fresh bridge per "app start": the verdict must come from the store, not from memory.
		const bridgeOf = () =>
			createRemoteSessionBridge({
				clineDir: () => clineDir,
				backend: () =>
					broken
						? { ...backend, writeBytes: async () => { throw new Error("the target's disk is full"); } }
						: backend,
			});

		// A mirror gets through once, so the marker records a confirmed state...
		const first = bridgeOf();
		await first.syncAfterTurn(id);
		expect(first.hasUnmirroredChanges(id)).toBe(false);

		// ...then a new turn lands and its mirror fails while the target is unreachable.
		writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"},{\"turn\":\"two\"}]\n");
		broken = true;
		await first.syncAfterTurn(id);
		expect(first.hasUnmirroredChanges(id)).toBe(true);

		// The app is killed and reopened: a fresh bridge, the same store. The mark survived — and the
		// open refuses to re-fetch over the phone's copy, which is the only holder of turn two.
		const restarted = bridgeOf();
		expect(restarted.hasUnmirroredChanges(id)).toBe(true);
		expect(await restarted.importSession(id)).toBe(false);
		expect(readFileSync(join(localDir, `${id}.messages.json`), "utf8")).toContain("\"turn\":\"two\"");

		// The retry gets through: the phone's copy is what the target holds now, and the next open
		// re-fetches as usual.
		broken = false;
		await restarted.syncAfterTurn(id);
		expect(restarted.hasUnmirroredChanges(id)).toBe(false);
		expect(Buffer.from(target.read(`${SESSIONS}/${id}/${id}.messages.json`) ?? new Uint8Array()).toString("utf8")).toContain(
			"\"turn\":\"two\"",
		);
		expect(await restarted.importSession(id)).toBe(true);
	});

	it("treats a local copy that changed after the last confirmed mirror as unconfirmed, even with no failed mirror to remember", async () => {
		// The window the in-memory marks could not see: the process died after the runtime persisted
		// a turn but before — or during — its mirror. Nothing failed; the fingerprint simply moved.
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id, { ended_at: null }));
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const localDir = join(sessionsDirFor(clineDir), id);
		mkdirSync(localDir, { recursive: true });
		writeFileSync(join(localDir, `${id}.json`), manifest(id, { status: "running" }));
		writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"}]\n");
		const bridgeOf = () =>
			createRemoteSessionBridge({ backend: () => backendOver(target, { reads: true, writes: true }), clineDir: () => clineDir });

		const first = bridgeOf();
		await first.syncAfterTurn(id);
		expect(first.hasUnmirroredChanges(id)).toBe(false);

		// The runtime persists the next turn — and the process dies before mirroring it.
		writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"},{\"turn\":\"two\"}]\n");

		const reopened = bridgeOf();
		expect(reopened.hasUnmirroredChanges(id)).toBe(true);
		expect(await reopened.importSession(id)).toBe(false);
		expect(readFileSync(join(localDir, `${id}.messages.json`), "utf8")).toContain("\"turn\":\"two\"");
	});

	it("notices when the session changes while the mirror is in flight, instead of recording a confirmation the files no longer back", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id, { ended_at: null }));
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const localDir = join(sessionsDirFor(clineDir), id);
		mkdirSync(localDir, { recursive: true });
		writeFileSync(join(localDir, `${id}.json`), manifest(id, { status: "running" }));
		writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"}]\n");
		const inner = backendOver(target, { writes: true });
		const backend = {
			...inner,
			async writeBytes(path: string, data: Uint8Array) {
				const outcome = inner.writeBytes ? await inner.writeBytes(path, data) : { bytesWritten: 0 };
				if (path.endsWith(`${id}.json`)) {
					// The runtime persists the next turn while the mirror's write is in flight.
					writeFileSync(join(localDir, `${id}.messages.json`), "[{\"turn\":\"one\"},{\"turn\":\"two\"}]\n");
				}
				return outcome;
			},
		};
		const bridge = createRemoteSessionBridge({ backend: () => backend, clineDir: () => clineDir });

		await bridge.syncAfterTurn(id);

		// The target holds turn one; the phone moved on to turn two. Recording the pushed fingerprint
		// as confirmed would hide that, and the next open would overwrite the phone's copy with the
		// target's older state — the turn is lost.
		expect(bridge.hasUnmirroredChanges(id)).toBe(true);
	});

	it("refuses to mirror a session whose messages file exists but cannot be read, instead of telling the target the conversation is empty", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id, { ended_at: null }));
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const localDir = join(sessionsDirFor(clineDir), id);
		// A directory where the messages file should be: `readFileSync` throws EISDIR.
		mkdirSync(join(localDir, `${id}.messages.json`), { recursive: true });
		writeFileSync(join(localDir, `${id}.json`), manifest(id, { status: "running" }));
		const backend = backendOver(target, { writes: true });
		const bridge = createRemoteSessionBridge({ backend: () => backend, clineDir: () => clineDir });

		await bridge.syncAfterTurn(id);

		// Nothing went to the target — not even a manifest whose messages_path says "" — and the
		// session is marked unconfirmed, so the next open serves the phone's copy.
		expect(backend.writes).toEqual([]);
		expect(bridge.hasUnmirroredChanges(id)).toBe(true);
	});

	it("records a confirmed marker on import, and removes it with the session on delete", async () => {
		const target = new FakeTarget({ vars: { HOME } });
		const id = "1797431577984_krfbl";
		target.write(`${SESSIONS}/${id}/${id}.json`, manifest(id));
		target.write(`${SESSIONS}/${id}/${id}.messages.json`, "[]\n");
		const clineDir = mkdtempSync(join(tmpdir(), "cline-remote-"));
		const localDir = join(sessionsDirFor(clineDir), id);
		const markerPath = join(localDir, `${id}.sync.json`);
		const bridge = createRemoteSessionBridge({
			backend: () => backendOver(target, { reads: true, writes: true }),
			clineDir: () => clineDir,
		});

		expect(await bridge.importSession(id)).toBe(true);

		// The target just sent exactly these bytes: the copy is a confirmed state, and the next open
		// re-fetches instead of treating the copy as diverged.
		const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { fingerprint: string | null; pending: boolean };
		expect(marker.pending).toBe(false);
		expect(typeof marker.fingerprint).toBe("string");

		await bridge.deleteRemote([id]);
		expect(existsSync(markerPath)).toBe(false);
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
