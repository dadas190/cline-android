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
