/**
 * Every script the execution backend generates must *parse* under `sh`, not merely run under the fake target.
 *
 * The fake target interprets loosely, so a malformed clause group passes right through it and only fails on a device —
 * which is exactly what happened with the write guard `mkdir -p … || { …; exit 0; fi }`: dash answered
 * `Syntax error: "fi" unexpected (expecting "}")`, that line runs on the first chunk of every write, and so `editor`
 * failed for every file while the unit suite stayed green and the model quietly fell back to `printf`. Checking group
 * balance across all generated scripts is what keeps that class of typo from shipping again.
 */

import { describe, expect, it } from "bun:test";
import { FakeTarget } from "./support/minishell";
import { TEST_WORKSPACE, makeBackend } from "./support/harness";
import { findShellGroupErrors } from "./support/shell-syntax";

/** The scripts a working session actually sends: read, write (single and multi chunk), stat, list, search. */
async function generatedScripts(): Promise<Array<{ label: string; script: string }>> {
	const target = new FakeTarget();
	const seen: Array<{ label: string; script: string }> = [];
	const backend = makeBackend(target, {
		maxInputBytes: 4096,
		onCommand: (script) => seen.push({ label: `command ${seen.length + 1}`, script }),
	});
	const path = `${TEST_WORKSPACE}/src/index.ts`;

	await backend.exec({ command: "echo hi" });
	await backend.writeBytes(path, new TextEncoder().encode("line one\nline two\n"));
	await backend.stat(path);
	await backend.readBytes(path);
	await backend.readText(path);
	await backend.listDirectory(TEST_WORKSPACE);
	await backend.search("one", TEST_WORKSPACE);
	// Multi-chunk: the append path and the finalize script again, with a larger payload.
	await backend.writeBytes(`${TEST_WORKSPACE}/big.txt`, new TextEncoder().encode("abcdefghij".repeat(600)));

	return seen;
}

describe("generated shell scripts parse", () => {
	it("covers enough of the surface that this check is not vacuous", async () => {
		const scripts = await generatedScripts();
		expect(scripts.length).toBeGreaterThanOrEqual(10);
		expect(scripts.some((entry) => entry.script.includes("mkdir -p"))).toBe(true);
	});

	it("closes every clause group it opens", async () => {
		for (const { label, script } of await generatedScripts()) {
			expect({ label, errors: findShellGroupErrors(script) }).toEqual({ label, errors: [] });
		}
	});

	it("catches the write-guard typo that broke every file write on device", () => {
		const broken = `mkdir -p '/home/claude/projects/app' || { printf 'CLINE!error permission_denied=1\\n'; exit 0; fi }`;

		// Two complaints, and both are true: `fi` does not close a brace group, and the `}` that follows then closes
		// nothing. What matters is that the mismatch is named, because that is the line dash choked on.
		const errors = findShellGroupErrors(broken);
		expect(errors.length).toBeGreaterThanOrEqual(1);
		expect(errors.some((error) => /"fi" closes the group/.test(error))).toBe(true);
		expect(findShellGroupErrors(broken.replace("fi }", "}"))).toEqual([]);
	});

	it("reports a group left open and one closed twice", () => {
		expect(findShellGroupErrors(`cd /x || { printf a; exit 0`).length).toBe(1);
		expect(findShellGroupErrors(`printf a }\n`).length).toBe(1);
	});

	it("does not trip over quoting, expansions or character classes", () => {
		const tricky = [
			`p='/home/a b'`,
			`if [ ! -e "$p" ] && [ ! -L "$p" ]; then echo '{not a group}'; exit 0; fi`,
			`s=$(wc -c < "$p" 2>/dev/null | tr -d '[:space:]')`,
			`printf %s 'QUFB' > "/x/y.b64" # a } brace in a comment`,
		].join("\n");

		expect(findShellGroupErrors(tricky)).toEqual([]);
	});
});
