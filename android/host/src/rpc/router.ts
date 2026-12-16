/**
 * Minimal RPC router for the webview bridge.
 *
 * Mirrors how the standalone gRPC hosts behave: unary calls answer with a single
 * frame; streams answer with many frames and terminate with `is_streaming: false`.
 * The end-of-stream frame intentionally carries no `message`, which is what the
 * webview's other standalone hosts (JetBrains) already send — the client treats a
 * frame without message/error as a console warning, then closes on the flag.
 */

import {
	grpcError,
	grpcResponse,
	grpcStreamFrame,
	type HostInbound,
	type HostOutbound,
} from "../protocol";

export interface HandlerContext {
	requestId: string;
	/** Aborted when the webview sends `grpc_request_cancel`. */
	signal: AbortSignal;
}

export type UnaryHandler = (message: any, context: HandlerContext) => unknown | Promise<unknown>;

export type StreamHandler = (
	message: any,
	emit: (payload: unknown) => void,
	context: HandlerContext,
) => Promise<void> | void;

/**
 * Handlers register under the bare service name (`StateService`); the generated webview client sends
 * the fully-qualified proto name (`cline.StateService`, from `package cline;` in `proto/`). Normalizing
 * both sides to the bare name is what makes one registration answer both spellings — without it every
 * real request from the page failed with "No streaming handler for cline.StateService/…".
 */
function key(service: string, method: string): string {
	const bare = service.slice(service.lastIndexOf(".") + 1);
	return `${bare || service}/${method}`;
}

export class RpcRouter {
	private readonly unaryHandlers = new Map<string, UnaryHandler>();
	private readonly streamHandlers = new Map<string, StreamHandler>();
	private readonly activeStreams = new Map<string, AbortController>();
	/**
	 * Stream key (service/method) → request_id of its latest streaming registration. The app holds
	 * exactly one page at a time (MainActivity keeps a single WebView and swaps it on rebuild), so a
	 * second registration under the same key can only come from a new page — and the old page's
	 * renderer died without ever sending `grpc_request_cancel`. Tracking the latest per key is what
	 * lets the replacement below find and abort it.
	 */
	private readonly streamsByKey = new Map<string, string>();

	constructor(private readonly emit: (frame: HostOutbound) => void) {}

	registerUnary(service: string, method: string, handler: UnaryHandler): void {
		this.unaryHandlers.set(key(service, method), handler);
	}

	registerStream(service: string, method: string, handler: StreamHandler): void {
		this.streamHandlers.set(key(service, method), handler);
	}

	hasHandler(service: string, method: string): boolean {
		const id = key(service, method);
		return this.unaryHandlers.has(id) || this.streamHandlers.has(id);
	}

	async handle(inbound: HostInbound): Promise<void> {
		if (inbound.type === "grpc_request_cancel") {
			const requestId = inbound.grpc_request_cancel?.request_id;
			if (requestId) {
				this.activeStreams.get(requestId)?.abort();
				this.activeStreams.delete(requestId);
			}
			return;
		}

		const request = inbound.grpc_request;
		if (!request?.request_id) {
			return;
		}
		const id = key(request.service, request.method);
		const controller = new AbortController();
		const context: HandlerContext = { requestId: request.request_id, signal: controller.signal };

		if (request.is_streaming) {
			const handler = this.streamHandlers.get(id);
			if (!handler) {
				this.emit(grpcError(`No streaming handler for ${id}`, request.request_id));
				return;
			}
			this.activeStreams.set(request.request_id, controller);
			// One page at a time: abort the previous registration of this stream before wiring the
			// new one. The previous page's renderer is gone (a rebuild never gets to cancel its
			// streams), and a handler left awaiting `untilAborted` keeps its subscription alive —
			// for the state stream that means a SnapshotEmitter that serializes the transcript's
			// delta and delivers frames to a renderer that no longer exists, once per patch, for
			// every rebuild since. Aborting runs the handler's `finally` (unsubscribing) and drops
			// its pending promise; the emit guard above already silences anything in flight.
			const previousId = this.streamsByKey.get(id);
			if (previousId !== undefined && previousId !== request.request_id) {
				this.activeStreams.get(previousId)?.abort();
				this.activeStreams.delete(previousId);
			}
			this.streamsByKey.set(id, request.request_id);
			// Payloads go out immediately with `is_streaming: true`. The client only
			// detaches its listener on `is_streaming: false`, and logs "message with no
			// response or error" for a frame carrying neither message nor error — so the
			// close frame carries an empty object. Streams here are long-lived and
			// normally end via cancellation, where the client has already removed its
			// listener and nothing is emitted at all.
			try {
				await handler(
					request.message,
					(payload) => {
						if (controller.signal.aborted) {
							return;
						}
						this.emit(grpcStreamFrame(payload, request.request_id, false));
					},
					context,
				);
				if (!controller.signal.aborted) {
					this.emit(grpcStreamFrame({}, request.request_id, true));
				}
			} catch (error) {
				this.emit(grpcError(describe(error), request.request_id));
			} finally {
				this.activeStreams.delete(request.request_id);
				// Only drop the key mapping if this stream is still the one it names — a
				// replacement already moved it to the newer request.
				if (this.streamsByKey.get(id) === request.request_id) {
					this.streamsByKey.delete(id);
				}
			}
			return;
		}

		const handler = this.unaryHandlers.get(id);
		if (!handler) {
			this.emit(grpcError(`No handler for ${id}`, request.request_id));
			return;
		}
		try {
			const result = await handler(request.message, context);
			this.emit(grpcResponse(result ?? {}, request.request_id));
		} catch (error) {
			this.emit(grpcError(describe(error), request.request_id));
		}
	}

	/** Abort every in-flight stream; used when the app is backgrounded or shuts down. */
	cancelAll(): void {
		for (const controller of this.activeStreams.values()) {
			controller.abort();
		}
		this.activeStreams.clear();
		this.streamsByKey.clear();
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Resolves when `signal` aborts (immediately if it already has). Subscription handlers
 * await this so the router keeps a stream open until the webview cancels it.
 */
export function untilAborted(signal: AbortSignal): Promise<void> {
	if (signal.aborted) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		signal.addEventListener("abort", () => resolve(), { once: true });
	});
}
