import { describe, expect, it } from "bun:test";
import type { ExecResult } from "../src/exec/types";
import {
	bulkDestination,
	bulkReadScript,
	bulkReadText,
	bulkWrite,
	bulkWriteFromFile,
	bulkWriteScript,
	sweepScript,
	TEMP_PREFIX,
	type TransferBridge,
	type TransferSlot,
} from "../src/exec/transfer";

const SLOT: TransferSlot = { slot: "abc123", url: "http://127.0.0.1:41555/abc123", sizeBytes: 5 };

function meta(fields: string): string {
	return `CLINE_META\t${fields}\n`;
}

function failure(code: string): string {
	return `CLINE_ERR\t${code}\n`;
}

function result(stdout: string): ExecResult {
	return { stdout, stderr: "", exitCode: 0, truncated: false, durationMs: 1 };
}

/** A bridge that hands out slots and holds whatever a fake target would have pushed. */
function fakeBridge(uploaded: { text?: string; base64?: string } = {}): TransferBridge & { dropped: string[]; staged: Array<{ name: string; bytes: number }> } {
	const dropped: string[] = [];
	const staged: Array<{ name: string; bytes: number }> = [];
	return {
		dropped,
		staged,
		stage(name, dataBase64) {
			staged.push({ name, bytes: dataBase64.length });
			return SLOT;
		},
		receive: () => SLOT,
		takeText: () => uploaded.text ?? null,
		takeBase64: () => uploaded.base64 ?? null,
		drop: (slot) => dropped.push(slot),
	};
}

/** A target that records the commands it is given and answers with a canned frame. */
function fakeTarget(stdout: string | ((command: string) => string)) {
	const commands: string[] = [];
	return {
		commands,
		async exec(request: { command: string }) {
			commands.push(request.command);
			return result(typeof stdout === "function" ? stdout(request.command) : stdout);
		},
	};
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("bulk transfer scripts", () => {
	it("writes a file in one command with no payload inside it", () => {
		const script = bulkWriteScript(SLOT, "/workspace/docs/report.pdf", 5);
		// The whole point: the bytes travel over loopback, so the command carries only a URL and a size.
		expect(script).not.toContain("base64");
		// One invocation (`curl -fsS …`) plus one existence probe (`command -v curl`).
		expect(script.match(/curl -fsS/g) ?? []).toHaveLength(1);
		expect(script.match(/command -v curl/g) ?? []).toHaveLength(1);
		expect(script).toContain(SLOT.url);
	});

	it("only creates the destination with a rename, after checking what arrived", () => {
		const script = bulkWriteScript(SLOT, "/workspace/docs/report.pdf", 5);
		const fetchAt = script.indexOf("-o \"$t\"");
		const sizeAt = script.indexOf('wc -c < "$t"');
		const renameAt = script.indexOf('mv -f "$t"');
		expect(fetchAt).toBeGreaterThan(-1);
		// A truncated body must never reach the real path, so both gates sit before the rename.
		expect(sizeAt).toBeGreaterThan(fetchAt);
		expect(renameAt).toBeGreaterThan(sizeAt);
		expect(script).toContain(`p='/workspace/docs/report.pdf'`);
		expect(script).toContain(`mv -f "$t" "$p"`);
	});
	it("carries the old mode onto the temp, so replacing a script does not strip its +x", () => {
		const script = bulkWriteScript(SLOT, "/workspace/build.sh", 5);
		const chmodAt = script.indexOf('chmod "$_m" "$t"');
		expect(chmodAt).toBeGreaterThan(script.indexOf('-o "$t"'));
		expect(chmodAt).toBeLessThan(script.indexOf('mv -f "$t"'));
	});

	it("refuses a file that changed since the caller read it, before any payload moves", () => {
		const script = bulkWriteScript(SLOT, "/workspace/a.txt", 5, { sizeBytes: 128, modifiedAtSec: 1700000000 });
		const guardAt = script.indexOf("changed_on_target");
		expect(guardAt).toBeGreaterThan(-1);
		expect(script.indexOf('= "128"')).toBeGreaterThan(-1);
		expect(script.indexOf('= "1700000000"')).toBeGreaterThan(-1);
		// Refusing after the fetch would be harmless but slow; refusing before it costs nothing.
		expect(guardAt).toBeLessThan(script.indexOf("curl -fsS"));
		// Nothing to compare against — a new file, or a caller that never read it — and no guard is emitted.
		expect(bulkWriteScript(SLOT, "/workspace/a.txt", 5)).not.toContain("changed_on_target");
	});



	it("puts its temp beside the destination so the rename stays atomic", () => {
		const script = bulkWriteScript(SLOT, "/workspace/docs/report.pdf", 5);
		expect(script).toContain(`t='/workspace/docs/${TEMP_PREFIX}abc123'`);
		// A root-level path has no directory to borrow; the temp must still land in `/`.
		expect(bulkWriteScript(SLOT, "/note.txt", 5)).toContain(`t='/${TEMP_PREFIX}abc123'`);
	});

	it("stops curl sending Expect: 100-continue, which a minimal server answers by hanging up", () => {
		expect(bulkWriteScript(SLOT, "/w/f", 1)).toContain("-H 'Expect:'");
		expect(bulkReadScript(SLOT, "/w/f", 10)).toContain("-H 'Expect:'");
		// A firewall app or work VPN can make loopback unreachable; three seconds says so without a long stall.
		expect(bulkWriteScript(SLOT, "/w/f", 1)).toContain("--connect-timeout 3");
	});

	it("reads a file by pushing it, and refuses an oversized one before any bytes move", () => {
		const script = bulkReadScript(SLOT, "/workspace/big.log", 4096);
		expect(script).toContain(`-T "$p" '${SLOT.url}'`);
		// The slot answers a PUT with a JSON body, and curl prints a response body on stdout. That lands ahead of this
		// script's own frame line, and `parseFrame` only recognises a frame at offset 0 — so the reply must be dropped.
		// (Found on device: every bulk read failed with "the transfer did not finish cleanly".)
		expect(script).toContain("-o /dev/null");
		const sizeAt = script.indexOf("wc -c");
		const uploadAt = script.indexOf("-T ");
		expect(sizeAt).toBeLessThan(uploadAt);
		expect(script).toContain("[ \"$n\" -le 4096 ]");
	});

	it("sweeps only its own temps, and only ones nothing is still writing", () => {
		const script = sweepScript("/workspace/docs");
		expect(script).toContain(`-name '${TEMP_PREFIX}*'`);
		expect(script).toContain("-mmin +30");
		expect(script).toContain("|| true");
	});

	it("maps a destination onto what the phone's shell can actually open", () => {
		const base = { createdAtMs: 0, updatedAtMs: 0 } as const;
		expect(bulkDestination({ ...base, id: "t", name: "T", kind: "termux", workspaceRoot: "/workspace" }, "/workspace/a.txt")).toBe("/workspace/a.txt");
		// A distro's bulk write happens in raw Termux, so the guest path becomes its location on that filesystem.
		expect(
			bulkDestination(
				{ ...base, id: "p", name: "P", kind: "termux-proot", workspaceRoot: "/root/project", prootDistro: "ubuntu" },
				"/root/project/a.txt",
			),
		).toBe("/data/data/com.termux/files/usr/var/lib/proot-distro/containers/ubuntu/rootfs/root/project/a.txt");
		// A remote machine cannot dial the phone, so there is no loopback answer for SSH.
		expect(
			bulkDestination({ ...base, id: "s", name: "S", kind: "ssh", workspaceRoot: "/srv/app", ssh: { host: "h" } }, "/srv/app/a.txt"),
		).toBeUndefined();
	});
});


describe("bulk transfer", () => {
	it("writes a file for the price of one command, and releases its slot afterwards", async () => {
		const bridge = fakeBridge();
		const bytes = bytesOf("hello");
		const target = fakeTarget(meta(`written=${bytes.byteLength}`));

		const written = await bulkWrite({ bridge, exec: target.exec }, "/workspace/uploads/hello.txt", "hello.txt", bytes);

		expect(written.bytesWritten).toBe(bytes.byteLength);
		expect(target.commands).toHaveLength(1);
		expect(bridge.staged).toEqual([{ name: "hello.txt", bytes: encodeLength(bytes) }]);
		expect(bridge.dropped).toEqual([SLOT.slot]);
	});

	it("releases the slot even when the target could not fetch it", async () => {
		const bridge = fakeBridge();
		const target = fakeTarget(failure("channel_unavailable"));

		let message = "";
		try {
			await bulkWrite({ bridge, exec: target.exec }, "/workspace/a.txt", "a.txt", bytesOf("x"));
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		// Loopback being blocked is a specific, fixable thing — the message has to say so rather than "write failed".
		expect(message).toContain("loopback");
		expect(bridge.dropped).toEqual([SLOT.slot]);
	});

	it("names curl when the shell has none, instead of blaming the network", async () => {
		const bridge = fakeBridge();
		const target = fakeTarget(failure("unsupported"));
		let message = "";
		try {
			await bulkWrite({ bridge, exec: target.exec }, "/workspace/a.txt", "a.txt", bytesOf("x"));
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("curl");
	});

	it("refuses a transfer whose size does not match what the target saw", async () => {
		const bridge = fakeBridge();
		// The rename already happened on the target's side of the frame; a short count is a corrupt file either way.
		const target = fakeTarget(meta("written=3"));
		let message = "";
		try {
			await bulkWrite({ bridge, exec: target.exec }, "/workspace/a.txt", "a.txt", bytesOf("hello"));
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("3 of 5 bytes");
		expect(bridge.dropped).toEqual([SLOT.slot]);
	});

	it("says plainly when this build has no transfer server to stage with", async () => {
		const bridge = { ...fakeBridge(), stage: () => null };
		const target = fakeTarget(meta("written=1"));
		let message = "";
		try {
			await bulkWrite({ bridge, exec: target.exec }, "/workspace/a.txt", "a.txt", bytesOf("x"));
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("transfer server");
		// Nothing was served, so there is no token to release and no command to have run.
		expect(bridge.dropped).toEqual([]);
		expect(target.commands).toHaveLength(0);
	});

	it("reads a file back as text in one round trip", async () => {
		const bridge = fakeBridge({ text: "the whole file, not a truncated head of it" });
		const target = fakeTarget(meta("sent=41"));

		const content = await bulkReadText({ bridge, exec: target.exec }, "/workspace/notes.md", 64 * 1024);

		expect(content).toBe("the whole file, not a truncated head of it");
		expect(target.commands).toHaveLength(1);
		expect(bridge.dropped).toEqual([SLOT.slot]);
	});

	it("reports an oversized or missing file through the same framed codes", async () => {
		const bridge = fakeBridge();
		const target = fakeTarget(failure("too_large"));
		let message = "";
		try {
			await bulkReadText({ bridge, exec: target.exec }, "/workspace/huge.bin", 1024);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("larger than the read limit");
	});

	it("does nothing when the app cannot open a receive slot", async () => {
		const bridge = { ...fakeBridge(), receive: () => null };
		const target = fakeTarget(meta("sent=1"));

		expect(await bulkReadText({ bridge, exec: target.exec }, "/workspace/a.txt", 1024)).toBeNull();
		expect(target.commands).toHaveLength(0);
	});
});

describe("bulkWriteFromFile", () => {
	/** The file leg is optional on the bridge type — this is the shape a build with the listener carries. */
	function bridgeServingFiles(onStage?: (name: string, filePath: string) => TransferSlot | null) {
		const staged: Array<{ name: string; filePath: string }> = [];
		const bridge = {
			...fakeBridge(),
			stageFile(name: string, filePath: string) {
				staged.push({ name, filePath });
				return onStage ? onStage(name, filePath) : SLOT;
			},
		};
		return { bridge, staged };
	}

	it("moves a file already on the phone in one command, carrying no payload in it", async () => {
		const { bridge, staged } = bridgeServingFiles();
		const target = fakeTarget(meta("written=123"));
		const phonePath = "/data/data/ai.cline.host/files/cline-attachments/upload-1";

		const written = await bulkWriteFromFile({ bridge, exec: target.exec }, "/workspace/uploads/big.bin", "big.bin", phonePath, 123);

		expect(written.bytesWritten).toBe(123);
		expect(staged).toEqual([{ name: "big.bin", filePath: phonePath }]);
		expect(target.commands).toHaveLength(1);
		// The command points curl at the slot and checks the size — the bytes themselves never cross it.
		expect(target.commands[0]).toContain(SLOT.url);
		expect(target.commands[0]).toContain("123");
		expect(bridge.dropped).toEqual([SLOT.slot]);
	});

	it("says plainly when this build cannot serve a file from disk", async () => {
		const bridge = fakeBridge();
		const target = fakeTarget(meta("written=1"));

		let message = "";
		try {
			await bulkWriteFromFile({ bridge, exec: target.exec }, "/workspace/a.bin", "a.bin", "/phone/a", 1);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("file transfer listener");
		// Nothing was served, so there is no token to release and no command to have run.
		expect(bridge.dropped).toEqual([]);
		expect(target.commands).toHaveLength(0);
	});

	it("refuses when the slot server would not stage the path", async () => {
		const { bridge } = bridgeServingFiles(() => null);
		const target = fakeTarget(meta("written=1"));

		let message = "";
		try {
			await bulkWriteFromFile({ bridge, exec: target.exec }, "/workspace/a.bin", "a.bin", "/phone/a", 1);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("transfer server");
		expect(target.commands).toHaveLength(0);
	});
});

/** The staged payload travels as base64 across the bridge, so its length is that encoding's, not the file's. */
function encodeLength(bytes: Uint8Array): number {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).length;
}
