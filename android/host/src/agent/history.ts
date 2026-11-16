/**
 * Task history: the SDK's stored sessions, shaped the way the webview's history screens read them.
 *
 * The source of truth is the session store itself — every turn already persists a session record with its
 * prompt, title, workspace and usage — so this host does not keep a second list that can fall out of step.
 * What it does need is the same projection the extension applies (`SdkController.getTaskHistory`,
 * `apps/vscode/src/sdk/SdkController.ts:2306`): the newest timestamp wins, the title comes from session
 * metadata before the raw prompt, and the prompt arrives wrapped in the `<user_input>` envelope the model
 * sees but the user must not.
 */

import { displayUserText } from "./display-mapping";

/** Structural subset of `SessionHistoryRecord` from `@cline/core`. */
export interface HostSessionHistoryRecord {
	sessionId: string;
	prompt?: string | null;
	cwd?: string | null;
	workspaceRoot?: string | null;
	model?: string | null;
	provider?: string | null;
	startedAt?: string | null;
	updatedAt?: string | null;
	endedAt?: string | null;
	isSubagent?: boolean;
	metadata?: Record<string, unknown>;
}

/** One `TaskItem` as JSON (proto `TaskHistoryArray.tasks`). */
export interface HostTaskItem {
	id: string;
	task: string;
	ts: number;
	isFavorited: boolean;
	size: number;
	totalCost: number;
	tokensIn: number;
	tokensOut: number;
	cacheWrites: number;
	cacheReads: number;
	modelId: string;
	apiProvider: string;
	isLegacy: boolean;
	executionTarget: string;
}

/** `GetTaskHistoryRequest` minus the transport fields, with the workspace resolved by the caller. */
export interface HostHistoryQuery {
	favoritesOnly?: boolean;
	searchQuery?: string;
	/** `"oldest" | "mostExpensive" | "mostTokens"`; anything else being newest-first. */
	sortBy?: string;
	currentWorkspaceOnly?: boolean;
	limit?: number;
	offset?: number;
	/** Compared against a record's own workspace when `currentWorkspaceOnly` is set. */
	workspaceRoot?: string;
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = metadata?.[key];
	return typeof value === "string" ? value : undefined;
}

function metadataNumber(metadata: Record<string, unknown> | undefined, key: string): number | undefined {
	const value = metadata?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Accepts both spellings the extension tolerates (`isFavorited` / `is_favorited`). */
function metadataBoolean(metadata: Record<string, unknown> | undefined, key: string): boolean | undefined {
	const value = metadata?.[key];
	return typeof value === "boolean" ? value : undefined;
}

/** The moment this session last mattered: its last write, else when it ended, else when it began. */
export function recordTimestamp(record: HostSessionHistoryRecord): number {
	for (const value of [record.updatedAt, record.endedAt, record.startedAt]) {
		if (typeof value === "string" && value.length > 0) {
			const parsed = Date.parse(value);
			if (!Number.isNaN(parsed)) {
				return parsed;
			}
		}
	}
	return 0;
}

/** The line shown in the list: the stored title, else the prompt, always without the model's envelope. */
export function recordTitle(record: HostSessionHistoryRecord): string {
	const raw = metadataString(record.metadata, "title") ?? record.prompt ?? "";
	return displayUserText(raw);
}

function isFavorited(record: HostSessionHistoryRecord): boolean {
	const metadata = record.metadata;
	return metadataBoolean(metadata, "isFavorited") ?? metadataBoolean(metadata, "is_favorited") ?? false;
}

export function taskItemFromRecord(record: HostSessionHistoryRecord): HostTaskItem {
	const metadata = record.metadata;
	return {
		id: record.sessionId,
		task: recordTitle(record),
		ts: recordTimestamp(record),
		isFavorited: isFavorited(record),
		size: metadataNumber(metadata, "size") ?? 0,
		totalCost: metadataNumber(metadata, "totalCost") ?? 0,
		tokensIn: metadataNumber(metadata, "tokensIn") ?? 0,
		tokensOut: metadataNumber(metadata, "tokensOut") ?? 0,
		cacheWrites: metadataNumber(metadata, "cacheWrites") ?? 0,
		cacheReads: metadataNumber(metadata, "cacheReads") ?? 0,
		modelId: record.model ?? metadataString(metadata, "modelId") ?? "",
		apiProvider: record.provider ?? "",
		isLegacy:
			metadataBoolean(metadata, "legacyTask") === true || metadataBoolean(metadata, "migratedFromLegacyTask") === true,
		executionTarget: metadataString(metadata, "executionTarget") ?? "",
	};
}

/** Trailing separators differ between callers; the path does not. */
function normalizePath(path: string): string {
	return path.replace(/\/+$/, "");
}

function totalTokens(item: HostTaskItem): number {
	return item.tokensIn + item.tokensOut + item.cacheWrites + item.cacheReads;
}

function sortItems(items: HostTaskItem[], sortBy: string | undefined): HostTaskItem[] {
	const sorted = [...items];
	switch (sortBy) {
		case "oldest":
			return sorted.sort((a, b) => a.ts - b.ts);
		case "mostExpensive":
			return sorted.sort((a, b) => b.totalCost - a.totalCost);
		case "mostTokens":
			return sorted.sort((a, b) => totalTokens(b) - totalTokens(a));
		default:
			return sorted.sort((a, b) => b.ts - a.ts);
	}
}

/**
 * Filter, sort and page stored sessions into the list a history screen shows.
 *
 * The rules are the extension's, including the two that are easy to miss: a record with no timestamp or no
 * text is not a task anyone can open, and `hasMore` describes what was left behind rather than the page
 * that came back. Filtering happens before paging, so a page cannot be short for no visible reason.
 */
export function queryHistory(
	records: readonly HostSessionHistoryRecord[],
	query: HostHistoryQuery = {},
): { tasks: HostTaskItem[]; hasMore: boolean } {
	const search = query.searchQuery?.trim().toLowerCase();
	const workspace = query.currentWorkspaceOnly ? query.workspaceRoot : undefined;

	const items = records
		.filter((record) => {
			if (!record.sessionId || record.isSubagent === true) {
				return false;
			}
			if (recordTimestamp(record) === 0 || recordTitle(record).length === 0) {
				return false;
			}
			if (query.favoritesOnly && !isFavorited(record)) {
				return false;
			}
			if (workspace) {
				const recordPath = record.cwd ?? record.workspaceRoot;
				if (!recordPath || normalizePath(recordPath) !== normalizePath(workspace)) {
					return false;
				}
			}
			if (search && !recordTitle(record).toLowerCase().includes(search)) {
				return false;
			}
			return true;
		})
		.map(taskItemFromRecord);

	const sorted = sortItems(items, query.sortBy);
	const offset = query.offset && query.offset > 0 ? query.offset : 0;
	const limit = query.limit && query.limit > 0 ? query.limit : 50;
	const page = sorted.slice(offset, offset + limit);
	return { tasks: page, hasMore: sorted.length > offset + page.length };
}

