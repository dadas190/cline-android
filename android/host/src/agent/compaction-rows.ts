/**
 * Compaction status rows: the host-side mirror of the desktop's compaction UI.
 *
 * The SDK reports context-compaction progress as `notice`-type `AgentEvent`s (status
 * notices with a `kind`/`phase` metadata payload). The desktop message translator turns
 * them into `say: "compaction"` divider rows that update in place (same `ts`) from
 * "started" to their terminal state, drops one internal diagnostic, and lets every
 * other notice fall through to an info row (`apps/vscode/src/sdk/message-translator.ts`,
 * `case "notice"`). This module keeps that exact contract for the Android host:
 *
 *  - {@link parseCompactionNoticeMetadata} mirrors the CLI's parser
 *    (`apps/cli/src/tui/utils/compaction-status.ts`) field for field, so a notice the
 *    desktop renders as a divider renders here too, and nothing else does.
 *  - {@link buildCompactionRow} produces the same JSON payload
 *    (`ClineCompactionInfo` in `apps/vscode/src/shared/ExtensionMessage.ts`) the webview's
 *    `CompactionRow.tsx` parses — the row component is platform-agnostic and already ships
 *    inside the APK.
 *  - The message constants mirror `SdkCompactionCoordinator`
 *    (`apps/vscode/src/sdk/sdk-compaction-coordinator.ts`) so a refusal reads identically.
 */

import type { HostClineMessage } from "./display-mapping";

/**
 * The divider payload, mirroring `ClineCompactionInfo`. `status: "failed"`/`"cancelled"`
 * never arrive from the SDK — they are what the host writes when a turn ends (or the
 * compaction throws) while a "started" divider is still open.
 */
export interface HostCompactionInfo {
	status: "started" | "completed" | "skipped" | "failed" | "cancelled";
	mode: "auto" | "manual";
	tokensBefore?: number;
	tokensAfter?: number;
	messagesBefore?: number;
	messagesAfter?: number;
}

/**
 * Status notices the desktop drops on the floor: diagnostics with no user-facing copy.
 * Kept in step with `INTERNAL_STATUS_NOTICES` in `message-translator.ts`.
 */
const INTERNAL_STATUS_NOTICES: ReadonlySet<string> = new Set(["compaction-budget-adjusted"]);

/** True when a status notice is an internal diagnostic the UI must not show. */
export function isInternalStatusNotice(message: string | undefined): boolean {
	return INTERNAL_STATUS_NOTICES.has(message ?? "");
}

function asFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Extract a compaction divider payload from a status notice's metadata, or `undefined`
 * for anything that is not a compaction notice. Mirrors the CLI's
 * `parseCompactionNoticeMetadata` (and the desktop translator's use of it): only the
 * `auto_compaction` / `manual_compaction` kinds with a `started`/`completed`/`skipped`
 * phase qualify. An overflow-recovery compaction (`overflow_recovery_compaction`) is
 * deliberately not matched — the desktop lets those fall through to the info row, and
 * matching here would diverge instead of converging.
 */
export function parseCompactionNoticeMetadata(metadata: unknown): HostCompactionInfo | undefined {
	if (!metadata || typeof metadata !== "object") {
		return undefined;
	}
	const record = metadata as Record<string, unknown>;
	if (record.phase !== "started" && record.phase !== "completed" && record.phase !== "skipped") {
		return undefined;
	}
	const kind = record.kind ?? record.reason;
	if (kind !== "auto_compaction" && kind !== "manual_compaction") {
		return undefined;
	}
	const mode: HostCompactionInfo["mode"] = kind === "manual_compaction" ? "manual" : "auto";
	if (record.phase === "started") {
		return { mode, status: "started" };
	}
	if (record.phase === "skipped") {
		return { mode, status: "skipped" };
	}
	return {
		mode,
		status: "completed",
		tokensBefore: asFiniteNumber(record.tokensBefore),
		tokensAfter: asFiniteNumber(record.tokensAfter),
		messagesBefore: asFiniteNumber(record.messagesBefore),
		messagesAfter: asFiniteNumber(record.messagesAfter),
	};
}

/**
 * The `say: "compaction"` divider row for a compaction status payload — the same message
 * the desktop's `buildCompactionMessage` produces, down to the JSON-encoded `text`.
 */
export function buildCompactionRow(info: HostCompactionInfo, ts: number): HostClineMessage {
	return {
		ts,
		type: "say",
		say: "compaction",
		text: JSON.stringify(info),
	};
}

/** The `say: "info"` row every non-compaction notice falls through to (desktop parity). */
export function buildInfoRow(text: string, ts: number): HostClineMessage {
	return {
		ts,
		type: "say",
		say: "info",
		text,
	};
}

/*
 * User-facing sentences, verbatim from `SdkCompactionCoordinator`. The webview renders
 * `say: "info"` rows as markdown text, so these are what a refusal reads like on a phone.
 */
export const COMPACTION_TURN_RUNNING_MESSAGE =
	"Cannot compact while a response is in progress. Try again once the current turn finishes.";
export const COMPACTION_UNSUPPORTED_MESSAGE =
	"Compaction is not supported by this runtime yet. Please update Cline and try again.";
export const COMPACTION_FAILURE_MESSAGE = "Couldn't compact the conversation. Please try again.";
export const COMPACTION_NO_TASK_MESSAGE = "There is no task to compact.";
export const COMPACTION_NO_MESSAGES_MESSAGE = "No messages to compact.";