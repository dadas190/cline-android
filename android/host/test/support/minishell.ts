/**
 * A deliberately tiny POSIX-shell interpreter over an in-memory filesystem.
 *
 * Why this exists: the Termux backend's correctness lives inside the shell
 * scripts it composes (quoting, `sed` ranges, `dd` paging offsets, base64
 * framing). Asserting on generated command strings proves nothing about whether
 * they run. This harness runs them against a fake coreutils set, so a broken
 * script fails here instead of on a device.
 *
 * It supports exactly the constructs the backend emits and throws on anything
 * else — an unsupported construct must fail loudly rather than pass silently.
 * That now includes the detached launcher's whole vocabulary: `{ … }` groups with
 * a trailing redirect, a standalone `&` (the job runs to completion here and is
 * remembered for `wait` / `$!`), `$?`, `exit <expr>`, and the `sh -c`, `date`
 * and `wait` commands — so the launcher a device runs is the launcher these
 * tests run.
 */

import { posixPath } from "../../src/exec/shell";

export interface MiniShellResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

interface Ctx {
	fs: Map<string, Bytes>;
	dirs: Set<string>;
	vars: Record<string, string>;
	cwd: string;
	rgAvailable: boolean;
	binaries: Set<string>;
	/** Octal modes as `chmod` set them. Absent means the fake's default of 644, which is what a fresh file gets here. */
	modes: Map<string, string>;
	/** Backgrounded jobs by synthetic pid — what `wait` reads and `$!` names. Values are exit statuses. */
	jobs: Map<number, number>;
	/** Next synthetic pid to hand out. */
	nextPid: number;
	/** Signal → handler text from a `trap` the launcher registered. The fake never delivers signals; recording is the point. */
	traps: Map<string, string>;
}

export class FakeTarget {
	readonly fs = new Map<string, Bytes>();
	readonly dirs = new Set<string>(["/"]);
	/** Modes set by a `chmod` in some earlier command; the fake's default for anything unlisted is 644. */
	readonly modes = new Map<string, string>();
	rgAvailable = false;
	execCalls = 0;

	constructor(private readonly ctx: Partial<Ctx> = {}) {}

	write(path: string, content: string | Bytes): void {
		this.fs.set(posixPath.normalize(path), typeof content === "string" ? new TextEncoder().encode(content) : content);
		let dir = posixPath.dirname(posixPath.normalize(path));
		while (dir && !this.dirs.has(dir)) {
			this.dirs.add(dir);
			const parent = posixPath.dirname(dir);
			if (parent === dir) {
				break;
			}
			dir = parent;
		}
	}

	/** Set a file's mode the way `chmod` would, so a test can prove an edit preserves `+x`. */
	chmod(path: string, mode: string): void {
		this.modes.set(posixPath.normalize(path), mode);
	}

	/** The mode a reader would see: what was set, or the fake's default. */
	modeOf(path: string): string {
		return this.modes.get(posixPath.normalize(path)) ?? "644";
	}

	read(path: string): Bytes | undefined {
		return this.fs.get(posixPath.normalize(path));
	}

	list(): string[] {
		return [...this.fs.keys()].sort();
	}

	run(command: string, cwd = "/"): MiniShellResult {
		this.execCalls += 1;
		const ctx: Ctx = {
			fs: this.fs,
			dirs: this.dirs,
			// Seeded from the constructor like `binaries`: a script that expands `$HOME` gets the home
			// the fake was told to pose as, instead of an empty expansion that reads as "no home".
			// `?` starts at 0 like a fresh shell's `$?` before any command has run.
			vars: { "?": "0", ...(this.ctx.vars ?? {}) },
			cwd: posixPath.normalize(cwd || "/"),
			rgAvailable: this.rgAvailable,
			binaries: new Set(this.ctx.binaries ?? []),
			modes: this.modes,
			// Per run: a job backgrounded in one script is not a child of the next script's shell.
			jobs: new Map(),
			nextPid: 4242,
			traps: new Map(),
		};
		try {
			const result = runScript(command, ctx);
			return {
				stdout: new TextDecoder("utf-8", { fatal: false }).decode(result.stdout),
				stderr: result.stderr,
				exitCode: result.exitCode,
			};
		} catch (error) {
			return {
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
				exitCode: 127,
			};
		}
	}
}

const dec = new TextDecoder();
const enc = new TextEncoder();

function fail(message: string): never {
	throw new Error(`minishell: ${message}`);
}

/**
 * Word splitting with expansion. Quoting is resolved segment by segment, exactly
 * as a shell does it: `'…'` is literal, `"…"` expands `$var`, and adjacent
 * quoted/unquoted segments concatenate (`"1,"$t"p"` → `1,2p`).
 */
function tokenize(input: string, ctx?: Ctx): string[] {
	const tokens: string[] = [];
	let current = "";
	let has = false;
	for (let i = 0; i < input.length; i += 1) {
		const ch = input[i];
		if (ch === "'") {
			const end = input.indexOf("'", i + 1);
			if (end === -1) {
				fail(`unbalanced quote in ${input}`);
			}
			current += input.slice(i + 1, end);
			has = true;
			i = end;
			continue;
		}
		if (ch === '"') {
			// The run ends at the quote that closes *this* word, which is not the next `"` when the word holds a
			// substitution like "$(stat -c %Y "$f")" — those restart quoting in a real shell.
			const end = matchDoubleQuote(input, i);
			const inner = input.slice(i + 1, end).replace(/\\(.)/g, "$1");
			current += ctx ? expand(inner, ctx) : inner;
			has = true;
			i = end;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			current += input[i + 1];
			has = true;
			i += 1;
			continue;
		}
		if (ch === undefined) {
			continue;
		}
		if (ch === "$" && input[i + 1] === "(" && ctx) {
			// A command substitution is one word even when it contains spaces.
			const end = matchParen(input, i + 1);
			current += fromBytes(runScript(input.slice(i + 2, end), ctx, true).stdout).replace(/\n+$/, "");
			has = true;
			i = end;
			continue;
		}
		if (/\s/.test(ch)) {
			if (has) {
				tokens.push(current);
				current = "";
				has = false;
			}
			continue;
		}
		// Bare word: expand inline so `$var` boundaries are respected.
		if (ch === "$" && ctx) {
			// `$!` / `$?` are not `[A-Za-z_]` names; the launcher's unquoted uses would otherwise pass through.
			if (input[i + 1] === "!" || input[i + 1] === "?") {
				current += ctx.vars[input[i + 1] as string] ?? (input[i + 1] === "?" ? "0" : "");
				i += 1;
				has = true;
				continue;
			}
			const match = /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i));
			if (match) {
				current += ctx.vars[(match[0] as string).slice(1)] ?? "";
				i += match[0].length - 1;
				has = true;
				continue;
			}
		}
		current += ch;
		has = true;
	}
	if (has) {
		tokens.push(current);
	}
	return tokens;
}

/** Expand `$var`, `$(command)` and `$((expr))` inside an already-unquoted string. */
function expand(value: string, ctx: Ctx): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i];
		if (ch !== "$") {
			out += ch ?? "";
			continue;
		}
		const next = value[i + 1];
		if (next === "(") {
			if (value[i + 2] === "(") {
				const end = value.indexOf("))", i + 3);
				if (end === -1) {
					fail(`unbalanced arithmetic in ${value}`);
				}
				out += String(evaluateArithmetic(value.slice(i + 3, end), ctx));
				i = end + 1;
				continue;
			}
			const end = matchParen(value, i + 1);
			const inner = value.slice(i + 2, end);
			// Command substitution yields text with trailing newlines stripped.
			out += fromBytes(runScript(inner, ctx, true).stdout).replace(/\n+$/, "");
			i = end;
			continue;
		}
		// `$!` (last backgrounded pid) and `$?` (last status) — the detached launcher's vocabulary.
		if (next === "!" || next === "?") {
			out += ctx.vars[next] ?? (next === "?" ? "0" : "");
			i += 1;
			continue;
		}
		const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(value.slice(i + 1));
		if (!match) {
			out += "$";
			continue;
		}
		out += ctx.vars[match[0]] ?? "";
		i += match[0].length;
	}
	return out;
}

/**
 * Index of the `)` that closes a `$( … )` whose `(` sits at `open`.
 *
 * Quoting matters here: a substitution like `$(stat -c %Y "$f" | tr -d '[:space:]')` contains quotes whose contents can
 * look like parens, and counting raw would close the substitution early and cut the line in half at its own pipe.
 */
function matchParen(value: string, open: number): number {
	let depth = 0;
	for (let i = open; i < value.length; i += 1) {
		const ch = value[i] as string;
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "'") {
			const quoted = value.indexOf("'", i + 1);
			if (quoted === -1) {
				return fail(`unbalanced quote in ${value}`);
			}
			i = quoted;
			continue;
		}
		if (ch === '"') {
			i = matchDoubleQuote(value, i);
			continue;
		}
		if (ch === "$" && value[i + 1] === "(") {
			i = matchParen(value, i + 1);
			continue;
		}
		if (ch === "(") {
			depth += 1;
		} else if (ch === ")") {
			depth -= 1;
			if (depth === 0) {
				return i;
			}
		}
	}
	return fail(`unbalanced parentheses in ${value}`);
}

/**
 * Index of the `"` closing a double-quoted word that starts at `open`. A `$( … )` inside the word is skipped whole, so
 * the quotes it holds do not end this one — `"$(wc -c < "$f")"` is a single word in a real shell, and the guards the
 * transfer layer emits are written exactly that way.
 */
function matchDoubleQuote(input: string, open: number, lenient = false): number {
	for (let i = open + 1; i < input.length; i += 1) {
		const ch = input[i] as string;
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "$" && input[i + 1] === "(") {
			i = matchParen(input, i + 1);
			continue;
		}
		if (ch === "'") {
			const quoted = input.indexOf("'", i + 1);
			if (quoted === -1) {
				return fail(`unbalanced quote in ${input}`);
			}
			i = quoted;
			continue;
		}
		if (ch === '"') {
			return i;
		}
	}
	// Lenient callers are mapping spans, not validating: an unpaired quote claims the rest of the line and moves on.
	if (lenient) {
		return input.length;
	}
	return fail(`unbalanced double quote in ${input}`);
}

/**
 * Index of the `}` that closes a `{ … }` group whose `{` sits at `open`, skipping quotes, `$( … )` and backslash
 * escapes — the same awareness `protectedSpans` has, so a group holding a quoted brace or a substitution is found
 * whole instead of ending at the first `}` inside it.
 */
function matchGroupBrace(value: string, open: number): number {
	let depth = 0;
	for (let i = open; i < value.length; i += 1) {
		const ch = value[i] as string;
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "'") {
			const quoted = value.indexOf("'", i + 1);
			if (quoted === -1) {
				return fail(`unbalanced quote in ${value}`);
			}
			i = quoted;
			continue;
		}
		if (ch === '"') {
			i = matchDoubleQuote(value, i);
			continue;
		}
		if (ch === "$" && value[i + 1] === "(") {
			i = matchParen(value, i + 1);
			continue;
		}
		if (ch === "{") {
			depth += 1;
		} else if (ch === "}") {
			depth -= 1;
			if (depth === 0) {
				return i;
			}
		}
	}
	return fail(`unbalanced brace group in ${value}`);
}

/** Arithmetic expansion: `$((expr))` uses bare variable names, not `$name`. */
function evaluateArithmetic(expr: string, ctx: Ctx): number {
	const resolved = expr
		.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, name: string) => ctx.vars[name] ?? "0")
		.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (name: string) => ctx.vars[name] ?? "0");
	if (!/^[\d+\-*/%()\s]+$/.test(resolved)) {
		fail(`unsupported arithmetic expression ${expr}`);
	}
	let pos = 0;
	const skip = (): void => {
		while (pos < resolved.length && /\s/.test(resolved[pos] as string)) {
			pos += 1;
		}
	};
	const parsePrimary = (): number => {
		skip();
		if (resolved[pos] === "(") {
			pos += 1;
			const value = parseAdditive();
			skip();
			pos += 1;
			return value;
		}
		if (resolved[pos] === "-") {
			pos += 1;
			return -parsePrimary();
		}
		const digits = /^\d+/.exec(resolved.slice(pos));
		if (!digits) {
			fail(`bad arithmetic near "${resolved.slice(pos)}" in ${expr}`);
		}
		pos += (digits as RegExpExecArray)[0].length;
		return Number((digits as RegExpExecArray)[0]);
	};
	const parseMultiplicative = (): number => {
		let left = parsePrimary();
		for (;;) {
			skip();
			const op = resolved[pos];
			if (op === "*" || op === "/" || op === "%") {
				pos += 1;
				const right = parsePrimary();
				left = op === "*" ? left * right : op === "/" ? Math.trunc(left / right) : Math.trunc(left % right);
				continue;
			}
			return left;
		}
	};
	const parseAdditive = (): number => {
		let left = parseMultiplicative();
		for (;;) {
			skip();
			const op = resolved[pos];
			if (op === "+" || op === "-") {
				pos += 1;
				const right = parseMultiplicative();
				left = op === "+" ? left + right : left - right;
				continue;
			}
			return left;
		}
	};
	return parseAdditive();
}


interface RunOutput {
	stdout: Bytes;
	stderr: string;
	exitCode: number;
	/** Set when the shell builtin `exit` ran: stops the whole script, not just the branch. */
	exiting?: boolean;
}

/** Byte buffers here may view any ArrayBuffer kind (subarray, decode, concat). */
type Bytes = Uint8Array<ArrayBufferLike>;

const EMPTY: Bytes = new Uint8Array(0);

function toBytes(value: string): Uint8Array {
	return enc.encode(value);
}

function fromBytes(value: Uint8Array): string {
	return dec.decode(value);
}

/** Split on top-level `;`, `&&` and `||`, skipping separators inside protected spans. */
function splitOperators(line: string): { parts: string[]; joins: string[] } {
	const spans = protectedSpans(line);
	const parts: string[] = [];
	const joins: string[] = [];
	let current = "";
	for (let i = 0; i < line.length; i += 1) {
		if (!isProtected(spans, i)) {
			const two = line.slice(i, i + 2);
			if (two === "&&" || two === "||") {
				parts.push(current);
				joins.push(two);
				current = "";
				i += 1;
				continue;
			}
			// A standalone `&` backgrounds the statement before it — the detached launcher's
			// `sh -c '…' & jobpid=$!`. `&&` is taken above, and a `&` right after `>` or `<` is an fd
			// duplication (`2>&1`, `<&3`) belonging to a redirect, not a job.
			if (line[i] === "&" && line[i + 1] !== "&" && !["&", ">", "<"].includes(line[i - 1] ?? "")) {
				parts.push(current);
				joins.push("&");
				current = "";
				continue;
			}
			if (line[i] === ";") {
				parts.push(current);
				joins.push(";");
				current = "";
				continue;
			}
		}
		current += line[i] ?? "";
	}
	parts.push(current);
	return { parts, joins };
}

export function runScript(script: string, ctx: Ctx, quiet = false): RunOutput {
	const chunks: Uint8Array[] = [];
	let stderr = "";
	let exitCode = 0;
	for (const rawLine of script.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) {
			continue;
		}
		const result = runStatementList(line, ctx);
		if (result.stdout.byteLength > 0) {
			chunks.push(result.stdout);
		}
		if (result.stderr) {
			stderr += result.stderr;
		}
		exitCode = result.exitCode;
		if (result.exiting) {
			break;
		}
	}
	return { stdout: concat(chunks), stderr, exitCode: quiet ? 0 : exitCode };
}

/**
 * Index ranges whose separators belong to an inner construct rather than the
 * current statement level: `if … fi` bodies, quoted words, `{ … }` groups and
 * `$(…)` substitutions. Splitting only happens outside these.
 */
function protectedSpans(line: string): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	for (const match of line.matchAll(/\bif\b[\s\S]*?\bfi\b/g)) {
		if (match.index !== undefined) {
			spans.push([match.index, match.index + match[0].length]);
		}
	}
	const braceStack: number[] = [];
	for (let index = 0; index < line.length; index += 1) {
		const ch = line[index] as string;
		// Outside quotes a backslash escapes whatever follows, which is how `shq` writes an apostrophe into a path:
		// `'/home/x/it'\''s.txt'`. Without it the pair that closes and reopens the quote reads as one lone quote.
		if (ch === "\\") {
			index += 1;
			continue;
		}
		if (ch === "'") {
			const end = line.indexOf("'", index + 1);
			// An unpaired quote takes the rest of the line with it rather than throwing: these lines are generated, and a
			// stray apostrophe in a message should not look like a shell syntax error.
			const closed = end === -1 ? line.length : end;
			spans.push([index, closed + 1]);
			index = closed;
			continue;
		}
		if (ch === '"') {
			const end = matchDoubleQuote(line, index, true);
			spans.push([index, end + 1]);
			index = Math.min(end, line.length);
			continue;
		}
		// A command substitution protects everything inside it — including its own pipes — and restarts quoting, so the
		// whole `$( … )` becomes one span rather than a stack entry that a nested quote could desync.
		if (ch === "$" && line[index + 1] === "(") {
			const end = matchParen(line, index + 1);
			spans.push([index, end + 1]);
			index = end;
			continue;
		}
		if (ch === "{" || ch === "(") {
			braceStack.push(index);
			continue;
		}
		if (ch === "}" || ch === ")") {
			const open = braceStack.pop();
			if (open !== undefined) {
				spans.push([open, index + 1]);
			}
		}
	}
	return spans;
}

function isProtected(spans: ReadonlyArray<[number, number]>, index: number): boolean {
	for (const [start, end] of spans) {
		if (index >= start && index < end) {
			return true;
		}
	}
	return false;
}

function runStatementList(line: string, ctx: Ctx): RunOutput {
	const { parts, joins } = splitOperators(line);
	const collected: Uint8Array[] = [];
	let stderr = "";
	let last: RunOutput = { stdout: EMPTY, stderr: "", exitCode: 0 };
	for (let index = 0; index < parts.length; index += 1) {
		const statement = (parts[index] ?? "").trim();
		const join = joins[index - 1];
		if (!statement) {
			continue;
		}
		if (join === "&&" && last.exitCode !== 0) {
			continue;
		}
		if (join === "||" && last.exitCode === 0) {
			continue;
		}
		// `exit [expr]` — the argument goes through the same expansion an assignment's right-hand side gets,
		// so the detached launcher's `exit "$rc"` carries the job's status out of the group and the script.
		const exitMatch = /^exit(?:\s+(.*))?$/.exec(statement);
		if (exitMatch) {
			const parsed = Number(expand(unquoteValue(exitMatch[1] ?? ""), ctx));
			return {
				stdout: concat(collected),
				stderr,
				exitCode: Number.isFinite(parsed) ? parsed : 1,
				exiting: true,
			};
		}
		// `cmd & next` — the join *after* a statement is what backgrounds it. The fake has no concurrency:
		// the job runs to completion here, its status is remembered under a synthetic pid for `wait`/`$!`,
		// and the backgrounding itself counts as a successful statement (as in a real shell, `$?` reads 0).
		const backgrounded = joins[index] === "&";
		last = runOne(statement, ctx);
		if (backgrounded) {
			const pid = ctx.nextPid;
			ctx.nextPid += 1;
			ctx.jobs.set(pid, last.exitCode);
			ctx.vars["!"] = String(pid);
			ctx.vars["?"] = "0";
			last = { stdout: last.stdout, stderr: last.stderr, exitCode: 0 };
		} else {
			ctx.vars["?"] = String(last.exitCode);
		}
		if (last.stdout.byteLength > 0) {
			collected.push(last.stdout);
		}
		if (last.stderr) {
			stderr += last.stderr;
		}
		if (last.exiting) {
			return { stdout: concat(collected), stderr, exitCode: last.exitCode, exiting: true };
		}
	}
	return { stdout: concat(collected), stderr, exitCode: last.exitCode };
}

function runOne(statement: string, ctx: Ctx): RunOutput {
	const noOp: RunOutput = { stdout: EMPTY, stderr: "", exitCode: 0 };

	if (statement.startsWith("{")) {
		const close = matchGroupBrace(statement, 0);
		const body = statement.slice(1, close).trim();
		const tail = statement.slice(close + 1).trim();
		if (!tail) {
			return runStatementList(body, ctx);
		}
		// A group's own redirections (`{ … } >>log 2>&1 < /dev/null`) apply to everything inside: run the
		// body, then move what it printed to the file. `2>&1` carries no data the fake needs, and `< …` is
		// the launcher's fd hygiene — both are dropped here.
		const cleaned = tail.replace(/\s\d+>\s*(?:&\d+|\S+)/g, "").replace(/<\s*\S+/g, "").trim();
		if (!cleaned) {
			return runStatementList(body, ctx);
		}
		const match = /(>>|>)\s*(?:'([^']*)'|"([^"]*)"|(\S+))/.exec(cleaned);
		if (!match) {
			// Something followed the group that is not a redirect this fake understands — fail loudly rather
			// than run the group and silently drop the tail.
			return fail(`unsupported syntax after group: ${cleaned}`);
		}
		const result = runStatementList(body, ctx);
		const target = resolve(ctx.cwd, expand(match[2] ?? match[3] ?? match[4] ?? "", ctx));
		ensureParents(ctx, target);
		if (match[1] === ">>") {
			ctx.fs.set(target, concat([readOrEmpty(ctx, target), result.stdout]));
		} else {
			ctx.fs.set(target, result.stdout);
		}
		return {
			stdout: EMPTY,
			stderr: result.stderr,
			exitCode: result.exitCode,
			...(result.exiting ? { exiting: true } : {}),
		};
	}

	// `if … then … fi` arrives here intact because nested separators are masked
	// while splitting. Recursing on the condition and body is strictly smaller, so
	// nesting terminates. `else`/`elif` are deliberately unsupported: the backend
	// never emits them, and unknown constructs must fail loudly.
	const ifMatch = /^if\s+([\s\S]+?);\s*then([\s\S]*?);\s*fi$/s.exec(statement);
	if (ifMatch) {
		const condition = runStatementList((ifMatch[1] as string).trim(), ctx);
		if (condition.exitCode !== 0) {
			return { stdout: condition.stdout, stderr: "", exitCode: 0 };
		}
		return runStatementList((ifMatch[2] as string).trim(), ctx);
	}

	const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(statement);
	if (assignment && !statement.startsWith("[")) {
		ctx.vars[assignment[1] as string] = expand(unquoteValue(assignment[2] as string), ctx);
		return noOp;
	}

	return runPipeline(statement, ctx);
}

/**
 * Strip the outer quoting of an assignment RHS. An unquoted `$(...)` command
 * substitution is passed through untouched so `expand` can run it.
 */
function unquoteValue(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length < 2) {
		return trimmed;
	}
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	if (first === "'" && last === "'") {
		return trimmed.slice(1, -1).replace(/'\\''/g, "'");
	}
	if (first === '"' && last === '"') {
		return trimmed.slice(1, -1).replace(/\\"/g, `"`);
	}
	return trimmed;
}

function runPipeline(statement: string, ctx: Ctx): RunOutput {
	const stages = splitOutside(statement, "|");
	let stdin = EMPTY;
	let last: RunOutput = { stdout: EMPTY, stderr: "", exitCode: 0 };
	for (const stageRaw of stages) {
		let stage = stageRaw.trim();
		if (!stage) {
			continue;
		}
		// Descriptor redirects (`2>/dev/null`, `2>&1`) carry no data the fake needs,
		// and leaving them here makes `>` look like an output redirect.
		stage = stage.replace(/\s\d+>\s*(?:&\d+|\S+)/g, "");
		if (!stage) {
			continue;
		}
		let redirect: { op: ">" | ">>" | "<"; target: string } | undefined;
		const redirectMatch = findPipelineRedirect(stage);
		if (redirectMatch) {
			redirect = {
				op: (redirectMatch[1] ?? ">") as ">" | ">>" | "<",
				target: expand((redirectMatch[2] ?? redirectMatch[3] ?? "").replace(/^"|"$/g, ""), ctx),
			};
			stage =
				stage.slice(0, redirectMatch.index) + stage.slice((redirectMatch.index ?? 0) + redirectMatch[0].length);
			stage = stage.trim();
			if (redirect.op === "<") {
				// Input redirection replaces this stage's stdin; the command still runs.
				stdin = readOrEmpty(ctx, resolve(ctx.cwd, redirect.target));
				redirect = undefined;
			}
		}
		if (!stage) {
			continue;
		}
		last = runCommand(stage, stdin, ctx);
		if (redirect) {
			const targetPath = resolve(ctx.cwd, redirect.target);
			ensureParents(ctx, targetPath);
			if (redirect.op === ">>") {
				ctx.fs.set(targetPath, concat([readOrEmpty(ctx, targetPath), last.stdout]));
			} else {
				ctx.fs.set(targetPath, last.stdout);
			}
			last = { stdout: EMPTY, stderr: last.stderr, exitCode: last.exitCode };
			stdin = EMPTY;
			continue;
		}
		stdin = last.stdout;
	}
	return last;
}

/**
 * The first redirect that belongs to this pipeline stage.
 *
 * One written inside a `$( … )` is the inner command's own business: hoisting it out here would take the file away from
 * the substitution (which gets its input by running the inner script, not from this stage's stdin) and leave `wc -c`
 * counting nothing — which reads as a size check that always fails.
 */
function findPipelineRedirect(stage: string): RegExpExecArray | null {
	const spans = protectedSpans(stage);
	const pattern = /(>>|>|<)\s*(?:'([^']*)'|(\S+))/g;
	for (let match = pattern.exec(stage); match !== null; match = pattern.exec(stage)) {
		if (!isProtected(spans, match.index)) {
			return match;
		}
	}
	return null;
}

/** Split a pipeline on `|`, ignoring separators inside quotes, groups and `$(…)`. */
function splitOutside(value: string, separator: string): string[] {
	const spans = protectedSpans(value);
	const parts: string[] = [];
	let current = "";
	for (let i = 0; i < value.length; i += 1) {
		if (!isProtected(spans, i) && value[i] === separator) {
			parts.push(current);
			current = "";
			continue;
		}
		current += value[i] ?? "";
	}
	parts.push(current);
	return parts;
}

/** Execute one simple command; unknown commands throw so gaps are loud. */
function runCommand(text: string, stdin: Uint8Array, ctx: Ctx): RunOutput {
	const cleaned = text.replace(/\s2>\s*\S+/g, "");
	const argv = tokenize(cleaned, ctx);
	const name = argv[0] ?? "";
	const args = argv.slice(1);
	const out = (stdout: Uint8Array, exitCode = 0): RunOutput => ({ stdout, stderr: "", exitCode });

	switch (name) {
		case "printf": {
			const format = args[0] ?? "";
			let argIndex = 1;
			let rendered = "";
			for (let i = 0; i < format.length; i += 1) {
				const ch = format[i];
				if (ch === "\\") {
					const next = format[i + 1];
					rendered += next === "n" ? "\n" : next === "t" ? "\t" : next === "\\" ? "\\" : `\\${next ?? ""}`;
					i += 1;
					continue;
				}
				if (ch === "%" && format[i + 1] === "s") {
					rendered += args[argIndex] ?? "";
					argIndex += 1;
					i += 1;
					continue;
				}
				if (ch === "%") {
					fail(`unsupported printf specifier in ${format}`);
				}
				rendered += ch ?? "";
			}
			return out(toBytes(rendered));
		}
		case "echo": {
			const trailingNewline = args[0] !== "-n";
			const body = args.filter((arg) => arg !== "-n").join(" ");
			return out(toBytes(trailingNewline ? `${body}\n` : body));
		}
		case "ls": {
			// The subset the remote-sessions probe uses: `ls -1p [dir]` — one entry per line, a trailing
			// slash on directories, sorted. `-A` is accepted (dotfiles are irrelevant to its caller);
			// anything else fails loudly like every other gap in this fake.
			const flags = args.filter((arg) => arg.startsWith("-")).join("");
			const target = args.find((arg) => !arg.startsWith("-"));
			if (target === undefined) {
				fail(`unsupported ls invocation ${text}`);
			}
			if (flags.replace(/[-Ap1]/g, "").length > 0) {
				fail(`unsupported ls flags ${flags} in ${text}`);
			}
			const showSlash = flags.includes("p");
			const dir = resolve(ctx.cwd, target);
			if (!ctx.dirs.has(dir)) {
				return { stdout: EMPTY, stderr: `ls: cannot access '${target}': No such file or directory\n`, exitCode: 2 };
			}
			const prefix = dir.endsWith("/") ? dir : `${dir}/`;
			const names = new Set<string>();
			const consider = (path: string, isDirectory: boolean): void => {
				if (!path.startsWith(prefix)) {
					return;
				}
				const rest = path.slice(prefix.length);
				if (!rest || rest.includes("/")) {
					return;
				}
				names.add(isDirectory && showSlash ? `${rest}/` : rest);
			};
			for (const key of ctx.fs.keys()) {
				consider(key, false);
			}
			for (const key of ctx.dirs) {
				consider(key, true);
			}
			const sorted = [...names].sort();
			return out(sorted.length > 0 ? toBytes(`${sorted.join("\n")}\n`) : EMPTY);
		}
		case "wc": {
			const countBytes = args.includes("-c");
			const countLines = args.includes("-l");
			const data = stageInput(args, stdin, ctx);
			const text = fromBytes(data);
			const value = countBytes
				? data.byteLength
				: countLines
					? (text.match(/\n/g)?.length ?? 0)
					: fail(`unsupported wc flags ${args.join(" ")}`);
			return out(toBytes(`${value}\n`));
		}
		case "tr": {
			const deleteIndex = args.indexOf("-d");
			if (deleteIndex === -1) {
				fail(`unsupported tr invocation ${text}`);
			}
			const set = args[deleteIndex + 1] ?? "";
			const bytes: number[] = [];
			const removeNul = set.includes("\\0");
			const whitespaceClass = set.includes("[:space:]");
			for (const byte of stageInput(args, stdin, ctx)) {
				if (removeNul && byte === 0) {
					continue;
				}
				if (whitespaceClass && /\s/.test(String.fromCharCode(byte))) {
					continue;
				}
				bytes.push(byte);
			}
			return out(Uint8Array.from(bytes));
		}
		case "head": {
			const bytesIndex = args.indexOf("-c");
			if (bytesIndex !== -1) {
				const limit = Number(args[bytesIndex + 1]);
				return out(stageInput(args, stdin, ctx).subarray(0, limit));
			}
			const linesIndex = args.indexOf("-n");
			if (linesIndex !== -1) {
				const limit = Number(args[linesIndex + 1]);
				return out(toBytes(fromBytes(stageInput(args, stdin, ctx)).split("\n").slice(0, limit).join("\n")));
			}
			return fail(`unsupported head invocation ${text}`);
		}
		case "tail": {
			const bytesIndex = args.indexOf("-c");
			if (bytesIndex !== -1) {
				const limit = Number(args[bytesIndex + 1]);
				const data = stageInput(args, stdin, ctx);
				return out(data.subarray(Math.max(0, data.byteLength - limit)));
			}
			return fail(`unsupported tail invocation ${text}`);
		}
		case "sed": {
			if (args[0] !== "-n") {
				fail(`unsupported sed invocation ${text}`);
			}
			const script = args[1] ?? "";
			const match = /^(\d+|\$t),(\d+|\$t)p$|^(\d+),\$p$/.exec(script);
			if (!match) {
				fail(`unsupported sed script ${script}`);
			}
			const lines = fromBytes(stageInput(args, stdin, ctx)).split("\n");
			const resolveBound = (token: string): number => Number(token === "$t" ? ctx.vars.t ?? 0 : token);
			const start = resolveBound(match[1] ?? match[3] ?? "1");
			const endToken = match[2] ?? null;
			const end = endToken === null ? lines.length : resolveBound(endToken);
			return out(toBytes(lines.slice(Math.max(0, start - 1), end).join("\n")));
		}
		case "base64": {
			const decode = args.includes("-d");
			const fileArg = args.find((arg) => !arg.startsWith("-"));
			const data = fileArg ? readOrEmpty(ctx, resolve(ctx.cwd, fileArg)) : stdin;
			if (decode) {
				return out(decodeBase64Strict(fromBytes(data)));
			}
			return out(toBytes(encodeBase64Std(data)));
		}
		case "dd": {
			const get = (prefix: string): number | undefined => {
				const found = args.find((arg) => arg.startsWith(`${prefix}=`));
				return found ? Number(found.slice(prefix.length + 1)) : undefined;
			};
			const input = args.find((arg) => arg.startsWith("if="))?.slice(3);
			const bs = get("bs") ?? 512;
			const skip = get("skip") ?? 0;
			const count = get("count") ?? 1;
			if (!input) {
				fail(`dd requires if= in ${text}`);
			}
			const data = readOrEmpty(ctx, resolve(ctx.cwd, input));
			return out(data.subarray(skip * bs, Math.min(data.byteLength, (skip + count) * bs)));
		}
		case "mkdir": {
			for (const target of args.filter((arg) => !arg.startsWith("-"))) {
				let current = resolve(ctx.cwd, target);
				while (current && !ctx.dirs.has(current)) {
					ctx.dirs.add(current);
					const parent = posixPath.dirname(current);
					if (parent === current) {
						break;
					}
					current = parent;
				}
			}
			return out(EMPTY);
		}
		case "rm": {
			for (const target of args.filter((arg) => !arg.startsWith("-"))) {
				ctx.fs.delete(resolve(ctx.cwd, target));
			}
			return out(EMPTY);
		}
		case "mv": {
			const [source, destination] = args.filter((arg) => !arg.startsWith("-"));
			if (!source || !destination) {
				fail(`mv needs source and destination in ${text}`);
			}
			const from = resolve(ctx.cwd, source);
			const to = resolve(ctx.cwd, destination);
			const data = ctx.fs.get(from);
			if (!data) {
				return { stdout: EMPTY, stderr: `mv: ${from}: No such file\n`, exitCode: 1 };
			}
			ctx.fs.set(to, data);
			ctx.fs.delete(from);
			// A rename keeps the inode's mode, which is exactly why the writer has to copy it onto its temp first.
			const mode = ctx.modes.get(from);
			ctx.modes.delete(from);
			if (mode !== undefined) {
				ctx.modes.set(to, mode);
			} else {
				ctx.modes.delete(to);
			}
			ensureParents(ctx, to);
			return out(EMPTY);
		}
		case "chmod": {
			const operands = args.filter((arg) => !arg.startsWith("-"));
			const mode = operands[0];
			const paths = operands.slice(1);
			if (!mode || paths.length === 0) {
				return { stdout: EMPTY, stderr: `chmod: missing operand in ${text}\n`, exitCode: 1 };
			}
			for (const target of paths) {
				const path = resolve(ctx.cwd, target);
				if (!ctx.fs.has(path) && !ctx.dirs.has(path)) {
					return { stdout: EMPTY, stderr: `chmod: ${path}: No such file\n`, exitCode: 1 };
				}
				ctx.modes.set(path, mode);
			}
			return out(EMPTY);
		}
		case "cat": {
			const fileArg = args.find((arg) => !arg.startsWith("-"));
			if (!fileArg) {
				return out(stdin);
			}
			const path = resolve(ctx.cwd, fileArg);
			const data = ctx.fs.get(path);
			if (!data) {
				// Real `cat` fails loudly on a missing operand.
				return { stdout: EMPTY, stderr: `cat: ${path}: No such file or directory\n`, exitCode: 1 };
			}
			return out(data);
		}
		case "cd": {
			const target = args[0];
			if (!target) {
				fail("cd requires a directory");
			}
			ctx.cwd = resolve(ctx.cwd, target);
			return out(EMPTY);
		}
		case "pwd":
			return out(toBytes(`${ctx.cwd}\n`));
		// Shell builtins the write guards use to end a statement list without changing its exit code.
		case "true":
			return out(EMPTY);
		case "false":
			return { stdout: EMPTY, stderr: "", exitCode: 1 };
		case "[":
		case "test": {
			const operands = args.at(-1) === "]" ? args.slice(0, -1) : args;
			return evaluateTest(operands, ctx) ? out(EMPTY) : { stdout: EMPTY, stderr: "", exitCode: 1 };
		}
		case "command": {
			// Only `command -v NAME` is used by the backend.
			const nameToFind = args[args.indexOf("-v") + 1];
			const known = new Set(["sh", "bash", "timeout", "base64", "dd", "sed", "grep", "env", "find"]);
			if (nameToFind && (known.has(nameToFind) || (nameToFind === "rg" && ctx.rgAvailable))) {
				return out(toBytes(`/usr/bin/${nameToFind}\n`));
			}
			return { stdout: EMPTY, stderr: "", exitCode: 1 };
		}
		case "sort": {
			return out(toBytes(fromBytes(stdin).split("\n").sort().join("\n")));
		}
		case "find": {
			const rootIndex = args.findIndex((arg) => !arg.startsWith("-"));
			const root = resolve(ctx.cwd, args[rootIndex] ?? ".");
			const printfIndex = args.indexOf("-printf");
			if (printfIndex === -1) {
				fail(`unsupported find invocation ${text}`);
			}
			const format = (args[printfIndex + 1] ?? "%p").replace(/\\n$/, "").replace(/\\t/g, "\t");
			const prefix = root === "/" ? "/" : `${root}/`;
			const entries = [
				...[...ctx.fs.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ path: key, dir: false })),
				...[...ctx.dirs]
					.filter((dir) => dir.startsWith(prefix) && dir !== root)
					.map((dir) => ({ path: dir, dir: true })),
			]
				.filter((entry) => !entry.path.slice(prefix.length).includes("/"))
				.sort((a, b) => (a.path < b.path ? -1 : 1));
			const rendered = entries
				.map((entry) =>
					format
						.replace("%y", entry.dir ? "d" : "f")
						.replace("%s", String(ctx.fs.get(entry.path)?.byteLength ?? 0))
						.replace("%f", entry.path.slice(prefix.length))
						.replace("%p", entry.path),
				)
				.join("\n");
			return out(toBytes(rendered ? `${rendered}\n` : ""));
		}
		case "grep":
		case "rg": {
			const patternIndex = name === "rg" ? args.indexOf("--regexp") : args.indexOf("-e");
			const pattern = args[patternIndex + 1];
			if (!pattern) {
				fail(`unsupported ${name} invocation ${text}`);
			}
			const rootArg = args.slice(patternIndex + 2).find((arg) => !arg.startsWith("-")) ?? ".";
			return out(recursiveSearch(ctx, resolve(ctx.cwd, rootArg), pattern));
		}
		case "stat": {
			// `stat -c %Y <path>` is used for mtime; the fake filesystem has no clock,
			// so it reports a fixed timestamp and never fails on format.
			const formatIndex = args.indexOf("-c");
			const format = formatIndex === -1 ? "" : (args[formatIndex + 1] ?? "");
			const target = args.slice(formatIndex + 2).find((arg) => !arg.startsWith("-"));
			if (!target) {
				fail(`stat requires a path in ${text}`);
			}
			const path = resolve(ctx.cwd, target);
			const data = ctx.fs.get(path);
			if (!data && !ctx.dirs.has(path)) {
				return { stdout: EMPTY, stderr: `stat: ${path}: No such file\n`, exitCode: 1 };
			}
			const rendered = format
				.replace("%Y", "1700000000")
				.replace("%s", String(data?.byteLength ?? 0))
				// `%a` is the octal mode — what a writer reads so that renaming a temp over a file keeps its +x.
				.replace("%a", ctx.modes.get(path) ?? (ctx.dirs.has(path) ? "755" : "644"));
			return out(toBytes(`${rendered}\n`));
		}
		case "sh": {
			// `sh -c '<script>'` runs the script through this same fake — the detached launcher hands the job
			// body to one shell exactly as it does on the device. Anything else about the invocation fails loudly.
			if (args[0] !== "-c") {
				fail(`unsupported sh invocation ${text}`);
			}
			// The inner script's `exit` ends *it*, not this shell — exactly as on a device.
			const inner = runScript(args[1] ?? "", ctx);
			return { stdout: inner.stdout, stderr: inner.stderr, exitCode: inner.exitCode };
		}
		case "date": {
			// Only the epoch format the launcher's EXITED line uses; like `stat`, the fake has no clock.
			if (args.join(" ").trim() !== "+%s") {
				fail(`unsupported date invocation ${text}`);
			}
			return out(toBytes("1700000000\n"));
		}
		case "trap": {
			// The launcher registers KILLED handlers so a task killed by a signal the shell can trap writes one
			// to the log before it goes. The fake never delivers signals, so recording is as far as this goes:
			// what matters is that the statement parses and runs before `wait` without disturbing completion.
			if (args.length < 2) {
				fail(`unsupported trap invocation ${text}`);
			}
			for (const signal of args.slice(1)) {
				ctx.traps.set(signal, args[0] ?? "");
			}
			return { stdout: EMPTY, stderr: "", exitCode: 0 };
		}
		case "wait": {
			// The status of a backgrounded job, which the fake already ran to completion when it was started.
			const status = ctx.jobs.get(Number(args[0]));
			if (status === undefined) {
				return { stdout: EMPTY, stderr: `wait: ${args[0] ?? ""}: not a child\n`, exitCode: 127 };
			}
			return { stdout: EMPTY, stderr: "", exitCode: status };
		}
		default:
			return fail(`unsupported command: ${name}`);
	}
}

function encodeBase64Std(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function decodeBase64Strict(text: string): Uint8Array {
	const compact = text.replace(/[^0-9A-Za-z+/=]/g, "");
	if (!compact) {
		return EMPTY;
	}
	return new Uint8Array(Buffer.from(compact, "base64"));
}

function concat(chunks: readonly Bytes[]): Bytes {
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function resolve(cwd: string, target: string): string {
	if (!target) {
		return cwd;
	}
	return posixPath.normalize(target.startsWith("/") ? target : posixPath.join(cwd, target));
}

function ensureParents(ctx: Ctx, path: string): void {
	let dir = posixPath.dirname(path);
	while (dir && !ctx.dirs.has(dir)) {
		ctx.dirs.add(dir);
		const parent = posixPath.dirname(dir);
		if (parent === dir) {
			break;
		}
		dir = parent;
	}
}

function readOrEmpty(ctx: Ctx, path: string): Bytes {
	return ctx.fs.get(path) ?? EMPTY;
}

/**
 * Input bytes for a filter: its trailing operand when that names an existing
 * file, otherwise the incoming pipe. Only the last operand qualifies, so
 * `tr -d '[:space:]'` keeps reading from stdin instead of treating its set
 * argument as a path.
 */
function stageInput(args: readonly string[], stdin: Bytes, ctx: Ctx): Bytes {
	for (let index = args.length - 1; index >= 0; index -= 1) {
		const arg = args[index];
		if (!arg || arg.startsWith("-")) {
			continue;
		}
		const path = resolve(ctx.cwd, arg);
		return ctx.fs.has(path) ? (ctx.fs.get(path) as Bytes) : stdin;
	}
	return stdin;
}

/** Supports the predicates the backend emits: ! -e -f -d -L, string =/!=, -gt/-lt. */
function evaluateTest(operands: readonly string[], ctx: Ctx): boolean {
	const list = [...operands];
	const negate = list[0] === "!";
	if (negate) {
		list.shift();
	}
	return negate ? !evalTestAtoms(list, ctx) : evalTestAtoms(list, ctx);
}

function evalTestAtoms(list: readonly string[], ctx: Ctx): boolean {
	// String predicates come first: their operand is text, never a target path.
	if (list.length === 2 && (list[0] === "-n" || list[0] === "-z")) {
		const value = list[1] as string;
		return list[0] === "-n" ? value.length > 0 : value.length === 0;
	}
	const unary = ["-e", "-f", "-d", "-L", "-s", "-r", "-w", "-x"];
	if (list.length >= 2 && unary.includes(list[0] as string)) {
		const path = resolve(ctx.cwd, list[1] as string);
		const isFile = ctx.fs.has(path);
		const isDir = !isFile && ctx.dirs.has(path);
		switch (list[0]) {
			case "-e":
				return isFile || isDir;
			case "-f":
				return isFile;
			case "-d":
				return isDir;
			case "-L":
				// The fake filesystem has no symlinks, which matches Termux's app-private dirs.
				return false;
			default:
				return isFile || isDir;
		}
	}
	if (list.length === 1) {
		const value = list[0] as string;
		return value !== "" && value !== "0";
	}
	if (list.length === 3) {
		const [left, operator, right] = list as [string, string, string];
		switch (operator) {
			case "=":
				return left === right;
			case "!=":
				return left !== right;
			case "-gt":
				return Number(left) > Number(right);
			case "-lt":
				return Number(left) < Number(right);
			default:
				return fail(`unsupported test operator ${operator}`);
		}
	}
	return fail(`unsupported test expression: ${list.join(" ")}`);
}

/** `grep -rIn` / `rg` stand-in: emits `./relpath:line:text`, capped like the real search. */
function recursiveSearch(ctx: Ctx, root: string, pattern: string): Uint8Array {
	const prefix = root === "/" ? "/" : `${root}/`;
	let matcher: RegExp | undefined;
	try {
		matcher = new RegExp(pattern);
	} catch {
		matcher = undefined;
	}
	const matches: string[] = [];
	for (const [path, bytes] of [...ctx.fs.entries()].sort()) {
		if (!path.startsWith(prefix)) {
			continue;
		}
		const relative = `./${path.slice(prefix.length)}`;
		fromBytes(bytes)
			.split("\n")
			.forEach((line, index) => {
				const hit = matcher ? matcher.test(line) : line.includes(pattern);
				if (hit) {
					matches.push(`${relative}:${index + 1}:${line}`);
				}
			});
		if (matches.length >= 200) {
			break;
		}
	}
	const capped = matches.slice(0, 200);
	return toBytes(capped.length ? `${capped.join("\n")}\n` : "");
}



