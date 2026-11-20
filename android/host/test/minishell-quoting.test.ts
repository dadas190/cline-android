/**
 * The three quoting behaviours the write guards depend on, pinned against the fake shell.
 *
 * These regressed silently once: the fake paired a `"` inside `"$(stat -c %Y "$f")"` with the one that opened the word,
 * and hoisted `< "$p"` out of the substitution it belonged to. Both made a guard script *run* and answer "the file
 * changed", so a correct POSIX script looked like a broken writer and no test failed until the guards were wired up.
 * A shell fake that mis-parses is worse than one that errors, which is why this file exists.
 */

import { describe, expect, it } from "bun:test";
import { shq } from "../src/exec/shell";
import { preconditionLines } from "../src/exec/transfer";
import { FakeTarget } from "./support/minishell";

const WORKSPACE = "/home/claude/projects/app";
const FILE = `${WORKSPACE}/notes.md`;

function targetWith(content: string): FakeTarget {
	const target = new FakeTarget();
	target.write(FILE, content);
	return target;
}

describe("the fake shell's quoting", () => {
	it("keeps a redirect inside $( … ) with the command that wrote it", () => {
		const target = targetWith("hello there");

		const result = target.run(`p=${shq(FILE)}\necho N=$(wc -c < "$p" 2>/dev/null | tr -d '[:space:]')`, WORKSPACE);

		expect(result.stderr).toBe("");
		expect(result.stdout.trim()).toBe("N=11");
	});

	it("does not let a quote inside a double-quoted substitution end the word, or its pipe", () => {
		const target = targetWith("hello there");

		const result = target.run(
			`p=${shq(FILE)}\n[ "$(stat -c %Y "$p" 2>/dev/null | tr -d '[:space:]')" = "1700000000" ] && echo YES || echo NO`,
			WORKSPACE,
		);

		expect(result.stderr).toBe("");
		expect(result.stdout.trim()).toBe("YES");
	});

	it("survives an apostrophe in a path, the way shq writes one", () => {
		const target = new FakeTarget();
		const awkward = `${WORKSPACE}/it's a trap.txt`;
		target.write(awkward, "quoted\n");

		const result = target.run(
			`p=${shq(awkward)}\n[ "$(wc -c < "$p" 2>/dev/null | tr -d '[:space:]')" = "7" ] && echo YES || echo NO`,
			WORKSPACE,
		);

		expect(result.stderr).toBe("");
		expect(result.stdout.trim()).toBe("YES");
	});
});

describe("write guards against the fake shell", () => {
	it("says nothing when the file is still the one the caller read", () => {
		const target = targetWith("hello there");

		const result = target.run(
			[`p=${shq(FILE)}`, ...preconditionLines({ varName: "$p" }, { sizeBytes: 11, modifiedAtSec: 1700000000 }), `echo PASSED`].join("\n"),
			WORKSPACE,
		);

		expect(result.stdout).toBe("PASSED\n");
	});

	it("refuses when the size moved, which is what protects a concurrent edit", () => {
		const target = targetWith("hello there");

		const result = target.run(
			[`p=${shq(FILE)}`, ...preconditionLines({ varName: "$p" }, { sizeBytes: 999 }), `echo SHOULD_NOT_PRINT`].join("\n"),
			WORKSPACE,
		);

		expect(result.stdout).toBe("CLINE_ERR\tchanged_on_target\n");
	});
});
