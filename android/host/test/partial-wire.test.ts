/**
 * The partial stream's row encoding, and the proto enum names it depends on.
 *
 * `agent/partial-wire.ts` exists because `UiService/subscribeToPartialMessage` is typed as a stream of proto
 * `ClineMessage` and the standalone page decodes each frame with the generated decoder: an app-shaped row arrives at
 * ChatRow with no `say`, and its default branch renders streamed reasoning as ordinary reply text. Nothing typechecks
 * that pair — this host bundle cannot import the page's generated code, and CI installs only `android/host`'s own
 * dependencies for these tests — so the enum names are checked against `ui.proto` as text instead. If a name here stops
 * existing there, the mapping is wrong in exactly the silent way that produced the bug.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HostClineMessage } from "../src/agent/display-mapping";
import { ASK_ON_WIRE, partialMessageWire, SAY_ON_WIRE } from "../src/agent/partial-wire";

const here = dirname(fileURLToPath(import.meta.url));
const UI_PROTO = join(here, "../../../apps/vscode/proto/cline/ui.proto");

/** Member names of one `enum <name> { ... }` block in the proto source. */
function enumMembers(enumName: string): string[] {
	if (!existsSync(UI_PROTO)) {
		throw new Error(`Missing ${UI_PROTO} — the proto moved and this guard needs to follow.`);
	}
	const block = new RegExp(`enum\\s+${enumName}\\s*\\{([^}]*)\\}`).exec(readFileSync(UI_PROTO, "utf8"));
	if (!block) {
		throw new Error(`Could not find enum ${enumName} in ui.proto — its shape changed.`);
	}
	return [...(block[1] ?? "").matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*-?\d+\s*;/gm)].map((match) => match[1] ?? "");
}

const row = (overrides: Partial<HostClineMessage>): HostClineMessage => ({
	ts: 100,
	type: "say",
	text: "hello",
	partial: true,
	seq: 7,
	epoch: 3,
	...overrides,
});

describe("partialMessageWire", () => {
	it("names the kind in proto JSON so a reasoning row stays a thinking block", () => {
		expect(partialMessageWire(row({ say: "reasoning", text: "counting" }))).toEqual({
			ts: 100,
			type: "SAY",
			say: "REASONING",
			text: "counting",
			partial: true,
			seq: 7,
			epoch: 3,
		});
	});

	it("keeps the fence fields, without which the page drops the frame as stale", () => {
		const frame = partialMessageWire(row({ say: "text" }));
		expect(frame.seq).toBe(7);
		expect(frame.epoch).toBe(3);
	});

	it("omits an unstamped fence rather than sending zero", () => {
		// `epoch: 0` reads as "unstamped" on the page only inside a snapshot; a partial frame carrying one would be
		// compared against the replica's epoch and dropped. Undefined keeps it out of the payload entirely.
		const frame = partialMessageWire({ ts: 1, type: "say", say: "text", text: "x" });
		expect("seq" in frame).toBe(false);
		expect("epoch" in frame).toBe(false);
	});

	it("maps an ask row onto the ask field, never the say one", () => {
		expect(partialMessageWire(row({ type: "ask", ask: "command" }))).toEqual({
			ts: 100,
			type: "ASK",
			ask: "COMMAND",
			text: "hello",
			partial: true,
			seq: 7,
			epoch: 3,
		});
	});

	it("passes a kind it does not know through rather than guessing one", () => {
		// The page will not name it either, so the row renders as plain text — the same outcome as before this module
		// existed. Silently relabelling it (say: "TEXT") would put words in a row that are not its own.
		expect(partialMessageWire(row({ say: "brand_new_kind" })).say).toBe("brand_new_kind");
	});
});

describe("the wire tables against ui.proto", () => {
	it("uses only enum members the proto actually declares", () => {
		const sayMembers = enumMembers("ClineSay");
		const askMembers = enumMembers("ClineAsk");
		expect(sayMembers.length).toBeGreaterThan(0);

		for (const [appValue, wireName] of Object.entries(SAY_ON_WIRE)) {
			expect(sayMembers, `ClineSay.${wireName} (host say "${appValue}")`).toContain(wireName);
		}
		for (const [appValue, wireName] of Object.entries(ASK_ON_WIRE)) {
			expect(askMembers, `ClineAsk.${wireName} (host ask "${appValue}")`).toContain(wireName);
		}
	});

	it("never sends the app spelling, which is what the decoder cannot read", () => {
		for (const [appValue, wireName] of Object.entries({ ...SAY_ON_WIRE, ...ASK_ON_WIRE })) {
			expect(wireName).toMatch(/^[A-Z][A-Z0-9_]*$/);
			expect(wireName === appValue).toBe(false);
		}
	});

	it("maps the two kinds this channel streams to distinct names", () => {
		// The reported bug in one line: both rows used to arrive indistinguishable, so thinking rendered as the answer.
		expect(SAY_ON_WIRE.text).toBe("TEXT");
		expect(SAY_ON_WIRE.reasoning).toBe("REASONING");
	});

	it("covers every say kind this host puts on a row", () => {
		// `tool` is passed positionally (`kindedRow(ts, type, "tool", …)` in tool-row.ts), so the literal scan below
		// cannot see it; every other kind appears as a `say: "…"` literal somewhere under src/.
		const covered = new Set(Object.keys(SAY_ON_WIRE));
		for (const name of readdirSync(join(here, "../src/agent"))) {
			if (!name.endsWith(".ts")) {
				continue;
			}
			for (const match of readFileSync(join(here, "../src/agent", name), "utf8").matchAll(/\bsay:\s*"([a-z_]+)"/g)) {
				const kind = match[1] ?? "";
				expect(covered, `say "${kind}" in ${name} has no proto name — add it to SAY_ON_WIRE`).toContain(kind);
			}
		}
		for (const kind of ["tool", "command"]) {
			expect(covered).toContain(kind);
		}
	});
});
