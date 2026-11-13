/**
 * POSIX shell helpers shared by every execution backend.
 *
 * Everything that reaches a target goes through `shq()` or an explicit argv
 * list. Interpolating a path into a command string is how you get a remote
 * shell from a filename, so no other composition path is exported.
 */

import * as nodePath from "node:path";

/** POSIX semantics everywhere: targets are Linux (Termux, proot, remote SSH). */
export const posixPath = nodePath.posix;

/** Quote a value as a single POSIX shell word. */
export function shq(value: string): string {
	// 'foo'\''bar' == foo'bar. This is the only escaping mode we use.
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quote every value and join with spaces. */
export function shqAll(values: readonly string[]): string {
	return values.map(shq).join(" ");
}

/**
 * Prefix a command with environment assignments. Keys are validated because a
 * caller-supplied key is shell syntax.
 */
export function withEnv(env: Record<string, string> | undefined, command: string): string {
	if (!env || Object.keys(env).length === 0) {
		return command;
	}
	const assignments = Object.entries(env)
		.filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
		.map(([key, value]) => `${key}=${shq(value)}`);
	if (assignments.length === 0) {
		return command;
	}
	return `env ${assignments.join(" ")} sh -c ${shq(command)}`;
}

/** Wrap a command so it cannot outlive its timeout (needs coreutils `timeout`). */
export function withTimeout(command: string, timeoutMs: number, supported: boolean): string {
	if (!supported || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return command;
	}
	const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
	return `timeout ${seconds} sh -c ${shq(command)}`;
}

/** Normalize an absolute path for comparison (no trailing slash, no `.` segments). */
export function normalizeTargetPath(input: string): string {
	if (!input) {
		return "/";
	}
	const absolute = input.startsWith("/") ? input : `/${input}`;
	const normalized = posixPath.normalize(absolute);
	return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/** True when `candidate` is `root` itself or lives beneath it. */
export function isInsidePath(root: string, candidate: string): boolean {
	const normalizedRoot = normalizeTargetPath(root);
	const normalizedCandidate = normalizeTargetPath(candidate);
	if (normalizedRoot === "/") {
		return true;
	}
	return (
		normalizedCandidate === normalizedRoot ||
		normalizedCandidate.startsWith(`${normalizedRoot}/`)
	);
}

/** Frame markers used to keep machine-readable metadata unambiguous next to raw file bodies. */
export const FRAME_META_PREFIX = "CLINE_META\t";
export const FRAME_BODY_BEGIN = "\nCLINE_BODY_BEGIN\n";
export const FRAME_ERROR_PREFIX = "CLINE_ERR\t";

export interface ParsedFrame {
	kind: "meta" | "error";
	fields: string[];
	body?: string;
}

/**
 * Parse a `<TAB>`-delimited metadata header followed by an optional verbatim
 * body. Only the first line is interpreted, so file content that happens to look
 * like a marker cannot spoof the header.
 */
export function parseFrame(stdout: string): ParsedFrame | undefined {
	if (stdout.startsWith(FRAME_ERROR_PREFIX)) {
		const [head] = stdout.split("\n", 1);
		return { kind: "error", fields: (head ?? "").slice(FRAME_ERROR_PREFIX.length).split("\t") };
	}
	if (!stdout.startsWith(FRAME_META_PREFIX)) {
		return undefined;
	}
	const headerEnd = stdout.indexOf("\n");
	const head = headerEnd === -1 ? stdout : stdout.slice(0, headerEnd);
	const fields = head.slice(FRAME_META_PREFIX.length).split("\t");
	if (headerEnd === -1) {
		return { kind: "meta", fields };
	}
	const beginMarker = "\nCLINE_BODY_BEGIN\n";
	if (!stdout.startsWith(beginMarker, headerEnd)) {
		return { kind: "meta", fields };
	}
	return { kind: "meta", fields, body: stdout.slice(headerEnd + beginMarker.length) };
}

/**
 * Build the shell fragment that emits a meta frame plus a verbatim body.
 *
 * Fields are double-quoted so shell variables in them expand (`d=$d`, `s=$s`),
 * which single quoting would silently freeze as literal text. Because expanding
 * means evaluating, only this module's own fixed strings may reach here: any
 * command substitution or backtick in a field is rejected rather than run.
 */
export function frameEmit(fields: readonly string[]): string {
	for (const field of fields) {
		if (field.includes("`") || field.includes("$(")) {
			throw new Error(`frameEmit refuses dynamic field content: ${field}`);
		}
	}
	const joined = fields.join("\t");
	const escaped = joined.replace(/\\/g, "\\\\").replace(/"/g, `\\"`);
	return `printf 'CLINE_META\\t%s\\n' "${escaped}"`;
}

/**
 * Emit the marker that separates machine metadata from a verbatim body. Only
 * scripts that actually stream content need it; keeping it out of `frameEmit`
 * means a body-less frame can never be mistaken for one that has content.
 */
export function frameBodyBegin(): string {
	return `printf 'CLINE_BODY_BEGIN\\n'`;
}

/** Emit an error frame with a stable machine-readable reason code. */
export function frameError(code: string): string {
	return `printf 'CLINE_ERR\\t%s\\n' ${shq(code)}`;
}
