/**
 * Task history RPCs: the list, opening a saved conversation, favorites, deletion.
 *
 * Nothing is stored here. Every turn already persists a session record (prompt, title, workspace, usage)
 * under `CLINE_DIR`, so the host reads that store through the agent and maps it the way the extension does
 * — see `agent/history.ts`. What these handlers add is the round trip back into state: the webview renders
 * its history preview from `ExtensionState.taskHistory`, so a list that was fetched but never published
 * leaves the welcome screen and the history screen disagreeing.
 */

import { join } from "node:path";

import type { AgentClient } from "../../agent/agent-client";
import type { AskCoordinator } from "../../agent/approvals";
import {
	buildExportDocument,
	defaultClineDir,
	readStoredSessions,
	sessionsDirFor,
	writeExportDocument,
} from "../../agent/chat-history-export";
import {
	queryHistory,
	taskItemFromRecord,
	type HostSessionHistoryRecord,
	type HostTaskItem,
} from "../../agent/history";
import type { TurnTracker } from "../../agent/turn-tracker";
import type { HostStateStore } from "../host-state";
import type { RpcRouter } from "../router";
import type { UiEventBus } from "../ui-events";

/**
 * How many stored sessions to read per request. Filtering and paging happen here rather than in the store,
 * because a page cut before the filters run can come back empty while matching tasks exist — so the window
 * has to be wide enough to filter down afterwards. 500 metadata records is a fraction of a megabyte.
 */
const HISTORY_WINDOW = 500;

export interface HistoryServiceDeps {
	store: HostStateStore;
	tracker: TurnTracker;
	events: UiEventBus;
	getAgent: () => AgentClient | null;
	/** Settles an approval that belongs to the conversation being left behind or deleted. */
	interactions?: AskCoordinator;
	/** The session currently on screen, so deleting it can also clear it. */
	currentSessionId?: () => string | null;
	/**
	 * Where the session store lives. Defaults to the boot layer's `CLINE_DIR`; exported for tests, which
	 * point it at a fixture directory instead of the process environment.
	 */
	clineDir?: () => string | undefined;
	/**
	 * Reports that a stored conversation is now what the user is looking at, so the chat input can tell them
	 * what happens if they type into it (see `TaskService.openedSessionId`).
	 */
	onOpenStoredSession?: (sessionId: string) => void;
	log?: (message: string) => void;
}

/** `GetTaskHistoryRequest` as JSON. */
interface GetTaskHistoryShape {
	favoritesOnly?: boolean;
	searchQuery?: string;
	sortBy?: string;
	currentWorkspaceOnly?: boolean;
	limit?: number;
	offset?: number;
}

/** `TaskFavoriteRequest` as JSON; callers that predate `id` send the session id in `value`. */
interface TaskFavoriteShape {
	id?: string;
	value?: string;
	isFavorited?: boolean;
}

/**
 * `ExportChatHistoryRequest` as JSON; an empty id list exports every stored session.
 *
 * `exportDir` is optional and may arrive blank: the proto's own TypeScript defaults a missing string field
 * to `""`, so "not specified" and "specified as nothing" are the same wire value and both mean the host's
 * default exports folder.
 */
interface ExportChatHistoryShape {
	sessionIds?: string[];
	exportDir?: string;
}

export class HistoryService {
	constructor(private readonly deps: HistoryServiceDeps) {}

	private requireAgent(method: string): AgentClient {
		const agent = this.deps.getAgent();
		if (!agent) {
			throw new Error(`No agent client attached; cannot handle ${method}.`);
		}
		return agent;
	}

	private async records(): Promise<readonly HostSessionHistoryRecord[]> {
		const agent = this.deps.getAgent();
		if (!agent?.listHistory) {
			return [];
		}
		try {
			return (await agent.listHistory({ limit: HISTORY_WINDOW })) ?? [];
		} catch (error) {
			// An unreadable store is not a reason to fail the screen outright.
			this.deps.log?.(`listing sessions failed: ${String(error)}`);
			return [];
		}
	}

	private workspaceRoot(): string | undefined {
		const roots = this.deps.store.get().workspaceRoots as Array<{ path?: string }> | undefined;
		return roots?.[0]?.path;
	}

	async list(query: GetTaskHistoryShape): Promise<{ tasks: HostTaskItem[]; hasMore: boolean }> {
		const records = await this.records();
		return queryHistory(records, {
			favoritesOnly: query?.favoritesOnly,
			searchQuery: query?.searchQuery,
			sortBy: query?.sortBy,
			currentWorkspaceOnly: query?.currentWorkspaceOnly,
			limit: query?.limit,
			offset: query?.offset,
			workspaceRoot: this.workspaceRoot(),
		});
	}

	async getTaskHistory(request: GetTaskHistoryShape): Promise<{ tasks: HostTaskItem[]; hasMore: boolean }> {
		const page = await this.list(request ?? {});
		this.deps.store.patch({ taskHistory: page.tasks });
		return page;
	}

	/** Re-read and republish, for callers that changed something and want state to follow. */
	async refresh(): Promise<void> {
		const page = await this.list({});
		// Keep `currentTaskItem` in sync with the session on screen so the webview's
		// TaskHeader (delete button, cost badge, working-directory badge) can read it.
		// Without this the field is never set on Android and the delete button stays
		// permanently disabled (`disabled={!taskId}` in DeleteTaskButton.tsx).
		const currentId = this.deps.currentSessionId?.() ?? null;
		const currentTask = currentId ? page.tasks.find((t) => t.id === currentId) ?? null : null;
		this.deps.store.patch({ taskHistory: page.tasks, currentTaskItem: currentTask });
	}

	/**
	 * Open a stored conversation: put its rows on screen and switch to chat, as `showTaskWithId` plus
	 * `sendChatButtonClickedEvent` do in the extension.
	 */
	async showTaskWithId(request: { value?: string }): Promise<Partial<HostTaskItem> & { id: string }> {
		const id = request?.value?.trim();
		if (!id) {
			throw new Error("showTaskWithId requires a task id");
		}
		const agent = this.requireAgent("TaskService.showTaskWithId");
		if (!agent.readSessionTranscript) {
			throw new Error("This host cannot open stored sessions.");
		}

		const rows = await agent.readSessionTranscript(id);
		// A prompt left open on the conversation being left behind belongs to that conversation: settle it,
		// rather than let the answer land in the transcript the user just switched to.
		this.deps.interactions?.cancelPending("Switched to another task.");
		// A fence bump, not an empty list: same-epoch webview merges only add rows, so a replacement
		// transcript cannot be published any other way.
		this.deps.store.beginTranscript({ clineMessages: [...rows], queuedPrompts: [] });
		// `idle` is the truthful phase here (no turn in flight, nothing pending) and the composer accepts a typed
		// follow-up at idle over a transcript — see `turnAllowsFollowup` in the webview's useMessageHandlers. Do
		// not "fix" an unresponsive input by moving this to `awaiting_followup`: that phase maps to
		// KeepAlive.WAITING_FOR_USER, so simply opening a conversation from history would start the foreground
		// service and pin "Waiting for your answer" over a task that is not running.
		this.deps.tracker.idle();
		this.deps.events.emit("chatButtonClicked");
		this.deps.onOpenStoredSession?.(id);

		const record = (await this.records()).find((candidate) => candidate.sessionId === id);
		return record ? taskItemFromRecord(record) : { id };
	}

	async deleteTasksWithIds(request: { value?: string[] }): Promise<Record<string, never>> {
		const ids = (request?.value ?? []).filter((id) => typeof id === "string" && id.length > 0);
		if (ids.length === 0) {
			return {};
		}
		const agent = this.requireAgent("TaskService.deleteTasksWithIds");
		if (!agent.deleteSession) {
			throw new Error("This host cannot delete stored sessions.");
		}

		let deleted = 0;
		for (const id of ids) {
			if (await agent.deleteSession(id)) {
				deleted += 1;
			}
		}

		// Deleting what is on screen must also clear it, or the user keeps reading a transcript that no
		// longer exists and every reply to it goes into a session that is gone.
		const current = this.deps.currentSessionId?.() ?? null;
		if (current && ids.includes(current)) {
			this.deps.interactions?.cancelPending("The task was deleted.");
			this.deps.store.beginTranscript({ clineMessages: [], queuedPrompts: [] });
			this.deps.tracker.idle();
		}

		this.deps.log?.(`deleted ${deleted}/${ids.length} session(s)`);
		await this.refresh();
		return {};
	}

	/**
	 * Delete the stored history, keeping favorites.
	 *
	 * The desktop asks which of two things the user meant — "Delete All Except Favorites" or "Delete
	 * Everything" — through a native modal, and there is no such prompt on Android; this takes the safer of
	 * the two, which is the option the desktop puts first. Anything else silently discards work the user
	 * pinned.
	 */
	async deleteAllTaskHistory(): Promise<{ tasksDeleted: number }> {
		const agent = this.requireAgent("TaskService.deleteAllTaskHistory");
		if (!agent.deleteSession) {
			throw new Error("This host cannot delete stored sessions.");
		}

		// A copy: deleting splices the store's own list out from under an iteration of it, which would skip
		// whichever entry followed each removal.
		const records = [...(await this.records())];
		let deleted = 0;
		for (const record of records) {
			if (record.metadata?.isFavorited === true) {
				continue;
			}
			if (await agent.deleteSession(record.sessionId)) {
				deleted += 1;
			}
		}

		this.deps.interactions?.cancelPending("The task history was cleared.");
		this.deps.store.beginTranscript({ clineMessages: [], queuedPrompts: [] });
		this.deps.tracker.idle();
		this.deps.log?.(`deleted ${deleted} session(s), keeping favorites`);
		await this.refresh();
		return { tasksDeleted: deleted };
	}

	async toggleTaskFavorite(request: TaskFavoriteShape): Promise<Record<string, never>> {
		const id = request?.id ?? request?.value;
		if (!id) {
			throw new Error("toggleTaskFavorite requires a task id");
		}
		const agent = this.requireAgent("TaskService.toggleTaskFavorite");
		if (!agent.updateSessionMetadata) {
			throw new Error("This host cannot store favorites.");
		}

		const record = (await this.records()).find((candidate) => candidate.sessionId === id);
		if (!record) {
			this.deps.log?.(`toggleTaskFavorite: no stored session ${id}`);
			return {};
		}
		// Merge over what is there: the runtime records usage, model and origin in the same object.
		const metadata = { ...(record.metadata ?? {}), isFavorited: Boolean(request?.isFavorited) };
		await agent.updateSessionMetadata(id, metadata);
		await this.refresh();
		return {};
	}

	/** Total bytes of stored transcripts; `Int64` on the wire, which is a string in JSON. */
	async getTotalTasksSize(): Promise<{ value: string }> {
		let total = 0;
		for (const record of await this.records()) {
			total += taskItemFromRecord(record).size;
		}
		return { value: String(total) };
	}

	/**
	 * Writes the stored conversations to a JSON file for debugging. Unlike the rest of this service, which
	 * reads through the agent's in-memory records, the export reads the session files straight off disk: a
	 * developer pulling the file wants the transcript as persisted — including reasoning blocks and usage —
	 * not the projection the chat screen renders.
	 */
	async exportChatHistory(request?: ExportChatHistoryShape): Promise<{
		path: string;
		sessionCount: number;
		messageCount: number;
	}> {
		const clineDir = this.deps.clineDir?.() ?? defaultClineDir();
		if (!clineDir) {
			throw new Error("exportChatHistory needs a CLINE_DIR to read the session store from");
		}
		const doc = buildExportDocument({
			clineDir,
			sessions: readStoredSessions(sessionsDirFor(clineDir), request?.sessionIds),
		});
		// When the caller names a directory, write there; otherwise fall back to the default exports folder
		// under CLINE_DIR. A blank name counts as "not specified" rather than as a directory: the proto's
		// own TypeScript defaults a missing string field to `""`, and `writeExportDocument("")` would throw
		// on `mkdirSync("")` — an export that fails with a filesystem error instead of landing somewhere.
		const requestedDir = request?.exportDir?.trim();
		const exportDir = requestedDir ? requestedDir : join(clineDir, "exports");
		const path = writeExportDocument(exportDir, doc);
		const messageCount = doc.sessions.reduce((total, session) => total + session.messages.length, 0);
		this.deps.log?.(`exported ${doc.sessions.length} session(s), ${messageCount} message(s) to ${path}`);
		return { path, sessionCount: doc.sessions.length, messageCount };
	}
}

export function registerHistoryService(router: RpcRouter, deps: HistoryServiceDeps): HistoryService {
	const service = new HistoryService(deps);

	router.registerUnary("TaskService", "getTaskHistory", (message) => service.getTaskHistory(message));
	router.registerUnary("TaskService", "showTaskWithId", (message) => service.showTaskWithId(message));
	router.registerUnary("TaskService", "deleteTasksWithIds", (message) => service.deleteTasksWithIds(message));
	router.registerUnary("TaskService", "deleteAllTaskHistory", () => service.deleteAllTaskHistory());
	router.registerUnary("TaskService", "toggleTaskFavorite", (message) => service.toggleTaskFavorite(message));
	router.registerUnary("TaskService", "getTotalTasksSize", () => service.getTotalTasksSize());
	router.registerUnary("TaskService", "exportChatHistory", (message) => service.exportChatHistory(message));

	return service;
}
