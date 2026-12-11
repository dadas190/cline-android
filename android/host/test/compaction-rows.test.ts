/**
 * The host's compaction notice parsing against the CLI's parser (the desktop's and the CLI's
 * produce the same divider rows — the Android host must not be the odd one out).
 *
 * Each case here mirrors a notice the SDK's compaction actually emits
 * (`sdk/packages/core/src/extensions/context/compaction.ts`): `kind`/`reason` carry
 * `auto_compaction`, `manual_compaction` or `overflow_recovery_compaction`, and `phase` is
 * `started` / `completed` / `skipped` on the ones that become dividers.
 */
import { describe, expect, it } from "bun:test";
import {
	COMPACTION_FAILURE_MESSAGE,
	COMPACTION_NO_MESSAGES_MESSAGE,
	COMPACTION_NO_TASK_MESSAGE,
	COMPACTION_TURN_RUNNING_MESSAGE,
	COMPACTION_UNSUPPORTED_MESSAGE,
	buildCompactionRow,
	buildInfoRow,
	isInternalStatusNotice,
	parseCompactionNoticeMetadata,
} from "../src/agent/compaction-rows";

describe("parseCompactionNoticeMetadata", () => {
	it("reads the auto compaction divider's lifecycle", () => {
		expect(parseCompactionNoticeMetadata({ kind: "auto_compaction", phase: "started" })).toEqual({
			mode: "auto",
			status: "started",
		});
		expect(
			parseCompactionNoticeMetadata({
				kind: "auto_compaction",
				reason: "auto_compaction",
				phase: "completed",
				tokensBefore: 120_000,
				tokensAfter: 40_000,
				messagesBefore: 84,
				messagesAfter: 12,
			}),
		).toEqual({
			mode: "auto",
			status: "completed",
			tokensBefore: 120_000,
			tokensAfter: 40_000,
			messagesBefore: 84,
			messagesAfter: 12,
		});
		expect(parseCompactionNoticeMetadata({ kind: "auto_compaction", phase: "skipped" })).toEqual({
			mode: "auto",
			status: "skipped",
		});
	});

	it("marks the manual compaction divider as manual", () => {
		expect(parseCompactionNoticeMetadata({ kind: "manual_compaction", phase: "started" })).toEqual({
			mode: "manual",
			status: "started",
		});
		expect(
			parseCompactionNoticeMetadata({
				kind: "manual_compaction",
				phase: "completed",
				messagesBefore: 10,
				messagesAfter: 3,
			}),
		).toEqual({ mode: "manual", status: "completed", messagesBefore: 10, messagesAfter: 3 });
	});

	it("falls back to `reason` when `kind` is absent, the way the CLI does", () => {
		expect(parseCompactionNoticeMetadata({ reason: "manual_compaction", phase: "started" })).toEqual({
			mode: "manual",
			status: "started",
		});
	});

	it("drops the overflow-recovery compaction the desktop leaves to the info row", () => {
		// The CLI parser rejects it and the desktop translator lets it fall through to `say: "info"`;
		// matching here keeps the phone's transcript identical to the desktop's.
		expect(parseCompactionNoticeMetadata({ kind: "overflow_recovery_compaction", phase: "started" })).toBeUndefined();
		expect(parseCompactionNoticeMetadata({ kind: "compaction_budget_emergency", phase: "started" })).toBeUndefined();
	});

	it("drops the budget-adjusted diagnostic, which carries no phase at all", () => {
		expect(
			parseCompactionNoticeMetadata({
				kind: "compaction_budget_emergency",
				reason: "compaction_budget_emergency",
				iteration: 3,
				policyIntent: "protect_recent",
			}),
		).toBeUndefined();
	});

	it("drops non-compaction phases and junk payloads", () => {
		expect(parseCompactionNoticeMetadata({ kind: "auto_compaction", phase: "failed" })).toBeUndefined();
		expect(parseCompactionNoticeMetadata({ kind: "auto_compaction" })).toBeUndefined();
		expect(parseCompactionNoticeMetadata(undefined)).toBeUndefined();
		expect(parseCompactionNoticeMetadata("auto_compaction")).toBeUndefined();
		expect(parseCompactionNoticeMetadata({})).toBeUndefined();
	});

	it("omits counters that are not finite numbers, the way the CLI does", () => {
		const parsed = parseCompactionNoticeMetadata({
			kind: "auto_compaction",
			phase: "completed",
			tokensBefore: "120000",
			tokensAfter: Number.NaN,
			messagesBefore: 84,
		});
		expect(parsed).toEqual({ mode: "auto", status: "completed", messagesBefore: 84 });
	});
});

describe("isInternalStatusNotice", () => {
	it("drops exactly the one diagnostic the desktop drops", () => {
		expect(isInternalStatusNotice("compaction-budget-adjusted")).toBe(true);
		expect(isInternalStatusNotice("auto-compacting")).toBe(false);
		expect(isInternalStatusNotice(undefined)).toBe(false);
	});
});

describe("the rows the webview's CompactionRow parses", () => {
	it("carries the info as JSON text on a say:compaction row", () => {
		const row = buildCompactionRow(
			{ status: "completed", mode: "manual", messagesBefore: 10, messagesAfter: 3 },
			1_700_000_000_000,
		);
		expect(row).toEqual({
			ts: 1_700_000_000_000,
			type: "say",
			say: "compaction",
			text: JSON.stringify({
				status: "completed",
				mode: "manual",
				messagesBefore: 10,
				messagesAfter: 3,
			}),
		});
		// The webview's parseCompactionInfo accepts exactly this shape.
		const parsed = JSON.parse(row.text ?? "");
		expect(parsed).toMatchObject({ status: "completed", mode: "manual" });
	});

	it("renders every notice status the divider knows", () => {
		for (const status of ["started", "completed", "skipped", "failed", "cancelled"] as const) {
			const row = buildCompactionRow({ status, mode: "auto" }, 1);
			expect(JSON.parse(row.text ?? "").status).toBe(status);
		}
	});

	it("puts notice fall-through text on a say:info row", () => {
		expect(buildInfoRow("some future status", 2)).toEqual({
			ts: 2,
			type: "say",
			say: "info",
			text: "some future status",
		});
	});
});

describe("the coordinator's user-facing sentences", () => {
	it("matches SdkCompactionCoordinator verbatim", () => {
		// `apps/vscode/src/sdk/sdk-compaction-coordinator.ts` — a refusal that reads differently on
		// the phone than on the desktop is the drift this repo's parity tests exist to prevent.
		expect(COMPACTION_TURN_RUNNING_MESSAGE).toBe(
			"Cannot compact while a response is in progress. Try again once the current turn finishes.",
		);
		expect(COMPACTION_UNSUPPORTED_MESSAGE).toBe(
			"Compaction is not supported by this runtime yet. Please update Cline and try again.",
		);
		expect(COMPACTION_FAILURE_MESSAGE).toBe("Couldn't compact the conversation. Please try again.");
		expect(COMPACTION_NO_TASK_MESSAGE).toBe("There is no task to compact.");
		expect(COMPACTION_NO_MESSAGES_MESSAGE).toBe("No messages to compact.");
	});
});