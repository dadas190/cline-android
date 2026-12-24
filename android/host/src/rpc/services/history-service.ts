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
import type { HostClineMessage } from "../../agent/display-mapping";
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
import type { RemoteSessionBridge } from "../../agent/remote-sessions";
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

/**
 * The content key of a transcript row: what the user sees, with the display-side completion retag
 * folded onto its underlying `text`. Deliberately without `ts`: every fresh read of the session
 * file mints new row ids, so a ts in the key would call a healthy cache stale on every resume —
 * and the phone logcat of 2026-12-20 15:10 shows exactly that ("the store held 6 rows, the
 * session holds 6", contents identical) replacing a transcript that was never missing anything.
 */
const comparableRow = (row: Record<string, unknown> | undefined): string | undefined => {
	if (!row) {
		return undefined;
	}
	const say = row.say === "completion_result" || row.say === "plan_completion_result" ? "text" : row.say;
	// The kind follows the row's type: an ask row's kind is its `ask`, a say row's its (retag-folded)
	// `say`. An approval card is the pending form of the tool row the session file holds for the same
	// call (`ask:command` there is `say:command` in the session's projection), and a key that kept the
	// two kinds apart called the twin missing on every resume and appended a duplicate beside the
	// still-open card — the same command rendered twice, one of them reading "Skipped" while the card
	// waited for an answer.
	const kind = row.type === "ask" ? row.ask : say;
	return `${String(kind)}|${String(row.text ?? "")}`;
};

/**
 * The session's rows the store does not hold, in session order. Both lists are walked in
 * lockstep: a session row that matches the next store row advances both, and one that matches
 * nothing left in the store is a row the store never got and goes into `missing`.
 *
 * A store holding MORE than the session matches nothing as missing, which is the point: cards,
 * the feedback rows they turn into, compaction dividers, notices and an aborted turn's closed
 * paragraph live only in the store, so "the session file lacks them" is what those rows are, not
 * staleness. This repair appends; it never shrinks the transcript.
 */
function rowsMissingFromStore(
	storeRows: readonly Record<string, unknown>[],
	sessionRows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const missing: Record<string, unknown>[] = [];
	let cursor = 0;
	for (const sessionRow of sessionRows) {
		const key = comparableRow(sessionRow);
		let matched = false;
		while (cursor < storeRows.length) {
			matched = comparableRow(storeRows[cursor]) === key;
			cursor += 1;
			if (matched) {
				break;
			}
		}
		if (!matched) {
			missing.push(sessionRow as Record<string, unknown>);
		}
	}
	return missing;
}

/**
 * How long a remote listing is reused. Listing costs two execs on the execution target and the history
 * screen refreshes on every open and every settled turn, so the answer is cached briefly. A target that
 * cannot be reached answers `null` and evicts the cache outright — its rows leave the history at once,
 * not when the TTL happens to expire — so the grace this TTL adds only ever delays a re-probe.
 */
const REMOTE_LIST_TTL_MS = 15_000;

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
	 * The execution target's own Cline install, when this build has one (see `agent/remote-sessions.ts`):
	 * the list merges its sessions in — the target's record winning any duplicate, so a row stays badged
	 * and every open re-fetches — and deleting one also removes the target's copies. Read lazily and
	 * nullable like `workspaceListing` — the router is wired before a workspace exists — and omitted
	 * entirely on hosts with no target, where history is the phone's alone.
	 */
	remoteSessions?: () => RemoteSessionBridge | null;
	/**
	 * Test seam: how long a remote listing is reused before the next view re-probes (production uses
	 * `REMOTE_LIST_TTL_MS`). A test that drives the connect/disconnect transition sets it to 0 so every
	 * listing is a fresh probe.
	 */
	remoteListTtlMs?: number;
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

	/**
	 * Why the last [reseedOpenTranscriptIfStale] answered what it answered — `skipped` (no open
	 * session, a live turn, no agent) is a verdict no retry can change; `nothing-missing` from a read
	 * that ran is the one a too-early or flaky read produces and a later re-ask can fix. Callers that
	 * retry read this after the await; the boolean stays the contract everybody else uses.
	 */
	lastReseedVerdict: "appended" | "nothing-missing" | "skipped" | "failed" = "skipped";
	/**
	 * Whether the session tail the last `nothing-missing` reseed read ended at settled within two
	 * minutes. A turn that settled while the page was hidden can land its last rows a few seconds
	 * after the turn ended, so a read at resume time can find nothing missing over a transcript that
	 * is about to grow (the late persist of device logcat 2026-12-24 landed ~16 s after the turn
	 * settled); the resume retry re-asks while this is true. An older tail means nothing will land
	 * later, so a healthy store pays no extra read.
	 */
	lastReseedTailRecent = false;

	/** The last remote listing, with when it was read — see `REMOTE_LIST_TTL_MS`. */
	private remoteCache: { atMs: number; records: HostSessionHistoryRecord[] } | null = null;

	private requireAgent(method: string): AgentClient {
		const agent = this.deps.getAgent();
		if (!agent) {
			throw new Error(`No agent client attached; cannot handle ${method}.`);
		}
		return agent;
	}

	private async localRecords(): Promise<readonly HostSessionHistoryRecord[]> {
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

	/**
	 * The phone's sessions plus the execution target's, deduplicated by id — and a session the target
	 * still holds is rendered as the target's record even when this phone has one of its own. Running a
	 * turn in an imported conversation gives it a store row here; letting that row win would freeze the
	 * history entry at the phone's copy while the target kept moving. Target-wins keeps the row badged
	 * and every open re-fetching the fresher state.
	 */
	private async records(): Promise<readonly HostSessionHistoryRecord[]> {
		const local = await this.localRecords();
		const remote = await this.remoteRecords();
		if (remote.length === 0) {
			return local;
		}
		const remoteIds = new Set(remote.map((candidate) => candidate.sessionId));
		return [...local.filter((candidate) => !remoteIds.has(candidate.sessionId)), ...remote];
	}

	/**
	 * The target's sessions, read through the bridge and cached briefly so the history screen's refresh
	 * on every open does not cost a round trip each time. An unreachable target answers `null`: the
	 * cache is dropped and nothing is returned, so its rows leave the history as soon as the connection
	 * goes away rather than surviving the TTL — and the next view re-probes instead of serving a stale
	 * listing.
	 */
	private async remoteRecords(): Promise<HostSessionHistoryRecord[]> {
		const bridge = this.deps.remoteSessions?.();
		if (!bridge) {
			return [];
		}
		const ttl = this.deps.remoteListTtlMs ?? REMOTE_LIST_TTL_MS;
		const cached = this.remoteCache;
		if (cached && Date.now() - cached.atMs < ttl) {
			return cached.records;
		}
		let records: HostSessionHistoryRecord[] | null;
		try {
			records = await bridge.list();
		} catch (error) {
			this.deps.log?.(`listing the execution target's sessions failed: ${String(error)}`);
			this.remoteCache = null;
			return [];
		}
		if (records === null) {
			this.remoteCache = null;
			return [];
		}
		this.remoteCache = { atMs: Date.now(), records };
		return records;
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

		const record = (await this.records()).find((candidate) => candidate.sessionId === id);
		if (record?.metadata?.executionTarget === "remote") {
			const remoteSessions = this.deps.remoteSessions?.();
			if (remoteSessions?.hasUnmirroredChanges(id)) {
				// The local copy holds state the target never confirmed receiving — a mirror that
				// failed while the target was unreachable, a session that changed mid-mirror, or a
				// verdict the phone only just derived after an app kill (the mark is on disk, so it
				// survived). It is the only holder of that work, so the open serves it instead of
				// overwriting it with the target's older state — and the push that did not get
				// through is retried here, so the target catches up even if no further turn is ever
				// settled on this phone. The retry only writes to the target; it never re-fetches.
				this.deps.log?.(`showTaskWithId: serving the local copy of ${id}; its mirror to the execution target is pending`);
				void remoteSessions
					.syncAfterTurn(id)
					.catch((error) => this.deps.log?.(`retrying the mirror of ${id} failed: ${String(error)}`));
			} else {
				// A remote row is fetched every time it is opened: the target's copy is the fresher
				// one, and the working copy under the phone's store is overwritten without ceremony —
				// which is also what keeps the row's badge truthful, since the list renders the
				// target's record for any session it still holds. A failed fetch used to fall through
				// to the transcript read below, which died on a session this phone never held — and
				// the webview swallows an RPC rejection without a word, so the tap looked dead with
				// nothing in Logcat to explain it.
				const imported = await remoteSessions?.importSession(id);
				if (!imported) {
					// The target would not answer for this session: drop the cached listing so the next
					// refresh re-probes instead of serving rows the target may no longer hold.
					this.remoteCache = null;
					throw new Error(
						`Could not copy session ${id} from the execution target — it may be unreachable, or no longer hold that conversation.`,
					);
				}
			}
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

		return record ? taskItemFromRecord(record) : { id };
	}

	/**
	 * Resume repair: the runtime's session file is the source of truth for the open conversation and the
	 * store is a cache of it, and a turn that settled while the page was hidden can leave the cache
	 * behind — the phone logcat of 2026-12-17 00:40 shows the store's whole transcript ending at the
	 * compaction divider while the session file held the reply, and the page-repair check (which compares
	 * the page against the store) then called the page current over a stale screen until the user
	 * reopened the task. Reopening works because it reseeds from the session file
	 * ([HistoryService.showTaskWithId]); this is the same reseed on resume, so the screen converges
	 * without the user having to know anything happened.
	 *
	 * The repair APPENDS: only the rows the session holds and the store never got are published, after
	 * everything the store already holds. Replacing the transcript wholesale is what this is not — the
	 * store carries rows the session file cannot know about (approval and question cards and the feedback
	 * rows they turn into, compaction dividers, notices, an aborted turn's closed paragraph), and a
	 * wholesale replace deleted them on every resume: the pending card went with the phase that was
	 * anchored to it (a "has a question" notification over a screen with no question), and a row's
	 * completion retag was re-derived for the tail alone, demoting every earlier green answer to a plain
	 * bubble. The comparison is by content, never by `ts`: a fresh read mints new row ids, so a ts in the
	 * key called a healthy cache stale on every resume and replaced it for nothing.
	 *
	 * Gated so it can never fight a live turn: `streaming` keeps its store (the session file is persisted
	 * per message and legitimately lags mid-turn), and no agent or no open session means nothing to
	 * reseed from.
	 */
	async reseedOpenTranscriptIfStale(): Promise<boolean> {
		const sessionId = this.deps.currentSessionId?.() ?? null;
		if (!sessionId) {
			this.lastReseedVerdict = "skipped";
			return false;
		}
		if (this.deps.tracker.current() === "streaming") {
			this.lastReseedVerdict = "skipped";
			return false;
		}
		const agent = this.deps.getAgent();
		if (!agent?.readSessionTranscript) {
			this.lastReseedVerdict = "skipped";
			return false;
		}
		let rows: readonly HostClineMessage[];
		try {
			// Quiet: this read compares and appends; it must not install a new identity map, clear the
			// streamed-row adoptions or drop the live conversation's event-minted rows (see the adapter's
			// `readSessionTranscript`).
			rows = await agent.readSessionTranscript(sessionId, { quiet: true });
		} catch (firstError) {
			// One retry before giving up: the resume repair verifies the page against the store this
			// read just refreshed, so a read that failed on a transient bridge hiccup would otherwise
			// strand the screen on a stale transcript — the caught-up check compares the page against
			// that stale store, answers "current" (they agree on the stale rows), and nothing repairs
			// it until the user reopens the task. The retry costs one read in the rare case it fires.
			this.deps.log?.(
				`[history] the resume reseed could not read session ${sessionId} on the first attempt; retrying: ${String(firstError)}`,
			);
			try {
				rows = await agent.readSessionTranscript(sessionId, { quiet: true });
			} catch (error) {
				this.deps.log?.(`[history] the resume reseed could not read session ${sessionId}: ${String(error)}`);
				this.lastReseedTailRecent = false;
				this.lastReseedVerdict = "failed";
				return false;
			}
		}
		const state = this.deps.store.get();
		const storeRows = (state.clineMessages ?? []) as Array<Record<string, unknown>>;
		const missing = rowsMissingFromStore(storeRows, rows as unknown as Array<Record<string, unknown>>);
		if (missing.length === 0) {
			this.lastReseedVerdict = "nothing-missing";
			// The tail's own recency is what makes a later re-ask worth its read: a session whose last
			// row settled seconds ago is one a late persist can still grow.
			const tailTs = rows.length > 0 ? (rows[rows.length - 1] as { ts?: unknown }).ts : undefined;
			this.lastReseedTailRecent =
				typeof tailTs === "number" && Number.isFinite(tailTs) && Date.now() - tailTs <= 120_000;
			return false;
		}
		this.deps.store.beginTranscript({
			clineMessages: [...storeRows, ...missing],
			queuedPrompts: state.queuedPrompts ?? [],
		});
		this.deps.log?.(
			`[history] appended ${missing.length} row(s) the runtime held but the store did not; the store kept its ${storeRows.length}`,
		);
		this.lastReseedTailRecent = false;
		this.lastReseedVerdict = "appended";
		return true;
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
		// Deleting removes the conversation wherever it is. These ids may be the execution target's
		// (listed but never imported) as well as this phone's, and `deleteSession` above has already
		// ignored what the store never held — the target's copies go the same way, one batched exec.
		await this.deps.remoteSessions?.()?.deleteRemote(ids);
		this.remoteCache = null;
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
		const cleared: string[] = [];
		for (const record of records) {
			if (record.metadata?.isFavorited === true) {
				continue;
			}
			cleared.push(record.sessionId);
			if (await agent.deleteSession(record.sessionId)) {
				deleted += 1;
			}
		}
		// The cleared ids go everywhere they exist: the execution target's copies of conversations this
		// phone only listed are the same conversations, and a "delete everything" that left them in the
		// list would not be one. Favorites are kept on both sides, by the same rule.
		await this.deps.remoteSessions?.()?.deleteRemote(cleared);
		this.remoteCache = null;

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

		let record = (await this.records()).find((candidate) => candidate.sessionId === id);
		if (!record) {
			this.deps.log?.(`toggleTaskFavorite: no stored session ${id}`);
			return {};
		}
		if (Boolean(request?.isFavorited) && record.metadata?.executionTarget === "remote") {
			// A favorite this phone cannot list is not a favorite: the conversation has to be on the
			// device before its metadata can be written, so the copy comes first.
			const imported = await this.deps.remoteSessions?.()?.importSession(id);
			if (imported) {
				record = (await this.localRecords()).find((candidate) => candidate.sessionId === id) ?? record;
			}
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
