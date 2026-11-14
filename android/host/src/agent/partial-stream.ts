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
	 */
	end(kind: StreamKind, finalText?: string): void {
		if (typeof finalText === "string") {
			this.buffer.set(kind, finalText);
		}
		this.drop(kind);
		this.flushNow();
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
