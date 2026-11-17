/**
 * The partial-message channel: streamed rows go out one at a time, not inside a snapshot.
 *
 * Streaming text used to ride on `StateService/subscribeToState`: every coalesced delta patched
 * `clineMessages`, and the store re-serialized the whole conversation across Javet into the WebView for
 * each repaint. Measured on device, the provider flushes roughly 20 tokens at a time, so a phone paid
 * for the entire transcript per update while VS Code pushed one row per update over
 * `UiService/subscribeToPartialMessage` — the difference between typing you can read and choppy blocks.
 *
 * The webview already treats this channel and snapshots as two unordered feeds of the same conversation
 * (`chat-view/messageReducer.ts`: merge by `ts`, fence by `epoch`, keep the higher `seq`), so a row
 * published here must carry the current epoch — an unstamped row reads as epoch 0 to that reducer and is
 * dropped as stale once any task has raised the fence. `seq` comes from the adapter's own monotonic
 * counter, so a snapshot never supersedes a fresher partial by accident, and the row that closes a
 * streamed block is stamped ahead of it.
 */

import type { HostClineMessage } from "./display-mapping";

export class PartialMessageBus {
	private listeners = new Set<(row: HostClineMessage) => void>();

	/** Open subscriptions. The adapter falls back to state patches while there are none. */
	get subscriberCount(): number {
		return this.listeners.size;
	}

	subscribe(listener: (row: HostClineMessage) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Fan rows out to every open subscription, oldest first. Returns how many listeners were fed. */
	publish(rows: readonly HostClineMessage[]): number {
		if (rows.length === 0 || this.listeners.size === 0) {
			return 0;
		}
		for (const listener of [...this.listeners]) {
			for (const row of rows) {
				listener(row);
			}
		}
		return this.listeners.size;
	}
}
