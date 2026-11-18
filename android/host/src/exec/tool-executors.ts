/**
 * Adapter from an `ExecutionBackend` to the SDK's `ToolExecutors` shape.
 *
 * This is the seam that lets ClineCore run its agent loop on the phone while
 * every world-touching tool call lands on Termux / a proot distro / an SSH host.
 * The executor signatures below mirror
 * `sdk/packages/core/src/extensions/tools/types.ts` structurally so this package
 * stays dependency-free; `src/agent/cline-core-adapter.ts` is the only file that
 * imports the SDK directly, and TypeScript checks compatibility there at bundle
 * time.
 */

import { shqAll } from "./shell";
import type { ApplyPatchCallContext } from "./patch-fs";
import type { HostWebFetchExecutor } from "./web-fetch";
import { ExecutionTargetError, type ExecutionBackend } from "./types";

/** Mirrors `ReadFileRequest`. */
export interface ReadFileRequest {
	path: string;
	start_line?: number | null;
	end_line?: number | null;
}

/** Mirrors the SDK's string file-read result. */
export type FileReadResultContent = string;

/** Mirrors `StructuredCommandInput`: run an executable without shell parsing. */
export interface StructuredCommandInput {
	command: string;
	args?: string[] | null;
}

/** Mirrors `EditFileInput`. */
export interface EditFileInput {
	path: string;
	old_text?: string | null;
	new_text: string;
	insert_line?: number | null;
}

/**
 * The subset of `AgentToolContext` these executors use.
 *
 * No index signature on purpose: executor parameters are checked contravariantly, so the SDK's
 * `AgentToolContext` must be assignable to this type — and an interface is never assignable to a
 * type with a string index signature. Adding `[key: string]: unknown` here therefore breaks every
 * executor at the SDK boundary (`check:sdk-conformance` reports it on `readFile`).
 */
export interface ToolExecutorContext {
	cwd?: string;
}

/** Mirrors the `ToolExecutors` keys this host implements. */
export interface RemoteToolExecutors {
	readFile: (request: ReadFileRequest, context: ToolExecutorContext) => Promise<FileReadResultContent>;
	search: (query: string, cwd: string, context: ToolExecutorContext) => Promise<string>;
	bash: (
		command: string | StructuredCommandInput,
		cwd: string,
		context: ToolExecutorContext,
	) => Promise<string>;
	editor: (input: EditFileInput, cwd: string, context: ToolExecutorContext) => Promise<string>;
	/**
	 * `apply_patch`, built from the core bundle's patch engine over a filesystem that reads and writes on the target
	 * (`src/exec/patch-fs.ts`). Optional for the same reason `webFetch` is: leaving it out does not remove the tool, it
	 * hands the SDK's own `node:fs` implementation to a workspace this process cannot write to. So the policy builder
	 * disables the tool when no executor is here (`buildAndroidToolPolicies({ applyPatch: false })`) rather than letting
	 * the built-in answer with an edit that lands in the app's private dir.
	 *
	 * The third parameter mirrors the SDK's `AgentToolContext` structurally; the patch engine ignores it, and the SDK is
	 * what supplies it at call time.
	 */
	applyPatch?: (input: { input: string }, cwd: string, context: ApplyPatchCallContext) => Promise<string>;
	/**
	 * Optional because it needs the network bridge rather than the execution target — see
	 * `src/exec/web-fetch.ts`. Omitting it does not remove the tool: the SDK spreads its own defaults over
	 * host executors, and the default `fetch_web_content` uses a global fetch that never settles here. So a
	 * host without a bridge must disable the tool by policy (`buildAndroidToolPolicies({ webFetch: false })`)
	 * instead of leaving it to the built-in.
	 */
	webFetch?: HostWebFetchExecutor;
}

const BINARY_NOTE = "[binary file: this tool reads text only; inspect it with a shell command]";

function toOptionalLine(value: number | null | undefined): number | undefined {
	if (value === null || value === undefined) {
		return undefined;
	}
	const parsed = Math.trunc(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Turn a target error into model-readable text instead of a stack trace. */
function describeError(error: unknown, path: string): string {
	if (error instanceof ExecutionTargetError) {
		switch (error.code) {
			case "not_found":
				return `File not found: ${path}`;
			case "is_directory":
				return `That path is a directory, not a file: ${path}`;
			case "too_large":
				return `File is too large to read in one call: ${path}. Use a line range.`;
			case "outside_workspace":
				return `Refusing to touch ${path}: it is outside the selected workspace root.`;
			case "channel_unavailable":
				return `Execution target unavailable: ${error.message}`;
			default:
				return error.message;
		}
	}
	return error instanceof Error ? error.message : String(error);
}

export function createRemoteToolExecutors(
	backend: ExecutionBackend,
	options?: { webFetch?: HostWebFetchExecutor; log?: (message: string) => void },
): RemoteToolExecutors {
	const log = options?.log;

	/**
	 * Report an outcome the model will see, and return it unchanged.
	 *
	 * These executors answer failures with text instead of throwing — correct for a tool result, misleading in a log,
	 * because a turn that hit one and worked around it left nothing behind: "why did `editor` fail on this workspace?"
	 * was unanswerable from Logcat after the fact. So every model-visible failure is logged with the same words the
	 * model got, and successful writes are logged too (they are the thing a later read is checked against).
	 */
	function failed(tool: string, detail: string): string {
		log?.(`${tool} failed: ${detail.slice(0, 300)}`);
		return detail;
	}

	return {
		// Web content does not come from the execution target, so it is passed in rather than derived.
		...(options?.webFetch ? { webFetch: options.webFetch } : {}),
		async readFile(request) {
			const startLine = toOptionalLine(request.start_line);
			const endLine = toOptionalLine(request.end_line);
			try {
				const result = await backend.readText(request.path, {
					...(startLine !== undefined ? { startLine } : {}),
					...(endLine !== undefined ? { endLine } : {}),
				});
				if (result.binary) {
					return `${BINARY_NOTE} (${result.sizeBytes} bytes)`;
				}
				if (result.truncated) {
					const nextStart = (startLine ?? 1) + result.content.split("\n").length;
					return `${result.content}\n\n[output truncated at the transport limit; continue with start_line=${nextStart} of ${result.totalLines} total lines]`;
				}
				return result.content;
			} catch (error) {
				return failed("read_files", describeError(error, request.path));
			}
		},

		async search(query, cwd) {
			const resolvedCwd = cwd || backend.profile.workspaceRoot;
			try {
				const matches = await backend.search(query, resolvedCwd);
				return matches.trim() ? matches : `No matches found for "${query}" in ${resolvedCwd}.`;
			} catch (error) {
				return failed("search_codebase", describeError(error, resolvedCwd));
			}
		},

		async bash(command, cwd) {
			// Structured input bypasses the shell, so quote each argv element here.
			const line =
				typeof command === "string"
					? command
					: shqAll([command.command, ...(command.args ?? [])]);
			try {
				const result = await backend.exec({
					command: line,
					...(cwd ? { cwd } : {}),
				});
				const parts: string[] = [];
				if (result.stdout) {
					parts.push(result.stdout.replace(/\n$/, ""));
				}
				if (result.stderr) {
					parts.push(`stderr:\n${result.stderr.replace(/\n$/, "")}`);
				}
				if (result.truncated) {
					parts.push("[output truncated at the transport limit]");
				}
				if (result.exitCode !== 0) {
					parts.push(`(command exited with code ${result.exitCode})`);
				}
				return parts.join("\n") || "(no output)";
			} catch (error) {
				return failed("run_commands", describeError(error, cwd || backend.profile.workspaceRoot));
			}
		},

		async editor(input) {
			const target = input.path;
			const oldText = input.old_text ?? undefined;
			const insertLine = toOptionalLine(input.insert_line);
			try {
				if (oldText !== undefined) {
					const text = new TextDecoder().decode(await backend.readBytes(target));
					const first = text.indexOf(oldText);
					if (first === -1) {
						return failed("editor", `Failed to edit ${target}: old_text was not found. Read the file and copy the exact surrounding text.`);
					}
					if (text.indexOf(oldText, first + 1) !== -1) {
						return failed("editor", `Failed to edit ${target}: old_text matches more than once. Include more surrounding context so it is unique.`);
					}
					const updated = `${text.slice(0, first)}${input.new_text}${text.slice(first + oldText.length)}`;
					await backend.writeBytes(target, new TextEncoder().encode(updated));
					log?.(`editor wrote ${target} (${updated.length} chars)`);
					return `Edited ${target}`;
				}

				if (insertLine !== undefined) {
					const existing = await backend.stat(target);
					if (!existing.exists) {
						return failed("editor", `Failed to insert into ${target}: file does not exist. Omit insert_line to create it.`);
					}
					const text = new TextDecoder().decode(await backend.readBytes(target));
					const endsWithNewline = text.endsWith("\n");
					const lines = endsWithNewline ? text.slice(0, -1).split("\n") : text.split("\n");
					const at = Math.min(Math.max(insertLine - 1, 0), lines.length);
					const inserted = [...lines.slice(0, at), ...input.new_text.split("\n"), ...lines.slice(at)];
					await backend.writeBytes(
						target,
						new TextEncoder().encode(inserted.join("\n") + (endsWithNewline ? "\n" : "")),
					);
					log?.(`editor inserted into ${target} at line ${insertLine}`);
					return `Inserted ${input.new_text.split("\n").length} line(s) into ${target} at line ${insertLine}`;
				}

				const existing = await backend.stat(target);
				if (existing.exists) {
					return failed("editor", `Refusing to overwrite ${target}: it already exists. Provide old_text to replace part of it, or insert_line to insert.`);
				}
				await backend.writeBytes(target, new TextEncoder().encode(input.new_text));
				log?.(`editor created ${target} (${input.new_text.length} chars)`);
				return `Created ${target}`;
			} catch (error) {
				return failed("editor", describeError(error, target));
			}
		},
	};
}
