/**
 * A quote-aware check that a generated shell script closes the clause groups it opens.
 *
 * The fake target in `minishell.ts` interprets loosely — it runs `mkdir -p x || { …; fi }` as though nothing were wrong
 * — while the real backend hands the same string to `sh -c`, where dash rejects it at parse time (`Syntax error: "fi"
 * unexpected (expecting "}")`) and every file write fails. That gap is how a one-character typo reached a device while
 * the whole unit suite stayed green. This is the minimum strictness needed to close it for that class of mistake: a
 * brace group closed with `fi`, an `if` without its `fi`, or a `{ …; }` group left open.
 *
 * It is deliberately not a shell parser. Quoted text, comments, `$( … )` and `${ … }` are skipped as opaque, so anything
 * ambiguous is let through rather than reported — the point is to catch generated scripts that a real `sh` would refuse,
 * not to validate shell in general.
 */
export function findShellGroupErrors(script: string): string[] {
	const delimiters = new Set([" ", "\t", "\r", "\n", ";", "|", "&", "(", ")", "<", ">"]);
	const words: Array<{ text: string; line: number }> = [];

	let index = 0;
	let line = 1;
	while (index < script.length) {
		const char = script.charAt(index);
		if (char === "\n") {
			line += 1;
			index += 1;
			continue;
		}
		if (delimiters.has(char)) {
			index += 1;
			continue;
		}
		// At the start of a token, `#` runs to end of line.
		if (char === "#") {
			while (index < script.length && script[index] !== "\n") {
				index += 1;
			}
			continue;
		}

		const wordStart = index;
		const wordLine = line;
		while (index < script.length && !delimiters.has(script.charAt(index))) {
			const current = script[index];
			if (current === "'") {
				const end = script.indexOf("'", index + 1);
				index = end === -1 ? script.length : end + 1;
				continue;
			}
			if (current === '"') {
				index += 1;
				while (index < script.length && script[index] !== '"') {
					if (script[index] === "\\") {
						index += 1;
					}
					if (script[index] === "\n") {
						line += 1;
					}
					index += 1;
				}
				index += 1;
				continue;
			}
			if (current === "$" && (script[index + 1] === "(" || script[index + 1] === "{")) {
				const open = script[index + 1];
				const close = open === "(" ? ")" : "}";
				let depth = 1;
				index += 2;
				while (index < script.length && depth > 0) {
					if (script[index] === open) {
						depth += 1;
					} else if (script[index] === close) {
						depth -= 1;
					} else if (script[index] === "\n") {
						line += 1;
					}
					index += 1;
				}
				continue;
			}
			if (current === "\n") {
				line += 1;
			}
			index += 1;
		}
		words.push({ text: script.slice(wordStart, index), line: wordLine });
	}

	const errors: string[] = [];
	const open: Array<{ kind: "brace" | "if"; line: number }> = [];
	for (const word of words) {
		if (word.text === "{" || word.text === "if") {
			open.push({ kind: word.text === "{" ? "brace" : "if", line: word.line });
			continue;
		}
		if (word.text !== "}" && word.text !== "fi") {
			continue;
		}
		const want = word.text === "}" ? "brace" : "if";
		const last = open.pop();
		if (!last) {
			errors.push(`line ${word.line}: "${word.text}" closes a group that was never opened`);
		} else if (last.kind !== want) {
			errors.push(
				`line ${word.line}: "${word.text}" closes the group opened on line ${last.line}, which was ${last.kind === "brace" ? "`{ …; }`" : "`if … fi`"}`,
			);
		}
	}
	for (const group of open) {
		errors.push(`line ${group.line}: ${group.kind === "brace" ? '"{"' : '"if"'} is never closed`);
	}
	return errors;
}
