/**
 * Drift guard for the SDK-tool → `ClineSayTool` mapping, which exists twice and has already drifted once.
 *
 * The desktop's copy is `sdkToolToClineSayTool` in `apps/vscode/src/sdk/message-translator.ts`; this host's is
 * `rawToolRowPayload` in `src/agent/tool-row.ts`. It cannot be shared: `@cline/*` packages are external in the host
 * bundle (requiring them would fail on device while passing every unit test), so the mapping is a port — and a port
 * needs a fence.
 *
 * What breaks when it drifts is silent and user-visible: `ChatRow.tsx` picks its header *and* the field it prints per
 * kind, and renders nothing at all for an unknown one. That is what happened when `search_codebase`, `write_to_file`,
 * `fetch_web_content` and `apply_patch` had no case here — a search came up as "Cline wants to edit this file:" over an
 * empty line, on an approval card the user was supposed to decide from.
 *
 * So: every tool the desktop maps must be mapped here, to a kind the desktop's own branch produces; and every name
 * accepted here must be one the desktop knows, or a deliberate spelling of it listed below with its reason.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolRowPayload } from "../src/agent/tool-row";

const here = dirname(fileURLToPath(import.meta.url));
const TRANSLATOR = join(here, "../../../apps/vscode/src/sdk/message-translator.ts");
const TOOL_ROW = join(here, "../src/agent/tool-row.ts");

/**
 * Spellings this host accepts that the desktop's switch does not name. Each exists because a model writes it; if one
 * stops being emitted, delete the case and this line together.
 */
const DELIBERATE_EXTRA_SPELLINGS: Record<string, string> = {
	write_file: "Older models emit `write_file`; the SDK's name is `write_to_file`.",
	create_file: "Same reason, on the create side.",
};

/**
 * An input rich enough that whichever field a mapping reads, it finds something. The assertion is about which *kind*
 * each side chooses, so the values only have to be present and distinct.
 */
const CANONICAL_INPUT = {
	path: "src/a.ts",
	content: "body",
	new_text: "new",
	old_text: "old",
	patch: "*** Begin Patch\n*** End Patch",
	diff: "*** Begin Patch\n*** End Patch",
	regex: "needle",
	queries: ["needle"],
	file_pattern: "*.ts",
	url: "https://example.com",
	query: "what is this",
	skill_name: "pdf",
	commands: ["ls"],
	command: "ls",
	recursive: false,
};

function readSource(path: string, label: string): string {
	if (!existsSync(path)) {
		throw new Error(`Missing ${path} — ${label} moved, and this guard must follow.`);
	}
	return readFileSync(path, "utf8");
}

/** The body of a function, by brace matching from its declaration. Braces inside template literals balance, which is all this needs. */
function functionBody(source: string, name: string, label: string): string {
	// Matched as a declaration at the start of a line, not as a substring: both files name these functions in prose
	// above them, and `indexOf` would happily find the sentence and brace-match from there.
	const declaration = new RegExp(`^\\s*(?:export\\s+)?function\\s+${name}\\s*\\(`, "m");
	const match = declaration.exec(source);
	if (!match) {
		throw new Error(`Could not find "function ${name}(" in ${label} — it was renamed or removed.`);
	}
	const open = source.indexOf("{", source.indexOf(")", match.index));
	if (open === -1) {
		throw new Error(`"function ${name}(" in ${label} has no body — its declaration is not what this parser expects.`);
	}
	let depth = 0;
	for (let index = open; index < source.length; index++) {
		const char = source[index];
		if (char === "{") {
			depth++;
		} else if (char === "}") {
			depth--;
			if (depth === 0) {
				return source.slice(open, index);
			}
		}
	}
	throw new Error(`Unbalanced braces after "function ${name}(" in ${label}.`);
}

/** Each `case "<name>":` in a switch body, mapped to the text of its branch (up to the next case or default). */
function caseGroups(body: string): Map<string, string> {
	// Both files indent with tabs, so the pattern allows leading whitespace before `case`/`default`.
	const pattern = /\n\s*case "([^"]+)":/g;
	const found: { name: string; labelStart: number; bodyStart: number }[] = [];
	for (let match = pattern.exec(body); match; match = pattern.exec(body)) {
		const at = match.index ?? 0;
		// `labelStart` is the line break before the label, so one branch ends exactly where the next begins;
		// `bodyStart` skips past this label itself, which is what makes a fall-through read as empty.
		found.push({ name: match[1] as string, labelStart: at, bodyStart: at + match[0].length });
	}
	const defaultAt = body.search(/\n\s*default:/);
	const slices = found.map((entry, index) => {
		const end = found[index + 1]?.labelStart ?? (defaultAt > entry.labelStart ? defaultAt : body.length);
		return body.slice(entry.bodyStart, Math.max(end, entry.bodyStart));
	});
	// A fall-through label (`case "a": case "b": { … }`) has no text of its own — its branch is the next one's. Walk
	// backwards so a chain of them all resolve to the branch that finally runs.
	const groups = new Map<string, string>();
	for (let index = found.length - 1; index >= 0; index--) {
		const label = found[index]?.name as string;
		const own = slices[index] ?? "";
		groups.set(label, own.trim().length > 0 ? own : (groups.get(found[index + 1]?.name as string) ?? own));
	}
	return groups;
}

const desktopGroups = caseGroups(
	functionBody(readSource(TRANSLATOR, "the desktop translator"), "sdkToolToClineSayTool", "message-translator.ts"),
);
const androidGroups = caseGroups(
	functionBody(readSource(TOOL_ROW, "this host's tool rows"), "rawToolRowPayload", "tool-row.ts"),
);

describe("SDK tool mapping parity with the desktop translator", () => {
	it("found both switches — a parse failure must not read as agreement", () => {
		expect(desktopGroups.size).toBeGreaterThan(10);
		expect(androidGroups.size).toBeGreaterThan(10);
		// Fall-through labels resolve to the branch that runs, or every alias below would compare against nothing.
		expect(desktopGroups.get("read_files")).toContain(`"readFile"`);
		expect(androidGroups.get("read_files")).toContain(`"readFile"`);
	});

	it("maps every tool the desktop maps", () => {
		const missing = [...desktopGroups.keys()].filter((name) => !androidGroups.has(name));
		expect(missing, `tool-row.ts has no case for: ${missing.join(", ")}`).toEqual([]);
	});

	it("maps each one to a kind the desktop's own branch produces", () => {
		const mismatches: string[] = [];
		for (const [name, desktopGroup] of desktopGroups) {
			const androidGroup = androidGroups.get(name);
			if (androidGroup === undefined) {
				continue; // Covered by the case above; do not report it twice.
			}
			const kind = String(toolRowPayload(name, CANONICAL_INPUT).tool ?? "");
			// A ternary branch (`recursive ? "listFilesRecursive" : "listFilesTopLevel"`) mentions both, so this asks
			// only that the desktop can produce what we chose — not that it chooses it under the same condition.
			const recognised = androidGroup.includes(`"${kind}"`) && desktopGroup.includes(`"${kind}"`);
			if (!recognised) {
				mismatches.push(`${name} → ${kind}`);
			}
		}
		expect(mismatches, `kinds the desktop never emits for that tool: ${mismatches.join(", ")}`).toEqual([]);
	});

	it("accepts no spelling the desktop does not know, beyond the documented aliases", () => {
		const undocumented = [...androidGroups.keys()].filter(
			(name) => !desktopGroups.has(name) && !DELIBERATE_EXTRA_SPELLINGS[name],
		);
		expect(undocumented, `undocumented tool names in tool-row.ts: ${undocumented.join(", ")}`).toEqual([]);
	});

	it("keeps the documented aliases earning their place", () => {
		const stale = Object.keys(DELIBERATE_EXTRA_SPELLINGS).filter((name) => !androidGroups.has(name));
		expect(stale, `aliases with no case behind them: ${stale.join(", ")}`).toEqual([]);
	});

	it("leaves shell tools to the command row on both sides", () => {
		// The desktop's own header says `run_commands`/`execute_command` are `say: "command"`, never a `ClineSayTool`.
		// If it grows a case for them, this host's `isCommandTool` path needs re-reading.
		for (const name of ["run_commands", "execute_command"]) {
			expect(desktopGroups.has(name), `${name} should not be a ClineSayTool on the desktop`).toBe(false);
		}
	});
});
