/**
 * The SFTP bulk route: staging, the guard-and-rename command, and how a workspace is routed to it.
 *
 * The promote command is real POSIX composed in TypeScript, so it runs here against the same fake shell that pins
 * `transfer.ts` — including its quoting of paths with apostrophes and spaces. That matters for the same reason it did for
 * the loopback guards: a guard script that mis-parses answers "the file changed" on a correct writer, and only a shell
 * that actually interprets the script can tell those apart.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { ExecutionTargetError, type ExecResult } from "../src/exec/types";
import {
	createSftpMover,
	sftpFailure,
	sftpPromoteScript,
	sftpStagePath,
	SftpError,
	type SftpBridge,
} from "../src/exec/sftp";
import { createBulkMover, describeBulkRoute } from "../src/exec/bulk-route";
import { TEMP_PREFIX, type TransferBridge } from "../src/exec/transfer";
import { PROOT_CONTAINERS_DIR } from "../src/exec/target-transport";
import { FakeTarget } from "./support/minishell";

const WORKSPACE = "/srv/app";
const FILE = `${WORKSPACE}/notes.md`;

/** A bridge whose "server" is the fake shell's filesystem, so a write really lands where the command will look. */
function fakeSftp(
	target: FakeTarget,
	options: {
		failReadWith?: SftpError;
		failWriteWith?: SftpError;
		truncateTo?: number;
		/** Leave `writeFile` off the bridge — the shape of an app build from before the op existed. */
		noWriteFile?: boolean;
	} = {},
): SftpBridge & { reads: string[]; writes: Array<{ path: string; bytes: number }> } {
	const reads: string[] = [];
	const writes: Array<{ path: string; bytes: number }> = [];
	const bridge: SftpBridge & { reads: string[]; writes: Array<{ path: string; bytes: number }> } = {
		reads,
		writes,
		async read(path, maxBytes) {
			reads.push(path);
			if (options.failReadWith) {
				throw options.failReadWith;
			}
			const bytes = target.read(path);
			if (!bytes) {
				throw new SftpError("not_found", `no such file: ${path}`);
			}
			if (bytes.byteLength > maxBytes) {
				throw new SftpError("too_large", `${path} is ${bytes.byteLength} bytes`);
			}
			return { dataBase64: Buffer.from(bytes).toString("base64"), sizeBytes: bytes.byteLength };
		},
		async write(path, dataBase64) {
			if (options.failWriteWith) {
				throw options.failWriteWith;
			}
			const bytes = Buffer.from(dataBase64, "base64");
			const payload = options.truncateTo === undefined ? bytes : bytes.subarray(0, options.truncateTo);
			target.write(path, payload);
			writes.push({ path, bytes: payload.byteLength });
			// A server that took fewer bytes than asked for is reported honestly, and the mover refuses before anything
			// can be renamed.
			return { bytesWritten: payload.byteLength };
		},
	};
	if (!options.noWriteFile) {
		// The phone side of a chunked upload is a real file on disk — the op exists to stream one out without
		// base64 — so the fake reads it the way Kotlin would and lands the same bytes where a `write` would have.
		bridge.writeFile = async (stagePath, localPath) => {
			if (options.failWriteWith) {
				throw options.failWriteWith;
			}
			const payload = new Uint8Array(readFileSync(localPath));
			target.write(stagePath, payload);
			writes.push({ path: stagePath, bytes: payload.byteLength });
			return { bytesWritten: payload.byteLength };
		};
	}
	return bridge;
}

/** The workspace transport, backed by the same fake filesystem the SFTP bridge writes into. */
function shellExec(target: FakeTarget): {
	exec(request: { command: string; timeoutMs?: number }): Promise<ExecResult>;
	commands: string[];
} {
	const commands: string[] = [];
	return {
		commands,
		async exec(request) {
			commands.push(request.command);
			const run = target.run(request.command, WORKSPACE);
			return { stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode, truncated: false, durationMs: 1 };
		},
	};
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array | undefined): string => (bytes ? new TextDecoder().decode(bytes) : "");

/** A mover call that must fail, answered as the typed error so each test can name the code it expects. */
async function expectFailure(call: Promise<unknown>): Promise<ExecutionTargetError> {
	const settled = await call.then(
		() => null as unknown,
		(caught: unknown) => caught,
	);
	expect(settled, "the transfer was expected to fail").toBeInstanceOf(ExecutionTargetError);
	return settled as ExecutionTargetError;
}

describe("sftp staging", () => {
	it("stages beside the destination, so the rename stays inside one filesystem", () => {
		const stage = sftpStagePath("/srv/app/docs/report.pdf", "abc123");
		expect(stage).toBe(`/srv/app/docs/${TEMP_PREFIX}abc123`);
	});

	it("does not produce a double slash at the root of the filesystem", () => {
		expect(sftpStagePath("/notes.md", "t1")).toBe(`/${TEMP_PREFIX}t1`);
	});

	it("carries no payload in the command that finishes the write", () => {
		const script = sftpPromoteScript(`/srv/app/${TEMP_PREFIX}t1`, FILE, 5);
		expect(script).not.toContain("base64");
		expect(script).toContain(`p='${FILE}'`);
		expect(script).toContain(`d='${WORKSPACE}'`);
	});

	it("checks what arrived before it renames anything into place", () => {
		const script = sftpPromoteScript(`/srv/app/${TEMP_PREFIX}t1`, FILE, 5);
		const existsAt = script.indexOf('[ -f "$t" ]');
		const sizeAt = script.indexOf('wc -c < "$t"');
		const renameAt = script.indexOf('mv -f "$t"');
		expect(existsAt).toBeGreaterThan(-1);
		expect(sizeAt).toBeGreaterThan(existsAt);
		expect(renameAt).toBeGreaterThan(sizeAt);
	});
});

describe("sftp mover writes from a file already on the phone", () => {
	/** The phone side of a chunked upload: one temp file holding exactly what the slices accumulated. */
	function phoneFile(contents: string): string {
		const dir = mkdtempSync(join(tmpdir(), "cline-upload-test-"));
		const path = join(dir, "upload-1");
		writeFileSync(path, contents);
		return path;
	}

	it("streams the file out and renames it into place in one command", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target);
		const shell = shellExec(target);

		const moved = await createSftpMover({ sftp, exec: shell.exec }).writeFromFile!(
			FILE,
			phoneFile("from the phone's disk"),
			21,
		);

		expect(moved).toEqual({ bytesWritten: 21 });
		expect(textOf(target.read(FILE))).toBe("from the phone's disk");
		// The temp is gone: the rename consumed it, exactly as a `write` leaves nothing behind.
		expect(target.list().filter((path) => path.includes(TEMP_PREFIX))).toEqual([]);
		expect(shell.commands).toHaveLength(1);
	});

	it("refuses when the build has no writeFile op, rather than paging the file through memory", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target, { noWriteFile: true });
		const shell = shellExec(target);

		const error = await expectFailure(
			createSftpMover({ sftp, exec: shell.exec }).writeFromFile!(FILE, phoneFile("x"), 1),
		);

		expect(error.code).toBe("unsupported");
		expect(error.message).toContain("cannot stream a file");
	});

	it("will not rename a payload the stream cut short, even when it reports the full count", async () => {
		const target = new FakeTarget();
		// Answers the byte count it was told while staging fewer: exactly what a dropped stream looks like.
		const sftp: SftpBridge = {
			async read() {
				throw new SftpError("not_found", "unused");
			},
			async write() {
				throw new SftpError("not_found", "unused");
			},
			async writeFile(stagePath) {
				target.write(stagePath, bytesOf("half"));
				return { bytesWritten: 12 };
			},
		};
		const shell = shellExec(target);

		const error = await expectFailure(
			createSftpMover({ sftp, exec: shell.exec }).writeFromFile!(FILE, phoneFile("twelve bytes"), 12),
		);

		expect(error.code).toBe("failed");
		// The promote script's own size guard caught the short stage — the destination was never touched and
		// nothing litters beside it.
		expect(target.read(FILE)).toBeUndefined();
		expect(target.list().filter((path) => path.includes(TEMP_PREFIX))).toEqual([]);
	});
});

describe("sftp mover writes", () => {
	it("stages the payload on the server, then renames it into place in one command", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target);
		const shell = shellExec(target);

		const moved = await createSftpMover({ sftp, exec: shell.exec }).write(FILE, bytesOf("new body"));

		expect(moved).toEqual({ bytesWritten: 8 });
		expect(textOf(target.read(FILE))).toBe("new body");
		// The temp is gone: the rename consumed it, so nothing litters the project.
		expect(target.list().filter((path) => path.includes(TEMP_PREFIX))).toEqual([]);
		expect(shell.commands).toHaveLength(1);
	});

	it("keeps the mode of the file it replaced", async () => {
		const target = new FakeTarget();
		target.write(FILE, "old");
		target.chmod(FILE, "755");
		const sftp = fakeSftp(target);
		const shell = shellExec(target);

		await createSftpMover({ sftp, exec: shell.exec }).write(FILE, bytesOf("#!/bin/sh"));

		expect(target.modeOf(FILE)).toBe("755");
	});

	it("refuses when the file is not the one that was read, and touches nothing", async () => {
		const target = new FakeTarget();
		target.write(FILE, "edited by somebody else");
		const sftp = fakeSftp(target);
		const shell = shellExec(target);

		const attempt = createSftpMover({ sftp, exec: shell.exec }).write(
			FILE,
			bytesOf("my version"),
			{ sizeBytes: 3, modifiedAtSec: 1700000000 },
		);

		await expect(attempt).rejects.toBeInstanceOf(ExecutionTargetError);
		await expect(attempt).rejects.toMatchObject({ code: "changed_on_target" });
		expect(textOf(target.read(FILE))).toBe("edited by somebody else");
		// The staged payload is removed rather than left beside a file the caller has to explain.
		expect(target.list().filter((path) => path.includes(TEMP_PREFIX))).toEqual([]);
	});

	it("will not rename a payload the server cut short, even when it reports the full count", async () => {
		const target = new FakeTarget();
		target.write(FILE, "original");
		// Answers the byte count that was asked for while writing fewer: exactly what a dropped upload looks like.
		const sftp: SftpBridge = {
			async read() {
				throw new SftpError("not_found", "unused");
			},
			async write(path) {
				target.write(path, bytesOf("half"));
				return { bytesWritten: 12 };
			},
		};
		const shell = shellExec(target);

		const attempt = createSftpMover({ sftp, exec: shell.exec }).write(FILE, bytesOf("twelve bytes"));

		await expect(attempt).rejects.toMatchObject({ code: "failed" });
		expect(textOf(target.read(FILE))).toBe("original");
		expect(target.list().filter((path) => path.includes(TEMP_PREFIX))).toEqual([]);
	});

	it("says so when the server took fewer bytes than it was told to", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target, { truncateTo: 4 });
		const shell = shellExec(target);

		const error = await expectFailure(createSftpMover({ sftp, exec: shell.exec }).write(FILE, bytesOf("twelve bytes")));

		expect(error.code).toBe("failed");
		expect(error.message).toContain("of 12");
		// The destination was never touched; the only command is the one that clears the half-written stage.
		expect(target.read(FILE)).toBeUndefined();
		expect(shell.commands).toHaveLength(1);
		expect(shell.commands[0]).toMatch(/^rm -f /);
	});

	it("clears the staged upload when the finishing command cannot run", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target);
		let first = true;
		const exec = async (request: { command: string }): Promise<ExecResult> => {
			if (first) {
				first = false;
				throw new Error("ssh session dropped");
			}
			const run = target.run(request.command, WORKSPACE);
			return { stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode, truncated: false, durationMs: 1 };
		};

		await expect(createSftpMover({ sftp, exec }).write(FILE, bytesOf("body"))).rejects.toBeInstanceOf(ExecutionTargetError);

		expect(target.list().filter((path) => path.includes(TEMP_PREFIX))).toEqual([]);
	});

	it("names the sftp subsystem when the server refused the channel", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target, { failWriteWith: new SftpError("channel_unavailable", "subsystem request failed") });
		const shell = shellExec(target);

		const error = await expectFailure(createSftpMover({ sftp, exec: shell.exec }).write(FILE, bytesOf("body")));

		expect(error.code).toBe("channel_unavailable");
		expect(error.message).toContain("sftp subsystem");
	});
});

describe("sftp mover reads", () => {
	it("brings a file back byte for byte in one call", async () => {
		const target = new FakeTarget();
		target.write(FILE, "a whole file of notes");
		const sftp = fakeSftp(target);

		const bytes = await createSftpMover({ sftp, exec: shellExec(target).exec }).readBytes(FILE, 1024);

		expect(textOf(bytes ?? undefined)).toBe("a whole file of notes");
		expect(sftp.reads).toEqual([FILE]);
	});

	it("decodes text the way a reader expects it", async () => {
		const target = new FakeTarget();
		target.write(FILE, "héllo wörld ✅");
		const sftp = fakeSftp(target);

		const text = await createSftpMover({ sftp, exec: shellExec(target).exec }).readText(FILE, 1024);

		expect(text).toBe("héllo wörld ✅");
	});

	it("refuses a file over the limit before pulling anything across", async () => {
		const target = new FakeTarget();
		target.write(FILE, "far too big for this read");
		const sftp = fakeSftp(target);

		const error = await expectFailure(createSftpMover({ sftp, exec: shellExec(target).exec }).readBytes(FILE, 8));

		expect(error.code).toBe("too_large");
		expect(error.message).toContain("larger than the read limit");
	});

	it("turns a missing file into the same code the chunked path uses", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target);

		const error = await expectFailure(createSftpMover({ sftp, exec: shellExec(target).exec }).readBytes(`${WORKSPACE}/absent.md`, 1024));

		expect(error.code).toBe("not_found");
	});

	it("reports an answer with no bytes in it as a failure, not as an empty file", async () => {
		const target = new FakeTarget();
		const sftp: SftpBridge = {
			async read() {
				return { dataBase64: "", sizeBytes: 12 };
			},
			async write() {
				return { bytesWritten: 0 };
			},
		};

		const error = await expectFailure(createSftpMover({ sftp, exec: shellExec(target).exec }).readBytes(FILE, 1024));

		expect(error.code).toBe("failed");
	});
});

describe("sftp failure messages", () => {
	it("maps an unknown code onto the generic one without losing the action", () => {
		const error = sftpFailure("something_new", "Reading /srv/app/x");
		expect(error.code).toBe("failed");
		expect(error.message).toContain("Reading /srv/app/x");
	});

	it("keeps a detail a person can act on", () => {
		expect(sftpFailure("timeout", "Writing /srv/app/x", "after 120000ms").message).toContain("took too long");
	});

	it("has its own words for a payload the app could not hold", () => {
		// Kotlin answers `payload_too_large` when turning bytes into base64 exhausts the heap on a write, which is not the
		// same advice as "the file is larger than the read limit": nothing about the server or the file is wrong.
		const error = sftpFailure("payload_too_large", "Writing /srv/app/big.bin");
		expect(error.code).toBe("payload_too_large");
		expect(error.message).toContain("too big for the app to hold in memory");
	});

	it("says a workspace has no route, not that the build is old", () => {
		// `unsupported` now comes from two places — a Termux workspace with no ssh session of ours, and a client closed
		// before its transfer ran — and neither means "reinstall the app".
		expect(sftpFailure("unsupported", "Reading /srv/app/x").message).toContain("no sftp route attached");
	});

	it("has a message for every code the Kotlin side can send", () => {
		// The trap this pins: a code missing from the map degrades to `failed`, so a precise refusal reaches the user as
		// "the transfer did not finish cleanly". Nothing typechecks Kotlin against that map, so read the codes out of its
		// source — the same way `boot-host-options.test.ts` reads the names across the same seam.
		const here = dirname(fileURLToPath(import.meta.url));
		const kotlinDir = join(here, "../../app/src/main/kotlin/ai/cline/host");
		const sent = new Set<string>();
		for (const file of ["CommandClient.kt", "NativeSsh.kt", "TermuxRunCommandClient.kt"]) {
			const source = readFileSync(join(kotlinDir, file), "utf8");
			for (const match of source.matchAll(/(?:sftpErrorJson|SftpFailure)\(\s*"([a-z_]+)"/g)) {
				if (match[1]) {
					sent.add(match[1]);
				}
			}
			// A classifier returns its codes as `when` arms, so a code can reach the wire without ever appearing in a
			// call. Read those bodies too, and add to this list whenever a new one appears.
			for (const classifierName of ["codeForSftpError", "abortCode"]) {
				const body = source.match(new RegExp(`fun ${classifierName}[\\s\\S]*?\\n\\t\\}`))?.[0];
				for (const match of body?.matchAll(/-> "([a-z_]+)"/g) ?? []) {
					if (match[1]) {
						sent.add(match[1]);
					}
				}
			}
		}
		expect(sent.size).toBeGreaterThanOrEqual(9);
		expect(sent.has("payload_too_large")).toBe(true);
		const unmapped = [...sent].filter((code) => sftpFailure(code, "the transfer").code !== code);
		expect(unmapped).toEqual([]);
	});
});

const profileFor = (
	kind: "termux" | "ssh" | "termux-proot",
	ssh?: { delivery?: "native" | "termux"; connectionId?: string },
	/** Only meaningful for `termux-proot`. Left out, the profile names no container and earns no bulk route. */
	prootDistro?: string,
) => ({
	id: "w1",
	name: "W",
	kind,
	workspaceRoot: WORKSPACE,
	...(ssh ? { ssh: { host: "build-box", ...ssh } } : {}),
	...(prootDistro === undefined ? {} : { prootDistro }),
	createdAtMs: 0,
	updatedAtMs: 0,
});

function loopbackBridge(): TransferBridge & { staged: string[] } {
	const staged: string[] = [];
	return {
		staged,
		stage(name) {
			staged.push(name);
			return { slot: "s1", url: "http://127.0.0.1:41555/s1", sizeBytes: 4 };
		},
		receive: () => ({ slot: "s1", url: "http://127.0.0.1:41555/s1", sizeBytes: 0 }),
		takeText: () => "",
		takeBase64: () => "",
		drop: () => {},
	};
}

describe("bulk route selection", () => {
	it("serves Termux and a distro over loopback slots", async () => {
		const bridge = loopbackBridge();
		// The fake shell has no curl, and `transfer.test.ts` already covers those scripts command for command. What this
		// test is about is which route a profile gets, and that it stages its payload with the app rather than inlining it.
		const exec = async (): Promise<ExecResult> => ({
			stdout: "CLINE_META\twritten=4\n",
			stderr: "",
			exitCode: 0,
			truncated: false,
			durationMs: 1,
		});

		// Both kinds that can dial the phone. The title has always claimed the distro, and only Termux was ever pinned.
		for (const profile of [profileFor("termux"), profileFor("termux-proot", undefined, "alpine")]) {
			const mover = createBulkMover({ profile, transfer: bridge, rawExec: exec });

			expect(mover, `a ${profile.kind} workspace got no bulk route`).not.toBeNull();
			expect(describeBulkRoute(profile, mover)).toContain("loopback");
			await mover?.write(FILE, bytesOf("body"));
		}
		expect(bridge.staged).toHaveLength(2);
	});

	it("moves a distro's bytes into its container rootfs rather than the guest path", async () => {
		const bridge = loopbackBridge();
		const commands: string[] = [];
		const exec = async (request: { command: string }): Promise<ExecResult> => {
			commands.push(request.command);
			return { stdout: "CLINE_META\twritten=4\n", stderr: "", exitCode: 0, truncated: false, durationMs: 1 };
		};
		const profile = profileFor("termux-proot", undefined, "alpine");

		const mover = createBulkMover({ profile, transfer: bridge, rawExec: exec });

		await mover?.write(FILE, bytesOf("body"));
		// The script runs on bare Termux and never enters the guest, so the only path it can be handed is the container's
		// own location on the phone. A guest path names a directory nothing but the guest imagines exists.
		expect(commands.join("\n")).toContain(`${PROOT_CONTAINERS_DIR}/alpine/rootfs${FILE}`);
	});

	it("says why a distro workspace that names no usable distro has no bulk route", () => {
		const messages: string[] = [];
		// Without a distro name there is no container path to fetch into, so this workspace chunks. That used to be
		// silent, which is indistinguishable from a build carrying no slot server at all.
		const profile = profileFor("termux-proot");

		const mover = createBulkMover({
			profile,
			transfer: loopbackBridge(),
			rawExec: async (): Promise<ExecResult> => ({
				stdout: "",
				stderr: "",
				exitCode: 0,
				truncated: false,
				durationMs: 1,
			}),
			log: (message) => messages.push(message),
		});

		expect(mover).toBeNull();
		expect(messages.join(" ")).toContain("chunk");
	});

	it("serves a remote workspace on the app's own connection over sftp", async () => {
		const target = new FakeTarget();
		const sftp = fakeSftp(target);
		const shell = shellExec(target);
		const profile = profileFor("ssh", { delivery: "native", connectionId: "conn-1" });

		const mover = createBulkMover({ profile, sftp, rawExec: shell.exec, targetExec: shell.exec });

		expect(describeBulkRoute(profile, mover)).toContain("sftp");
		await mover?.write(FILE, bytesOf("remote body"));
		expect(textOf(target.read(FILE))).toBe("remote body");
	});

	it("leaves an ssh workspace delivered by Termux's own ssh binary on the chunked path", () => {
		const target = new FakeTarget();
		const shell = shellExec(target);
		// The app holds no credential for this connection, so there is nothing to sftp with — and building a mover that
		// would throw instead of chunking is how a working workspace becomes a broken one.
		const profile = profileFor("ssh", { delivery: "termux" });

		expect(createBulkMover({ profile, sftp: fakeSftp(target), rawExec: shell.exec, targetExec: shell.exec })).toBeNull();
	});

	it("says why an ssh workspace with native delivery still has no bulk route", () => {
		const messages: string[] = [];
		const target = new FakeTarget();
		const shell = shellExec(target);
		const profile = profileFor("ssh", { delivery: "native", connectionId: "conn-1" });

		const mover = createBulkMover({ profile, rawExec: shell.exec, targetExec: shell.exec, log: (m) => messages.push(m) });

		expect(mover).toBeNull();
		expect(messages.join(" ")).toContain("sftp");
	});
});
