/**
 * Live text / reasoning rows while the model is still talking.
 *
 * The SDK streams deltas as `agent_event` envelopes whose inner event is
 * `content_start { contentType, text, accumulated }` — one per delta, not one per block (see
 * `sdk/packages/core/src/runtime/orchestration/runtime-event-adapter.ts`, which preserves that
 * legacy shape deliberately). `accumulated` is the running total for local sessions; hub-hosted
 * sessions send only the delta, so both cases are handled here exactly the way the desktop
 * translator does (`accumulated ?? buffer + chunk`).
 *
 * Rows are patched into host state rather than streamed per token: every patch re-serializes the
 * whole snapshot across Javet into the WebView, so updates are coalesced. `flushNow()` exists for
 * callers that are about to publish something that must not wait for the timer (a turn ending, a
 * tool row, an approval prompt).
 */

import type { HostClineMessage } from "./display-mapping";

export type StreamKind = "text" | "reasoning";

/** The `say` value the webview renders each kind with. */
const SAY_FOR_KIND: Record<StreamKind, string> = { text: "text", reasoning: "reasoning" };

export interface PartialStreamDeps {
	/** Strictly increasing, unique row ids — the same allocator the transcript uses. */
	nextTs(): number;
	/** Ship a snapshot. Called at most once per `coalesceMs` while deltas stream in. */
	onUpdate(): void;
	/**
	 * A block that just closed, once, as a complete row (`partial: false`) under the id it streamed
	 * under. The last coalesced frame is only a prefix of the paragraph, and dropping the row at close
	 * would leave that prefix on screen until the deferred transcript refresh commits the authoritative
	 * copy — long enough for a prompt row patched in between to land above it, and the webview pins a
	 * row where it first arrives and never moves it. The host ships it through the state snapshot — the
	 * same channel a card arrives on — so its pinning order against anything patched after it cannot be
	 * inverted by the partial channel's own buffering.
	 */
	onFinal?: (row: HostClineMessage) => void;
	/** Defaults to 80ms: smooth enough to read as typing, cheap enough for Javet. */
	coalesceMs?: number;
}

export class PartialStream {
	private rows: HostClineMessage[] = [];
	private buffer = new Map<StreamKind, string>();
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly deps: PartialStreamDeps) {}

	/** Apply one normalized delta. `accumulated` wins over `chunk` when the SDK provides it. */
	delta(kind: StreamKind, chunk?: string, accumulated?: string): void {
		const text = typeof accumulated === "string" ? accumulated : `${this.buffer.get(kind) ?? ""}${chunk ?? ""}`;
		this.buffer.set(kind, text);

		const existing = this.rows.find((row) => row.say === SAY_FOR_KIND[kind]);
		if (existing) {
			existing.text = text;
			existing.partial = true;
		} else {
			this.rows.push({ ts: this.deps.nextTs(), type: "say", say: SAY_FOR_KIND[kind], text, partial: true });
		}
		this.schedule();
	}

	/**
	 * The block finished. The row is dropped rather than finalized: the next transcript read
	 * produces the authoritative row for it, and keeping both would show the same paragraph twice.
	 *
	 * The completed paragraph goes out once on its way out the door, though: the screen only holds
	 * what was published, and the last coalesced frame is a prefix. Shipping the finished row here —
	 * synchronously, at its own id — is what keeps the paragraph whole and in place ahead of anything
	 * published next (a tool call that turns into an approval or question card).
	 */
	end(kind: StreamKind, finalText?: string): void {
		if (typeof finalText === "string") {
			this.buffer.set(kind, finalText);
		}
		const text = this.buffer.get(kind) ?? "";
		const say = SAY_FOR_KIND[kind];
		const row = this.rows.find((candidate) => candidate.say === say);
		this.drop(kind);
		// What is still live goes out first: the flush re-serializes the snapshot from the rows that
		// remain, so shipping the finished row after it makes this row the last word at close — a
		// snapshot published between the two would carry everything except the paragraph that just
		// finished, and the next thing patched after that would land above it.
		this.flushNow();
		if (text.length > 0) {
			// A block can close before its first coalesced frame ever fired (a fast reply, or a
			// provider that writes the whole paragraph in one part): mint the id then, so the finished
			// paragraph still reaches the screen under an id the transcript's copy can adopt.
			this.deps.onFinal?.(
				row !== undefined
					? { ...row, text, partial: false }
					: { ts: this.deps.nextTs(), type: "say", say, text, partial: false },
			);
		}
	}

	/** Rows currently streaming, in the order their kinds first appeared. */
	current(): readonly HostClineMessage[] {
		return this.rows;
	}

	/** Forget everything (new turn, abort, session stop). */
	reset(): void {
		this.rows = [];
		this.buffer.clear();
		this.cancelTimer();
	}

	private drop(kind: StreamKind): void {
		const say = SAY_FOR_KIND[kind];
		this.rows = this.rows.filter((row) => row.say !== say);
		this.buffer.delete(kind);
	}

	private schedule(): void {
		if (this.timer !== undefined) {
			return;
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.deps.onUpdate();
		}, this.deps.coalesceMs ?? 80);
	}

	private cancelTimer(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	/** Publish immediately, skipping the coalescing window. */
	flushNow(): void {
		this.cancelTimer();
		this.deps.onUpdate();
	}
}
