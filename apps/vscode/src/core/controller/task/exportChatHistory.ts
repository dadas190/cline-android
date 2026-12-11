import { ExportChatHistoryRequest, ExportChatHistoryResponse } from "@shared/proto/cline/task"
import { Controller } from ".."

/**
 * Chat history export is host-provided: the Android host flattens the session files it owns and writes
 * one JSON document (see `android/host/src/agent/chat-history-export.ts`). The desktop extension stores
 * display rows rather than the persisted message blocks, so there is nothing equivalent to flatten here;
 * it answers with an explanation instead of a half-written file. The webview only shows the button on
 * the standalone platform, so this path is for callers that reach the RPC directly.
 */
export async function exportChatHistory(
	_controller: Controller,
	_request: ExportChatHistoryRequest,
): Promise<ExportChatHistoryResponse> {
	throw new Error("Chat history export is not implemented on this host.")
}
