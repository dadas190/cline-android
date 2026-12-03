/**
 * How a streamed chat row must arrive, so its kind survives decoding.
 *
 * `UiService/subscribeToPartialMessage` is declared in `proto/cline/ui.proto` as a stream of `ClineMessage`, and on this
 * platform every frame goes through the generated `ClineMessage.fromJSON` before `ExtensionStateContext` hands it to
 * `convertProtoToClineMessage`. Enum fields therefore have to be proto JSON — the `SCREAMING_SNAKE` name or the number.
 * Anything else decodes as `UNRECOGNIZED`, and the converter only copies `say`/`ask` when `type` came out SAY/ASK, so an
 * unrecognized kind is dropped rather than passed through.
 *
 * That decoder is why the Android host encodes rows before publishing them (`android/host/src/agent/partial-wire.ts`).
 * Its app-shaped row — the shape that works inside a state snapshot, which travels as one JSON string this page parses
 * itself and never gives to a decoder — used to come straight down this stream. `ChatRow` then fell through to its
 * `default:` branch and rendered the text as ordinary markdown: thinking streamed as the answer, collapsing into a
 * "Thinking…" block only when the next snapshot replaced the row under the same `ts`. Both halves are pinned here so the
 * two shapes cannot be confused again from either side.
 */

import { ClineMessage as ProtoClineMessage } from "@shared/proto/cline/ui"
import { convertProtoToClineMessage } from "@shared/proto-conversions/cline-message"
import { describe, expect, it } from "vitest"

/** Decode a frame exactly as `grpc-client-base.ts` does for a `"json"` platform, then convert it for the reducer. */
function receiveFrame(frame: Record<string, unknown>) {
	return convertProtoToClineMessage(ProtoClineMessage.fromJSON(frame as never))
}

describe("streamed row frames", () => {
	it("keeps reasoning inside the thinking block while it streams", () => {
		const message = receiveFrame({
			ts: 100,
			type: "SAY",
			say: "REASONING",
			text: "counting to ten",
			partial: true,
			seq: 4,
			epoch: 2,
		})

		// `say: "reasoning"` is what makes ChatRow render ThinkingRow (expanded, shimmering) instead of a markdown
		// paragraph, and `partial` is what keeps it open until the block ends.
		expect(message).toMatchObject({
			ts: 100,
			type: "say",
			say: "reasoning",
			text: "counting to ten",
			partial: true,
			seq: 4,
			epoch: 2,
		})
	})

	it("keeps an answer row an answer row", () => {
		const message = receiveFrame({ ts: 101, type: "SAY", say: "TEXT", text: "Seven.", partial: true, seq: 5, epoch: 2 })
		expect(message.say).toBe("text")
	})

	it("drops the kind of an app-shaped frame — the payload that caused the bug", () => {
		const message = receiveFrame({
			ts: 100,
			type: "say",
			say: "reasoning",
			text: "counting to ten",
			partial: true,
			seq: 4,
			epoch: 2,
		})

		expect(message.type).toBe("say")
		expect(message.say).toBeUndefined()
		// The text still arrives, which is exactly why this failed silently: the words showed up, in the wrong block.
		expect(message.text).toBe("counting to ten")
	})
})
