/**
 * Shared test wiring: an `ExecutionBackend` bound to a `FakeTarget`, so backend
 * tests exercise real composed shell scripts without a device.
 */

import type { ShellChannel } from "../../src/exec/channel";
import { TermuxRunCommandBackend } from "../../src/exec/termux";
import type { ExecutionTargetProfile } from "../../src/exec/types";
import { FakeTarget } from "./minishell";

export const TEST_WORKSPACE = "/home/claude/projects/app";

/** The backend wraps commands in `timeout N sh -c '…'`; the fake runs the inside. */
export function unwrapTimeout(command: string): string {
	const match = /^timeout (\d+) sh -c '([\s\S]*)'$/.exec(command);
	if (!match) {
		return command;
	}
	return (match[2] ?? "").replace(/'\\''/g, "'");
}

export function makeBackend(
	target: FakeTarget,
	options: {
		maxOutputBytes?: number;
		maxInputBytes?: number;
		workspaceRoot?: string;
		/** Sees every script the backend generates (already unwrapped from `timeout … sh -c`), for syntax checks. */
		onCommand?: (script: string) => void;
	} = {},
): TermuxRunCommandBackend {
	const channel: ShellChannel = {
		name: "fake-termux",
		run: async (request) => {
			const script = unwrapTimeout(request.command);
			options.onCommand?.(script);
			const result = target.run(script, request.cwd ?? "/");
			return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
		},
	};
	const profile: ExecutionTargetProfile = {
		id: "termux-test",
		name: "Termux (test)",
		kind: "termux",
		workspaceRoot: options.workspaceRoot ?? TEST_WORKSPACE,
		createdAtMs: 0,
		updatedAtMs: 0,
	};
	return new TermuxRunCommandBackend({
		profile,
		channel,
		...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
		...(options.maxInputBytes !== undefined ? { maxInputBytes: options.maxInputBytes } : {}),
	});
}
