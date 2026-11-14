/**
 * `TaskService` handlers: the chat input's entry points.
 *
 * Shapes verified against proto/cline/task.proto — `newTask` takes `NewTaskRequest` and
 * returns `String` (the session id), `cancelTask`/`clearTask` take `EmptyRequest`, and
 * `askResponse` takes `AskResponseRequest`.
 */

import { NoAgentError, type AgentClient } from "../../agent/agent-client";
import type { AskCoordinator } from "../../agent/approvals";
import type { TurnTracker } from "../../agent/turn-tracker";
import type { HostStateStore } from "../host-state";
import type { RpcRouter } from "../router";

export interface TaskServiceDeps {
	store: HostStateStore;
	tracker: TurnTracker;
	/** Null until an agent is attached; task RPCs then fail with a clear message. */
	getAgent: () => AgentClient | null;
	/** Pending approval/ask prompts, if the host enabled interactive approvals. */
	interactions?: AskCoordinator | undefined;
}

export class TaskService {
	private sessionId: string | null = null;

	constructor(private readonly deps: TaskServiceDeps) {}

	currentSessionId(): string | null {
		return this.sessionId;
	}

	/** `NewTaskRequest` as JSON (camelCase). */
	async newTask(request: { text?: string; images?: string[]; files?: string[]; executionTarget?: string }): Promise<{ value: string }> {
		const text = request?.text?.trim();
		if (!text) {
			throw new Error("newTask requires non-empty text");
		}
		if (request.executionTarget === "cloud") {
			// Better an explicit refusal than silently running locally what the user asked to run in the cloud.
			throw new Error("Cloud execution is not available on this host");
		}
		const agent = this.deps.getAgent();
		if (!agent) {
			throw new NoAgentError("TaskService.newTask");
		}

		this.deps.tracker.turnStarted();
		try {
			const sessionId = await agent.startTask({
				text,
				...(request.images?.length ? { images: request.images } : {}),
				...(request.files?.length ? { files: request.files } : {}),
			});
			this.sessionId = sessionId;
			return { value: sessionId };
		} catch (error) {
			this.deps.tracker.turnFailed();
			throw error;
		}
	}

	async cancelTask(): Promise<Record<string, never>> {
		// Settle a pending prompt first: the agent loop is blocked on it, and after cancel the
		// user can no longer answer it.
		this.deps.interactions?.cancelPending("The task was cancelled before this request was answered.");
		const agent = this.deps.getAgent();
		if (agent && this.sessionId) {
			await agent.abortTask(this.sessionId);
		}
		this.deps.tracker.turnAborted();
		return {};
	}

	async clearTask(): Promise<Record<string, never>> {
		this.deps.interactions?.cancelPending("The task was cleared before this request was answered.");
		const agent = this.deps.getAgent();
		if (agent && this.sessionId) {
			await agent.stopTask(this.sessionId);
		}
		this.sessionId = null;
		this.deps.store.patch({ clineMessages: [], queuedPrompts: [] });
		this.deps.interactions?.clearRows();
		this.deps.tracker.idle();
		return {};
	}

	/** `AskResponseRequest`: an approval button or a typed answer to a pending ask. */
	async askResponse(request: { responseType?: string; text?: string; images?: string[] }): Promise<Record<string, never>> {
		const responseType = request?.responseType;
		const text = request?.text;

		// An approval/question in flight owns the reply. `resolvePending` returns false for a
		// typed message (the prompt stays open) so its text still falls through to the agent as
		// an ordinary follow-up, matching how the extension routes queued messages.
		const settled = this.deps.interactions?.resolvePending(responseType, text) ?? false;
		if (settled) {
			return {};
		}

		const agent = this.deps.getAgent();
		if (!agent) {
			throw new NoAgentError("TaskService.askResponse");
		}
		if (!this.sessionId) {
			throw new Error(`Cannot respond to an ask (${responseType ?? "unknown"}) with no active session`);
		}
		// Any answer hands the turn back to the agent, streaming or not; the adapter sets
		// awaiting_approval/awaiting_followup again when the next ask arrives.
		await agent.sendInput(this.sessionId, text ?? responseType ?? "");
		this.deps.tracker.turnStarted();
		return {};
	}

	/** Task transcripts are not persisted on-device yet, so there is nothing to size. */
	getTotalTasksSize(): { value: string } {
		return { value: "0" };
	}
}

export function registerTaskService(router: RpcRouter, deps: TaskServiceDeps): TaskService {
	const service = new TaskService(deps);

	router.registerUnary("TaskService", "newTask", (message) => service.newTask(message));
	router.registerUnary("TaskService", "cancelTask", () => service.cancelTask());
	router.registerUnary("TaskService", "clearTask", () => service.clearTask());
	router.registerUnary("TaskService", "askResponse", (message) => service.askResponse(message));
	router.registerUnary("TaskService", "getTotalTasksSize", () => service.getTotalTasksSize());

	return service;
}
