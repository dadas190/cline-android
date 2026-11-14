/**
 * Tests for the ICU fallback that ships inside `app/src/main/assets/host/boot.js`.
 *
 * Javet's Android Node build has no ICU, so a Unicode property escape (`\p{L}`) is a *parse* error rather
 * than a degraded match, and boot.js wraps the global RegExp to expand such patterns when V8 refuses them.
 * That code lives in a raw asset — nothing typechecks it and the bundler never sees it — so these tests load
 * the shipped file and exercise the block directly. Three real bugs were found this way (the property name
 * slice including its `{`, ranges emitted outside `[...]` where they mean literal text, and an in-class
 * complement silently losing its negation).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface IcuFallback {
	expandUnicodeProperties(pattern: string, flags: string): string | null;
	patchedRegExp(pattern: string, flags?: string): RegExp;
	NativeRegExp: RegExpConstructor;
}

function loadIcuBlock(): IcuFallback {
	const asset = join(
		dirname(fileURLToPath(import.meta.url)),
		"../../app/src/main/assets/host/boot.js",
	);
	const source = readFileSync(asset, "utf8");
	const start = source.indexOf("const UNICODE_PROPERTY_RANGES");
	const endMarker = "globalThis.RegExp = patchedRegExp;";
	const end = source.indexOf(endMarker);
	if (start < 0 || end < 0) {
		throw new Error("boot.js no longer contains the ICU block these tests cover — update both");
	}
	const block = source.slice(start, end + endMarker.length);
	const logs: string[] = [];
	// The block is written against `native` (the Javet bridge) and `globalThis`; supplying both keeps the
	// test exercising shipped text rather than a copy that can drift.
	const build = new Function("native", "globalThis", `${block}\nreturn { expandUnicodeProperties, patchedRegExp, NativeRegExp };`);
	const api = build(
		{ log: (_level: string, message: string) => logs.push(message) },
		{ RegExp },
	) as IcuFallback;
	return api;
}

const icu = loadIcuBlock();

/** Positive cases: expansion must succeed, so a `null` here is a test failure, not a branch. */
function expand(pattern: string, flags: string): string {
	const expanded = icu.expandUnicodeProperties(pattern, flags);
	if (expanded === null) {
		throw new Error(`expected ${pattern} to expand`);
	}
	return expanded;
}

describe("expanding properties inside a character class", () => {
	test("matches letters and digits the pattern asked for", () => {
		expect(new RegExp(expand(String.raw`^[\p{L}\p{N}]+$`, "u"), "u").test("café1")).toBe(true);
	});

	test("still rejects what is not a letter or digit", () => {
		expect(new RegExp(expand(String.raw`^[\p{L}\p{N}]+$`, "u"), "u").test("--")).toBe(false);
	});
});

describe("expanding properties outside a character class", () => {
	test("produces a group of a class, not bare ranges", () => {
		const expanded = expand(String.raw`^\p{L}+$`, "u");
		// `\u0041-\u005A` outside brackets is the literal text "A-Z"; it has to be `[...]`.
		expect(expanded).toContain("(?:[");
		expect(new RegExp(expanded, "u").test("Ωmega")).toBe(true);
	});

	test("turns a negation into a negated class", () => {
		const expanded = expand(String.raw`\P{N}+`, "u");
		expect(expanded).toContain("[^");
		expect(new RegExp(expanded, "u").test("abc")).toBe(true);
	});

	test("accepts the long-form property name", () => {
		expect(expand(String.raw`\p{General_Category=L}+`, "u")).toContain("(?:[");
	});
});

describe("refusing to guess", () => {
	test("an unknown property is left for the caller to fail on", () => {
		expect(icu.expandUnicodeProperties(String.raw`\p{Bidi_Control}`, "u")).toBeNull();
	});

	test("a complement inside a class cannot be expressed and must not silently widen", () => {
		expect(icu.expandUnicodeProperties(String.raw`^[\P{L}]+$`, "u")).toBeNull();
	});

	test("astral escapes need the u flag; without it they would mean something else", () => {
		expect(icu.expandUnicodeProperties(String.raw`^\p{Extended_Pictographic}+$`, "")).toBeNull();
		expect(new RegExp(expand(String.raw`^\p{Extended_Pictographic}+$`, "u"), "u").test("\u{1F600}")).toBe(true);
	});
});

describe("the patched constructor", () => {
	test("builds ordinary patterns and returns real RegExp instances", () => {
		expect(icu.patchedRegExp("a+", "i").test("AA")).toBe(true);
		expect(icu.patchedRegExp("a") instanceof icu.NativeRegExp).toBe(true);
	});

	test("keeps the prototype so instanceof checks elsewhere still hold", () => {
		expect(icu.patchedRegExp.prototype).toBe(icu.NativeRegExp.prototype);
	});

	test("does not swallow a genuinely invalid pattern", () => {
		expect(() => icu.patchedRegExp("(unclosed")).toThrow(SyntaxError);
	});
});
