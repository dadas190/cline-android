/**
 * The wire spelling of one streamed chat row.
 *
 * `UiService/subscribeToPartialMessage` is declared in `apps/vscode/proto/cline/ui.proto` as a stream of
 * `ClineMessage`, and the webview decodes every frame with the generated decoder
 * (`webview-ui/src/services/grpc-client.ts`). On this platform that decoder is real: `messageEncoding` is `"json"`
 * (`webview-ui/src/config/platform-configs.json`), so `grpc-client-base.ts` runs each payload through
 * `ClineMessage.fromJSON`, which understands **proto JSON** — enum fields as their `SCREAMING_SNAKE` names or numbers.
 *
 * A value it does not recognize is not passed through: protobufjs assigns the enum's `UNRECOGNIZED` (-1), and the page's
 * `convertProtoToClineMessage` (`src/shared/proto-conversions/cline-message.ts`) then drops both `say` and `ask` — it
 * only copies them when `type` decodes to SAY or ASK, which -1 never is. So the app-shaped rows this host uses
 * everywhere else (`{ type: "say", say: "reasoning" }`, which do work inside a state snapshot, because that travels as
 * one JSON string the page parses itself and never hands to a decoder) arrive at `ChatRow` with no kind at all. Its
 * `default:` branch renders `message.text` through `MarkdownRow`: **reasoning streamed as ordinary reply text**, then
 * collapsing into a "Thinking" block when the next snapshot replaced the row under the same `ts`.
 *
 * So rows are encoded here on their way out, and only this channel uses them — snapshots stay app-shaped. Nothing
 * typechecks the two sides (the host bundle cannot import the page's generated code, and CI installs only
 * `android/host`'s dependencies), so `test/partial-wire.test.ts` reads `ui.proto` as text and fails if a name here is
 * not an enum member there.
 */

import type { HostClineMessage } from "./display-mapping";

/** A frame of `UiService/subscribeToPartialMessage`, in the shape `ClineMessage.fromJSON` accepts. */
export interface PartialMessageWire {
	ts: number;
	type: "SAY" | "ASK";
	say?: string;
	ask?: string;
	text?: string;
	partial?: boolean;
	seq?: number;
	epoch?: number;
}

/**
 * The host's `say` values in `ClineSay` spelling. Exported for the drift guard, not for general use.
 *
 * Note the `_SAY` suffixes: proto names a few say kinds after their ask counterpart (`COMMAND` is the approval prompt,
 * `COMMAND_SAY` the row announcing one), so uppercasing the app string is not enough — it works for `text`, `error` and
 * `user_feedback` and silently fails for those, which is worse than a table because it looks correct.
 */
export const SAY_ON_WIRE: Record<string, string> = {
	task: "TASK",
	text: "TEXT",
	reasoning: "REASONING",
	command: "COMMAND_SAY",
	command_output: "COMMAND_OUTPUT_SAY",
	tool: "TOOL_SAY",
	user_feedback: "USER_FEEDBACK",
	error: "ERROR",
	completion_result: "COMPLETION_RESULT_SAY",
	plan_completion_result: "PLAN_COMPLETION_RESULT",
	// The usage row behind the context meter (see display-mapping.ts). It travels in snapshots, not the
	// partial channel, but the table covers every say the host puts on a row — an unmapped kind would ride
	// the wire in its app spelling, which the page's decoder cannot read.
	api_req_started: "API_REQ_STARTED",
	// Compaction dividers and the info rows status notices fall through to (see compaction-rows.ts).
	// Like the usage row above, they travel in state snapshots rather than the partial channel — but
	// the table covers every say the host puts on a row, and both are real `ClineSay` members.
	compaction: "COMPACTION",
	info: "INFO",
};

/** The host's `ask` values in `ClineAsk` spelling. No ask travels the partial channel today; kept so a future one does not silently lose its kind. */
export const ASK_ON_WIRE: Record<string, string> = {
	followup: "FOLLOWUP",
	command: "COMMAND",
	tool: "TOOL",
};

/**
 * Encode one transcript row for the partial-message stream.
 *
 * A kind that is in neither table travels verbatim rather than being guessed at: the page will not name it either, so
 * its row falls through `ChatRow`'s default branch exactly as it did before this module existed, instead of being
 * relabelled as something it is not.
 */
export function partialMessageWire(row: HostClineMessage): PartialMessageWire {
	const frame: PartialMessageWire = { ts: row.ts, type: row.type === "ask" ? "ASK" : "SAY" };
	const kind = row.type === "ask" ? row.ask : row.say;
	if (kind !== undefined) {
		if (frame.type === "ASK") {
			frame.ask = ASK_ON_WIRE[kind] ?? kind;
		} else {
			frame.say = SAY_ON_WIRE[kind] ?? kind;
		}
	}
	if (row.text !== undefined) {
		frame.text = row.text;
	}
	if (row.partial !== undefined) {
		frame.partial = row.partial;
	}
	// Both fence fields are in `ClineMessage`, so they survive the decode — and the page's reducer needs them: a frame
	// without an epoch reads as epoch 0 and is dropped as stale.
	if (row.seq !== undefined) {
		frame.seq = row.seq;
	}
	if (row.epoch !== undefined) {
		frame.epoch = row.epoch;
	}
	return frame;
}
