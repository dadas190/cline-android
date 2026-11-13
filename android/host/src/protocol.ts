/**
 * Wire protocol between the reused VS Code webview UI and this host.
 *
 * The webview's `grpc-client-base.ts` speaks JSON over `window.postMessage` when
 * `__PLATFORM__ === "standalone"`. These envelopes mirror it exactly, so the UI
 * needs no changes: requests arrive as `grpc_request`, we answer with one or more
 * `grpc_response` frames, and a stream ends only when a frame sets
 * `is_streaming: false`.
 */

export interface GrpcRequest {
	service: string;
	method: string;
	message: unknown;
	request_id: string;
	is_streaming?: boolean;
}

export interface GrpcRequestCancel {
	request_id: string;
}

/**
 * One frame back to the webview. A frame must carry `message` or `error`: the
 * client logs "message with no response or error" for a bare end-of-stream, so
 * hosts attach the final payload and flip `is_streaming` off on that same frame.
 */
export interface GrpcResponseFrame {
	request_id: string;
	message?: unknown;
	error?: string;
	is_streaming?: boolean;
}

export type HostOutbound = { type: "grpc_response"; grpc_response: GrpcResponseFrame };
export type HostInbound =
	| { type: "grpc_request"; grpc_request: GrpcRequest }
	| { type: "grpc_request_cancel"; grpc_request_cancel: GrpcRequestCancel };

export function isHostInbound(value: unknown): value is HostInbound {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const candidate = value as { type?: unknown };
	return candidate.type === "grpc_request" || candidate.type === "grpc_request_cancel";
}

export function grpcResponse(message: unknown, requestId: string): HostOutbound {
	return { type: "grpc_response", grpc_response: { request_id: requestId, message } };
}

export function grpcError(error: string, requestId: string): HostOutbound {
	// `is_streaming: false` makes the client detach its listener on failure.
	return { type: "grpc_response", grpc_response: { request_id: requestId, error, is_streaming: false } };
}

export function grpcStreamFrame(message: unknown, requestId: string, done: boolean): HostOutbound {
	return { type: "grpc_response", grpc_response: { request_id: requestId, message, is_streaming: !done } };
}
