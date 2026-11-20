/**
 * `cline.FileService/searchFiles` — the workspace side of the chat input's `@` menu.
 *
 * The desktop answers this from its own filesystem view plus a fuzzy matcher over open editor tabs and recent
 * files. A phone has no tabs, so the second half is meaningless here; what users want from `@` is "point me at a
 * file or folder in the project", which the execution target can answer even though this process cannot open its
 * directory (the workspace lives in Termux, a proot distro, or on an SSH host).
 *
 * **Scoped-first, with a deep fallback.** A query that names a directory (`@src/comp`, `@src/`) lists only that
 * directory — one cheap `ls`, always current, so a file created seconds ago shows up. A bare name (`@readme`) answers
 * from the root listing at once and escalates to a bounded walk only when the shallow pass under-fills the menu.
 * Listings sit in a short TTL cache (`LISTING_TTL_MS`) that an upload clears, because a whole-repo walk per keystroke
 * is not free: `ChatTextArea` fires behind only a 200 ms debounce, and Termux serializes `RUN_COMMAND`, so those walks
 * queue behind whatever command the agent is running mid-turn.
 *
 * Shell syntax avoids GNU-only features — `ls -1Ap`, and two `find -print` passes tagged through `sed`. The old
 * `find -printf` answered nothing at all on BSD/macOS or BusyBox hosts, which read as an empty project.
 */
import type { RpcRouter } from "../router";

const SERVICE = "FileService";

/**
 * The only capability this service needs from an execution target. Narrow on purpose: the full
 * `ExecutionBackend` also writes, and a mention picker has no business doing that.
 */
export interface WorkspaceListingTarget {
	exec(request: { command: string; cwd?: string; timeoutMs?: number }): Promise<{
		stdout: string;
		exitCode: number;
		stderr?: string;
		/** Set when the target cut output at its transport budget, so the last line may be partial. */
		truncated?: boolean;
	}>;
}

export interface FileSearchDeps {
	/** The execution target to list, or null while no workspace is attached. Read lazily: the router is wired before the target exists. */
	target: () => WorkspaceListingTarget | null;
	/** Absolute path of the workspace root on that target. */
	workspaceRoot?: () => string;
	log?: (message: string) => void;
	/** Injectable clock so a test can age the cache without sleeping. Defaults to wall time. */
	now?: () => number;
}

/**
 * How deep to walk, and how much to bring back.
 *
 * Depth 8 covers a monorepo package's source without descending into generated labyrinths. The entry cap exists
 * because Termux returns stdout through a broadcast extras buffer of roughly 96 KiB (`TERMUX_MAX_OUTPUT_BYTES`),
 * and a couple thousand paths is already near that ceiling; `head` closes the pipe early rather than letting
 * `find` fill it, so a deep repo costs the user some deep files and nothing else.
 */
export const LISTING_MAX_DEPTH = 8;
/** The first escalation step: what a person means usually lives within four levels of where they are typing. */
export const DEEP_LISTING_DEPTH = 4;
export const LISTING_MAX_ENTRIES = 2000;
/** Results offered to the picker, which shows a handful at a time. */
export const MENTION_RESULT_LIMIT = 20;
/**
 * How long a listing may be reused. Deliberately short: a scoped `ls` costs one cheap command, and the case that
 * matters — "I just created this file and want to mention it" — has to work without restarting anything.
 */
export const LISTING_TTL_MS = 4_000;
/** A shallow pass that fills at least this many rows is trusted; below it a deeper walk is worth its latency. */
export const SHALLOW_RESULT_FLOOR = 8;

/**
 * Directories no mention search should surface: version control, installed dependencies, build output. Pruned on
 * the target rather than filtered afterwards so the entry budget goes to real source — `node_modules` alone would
 * consume all of it before `find` reached `src/`.
 */
export const PRUNED_DIRECTORY_NAMES: readonly string[] = [
	".git",
	".hg",
	".svn",
	"node_modules",
	"bower_components",
	"dist",
	"build",
	"out",
	"target",
	".next",
	".nuxt",
	".svelte-kit",
	".venv",
	"venv",
	"__pycache__",
	".gradle",
	".dart_tool",
	"DerivedData",
];

/** POSIX single-quotes a path so it survives spaces and shell metacharacters. */
function shq(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * List one directory as plain names, one per line, a trailing `/` marking directories.
 *
 * `ls -1Ap` is POSIX and present in toybox (Termux) and BusyBox alike: `-A` includes dotfiles without `.` and `..`,
 * and `-p` marks directories so no second pass is needed to learn the type. A symlinked directory reads as a file
 * here, which is harmless for a mention — the tools follow it when they open it.
 */
export function buildDirectoryListingScript(directory: string): string {
	return [
		`cd ${shq(directory)} 2>/dev/null || exit 0`,
		`ls -1Ap 2>/dev/null | head -n ${LISTING_MAX_ENTRIES + 1}`,
	].join("\n");
}

/**
 * Walk a tree as `d<tab>path` / `f<tab>path` lines, relative to the directory walked.
 *
 * Two `-type` passes tagged with `sed`, because `-printf` is GNU-only and this has to answer on BSD/macOS and BusyBox
 * hosts too — where it used to fail into `/dev/null` and present an empty project. The `-name X -prune -o` chain is
 * spelled out instead of grouping the names in parentheses, which would need quoting that reads worse than the
 * repetition.
 */
export function buildWorkspaceListingScript(directory: string, depth = LISTING_MAX_DEPTH): string {
	const prune = PRUNED_DIRECTORY_NAMES.map((name) => `-name ${shq(name)} -prune -o`).join(" ");
	const budget = LISTING_MAX_ENTRIES + 1;
	return [
		`cd ${shq(directory)} || exit 0`,
		`{ find . -maxdepth ${depth} ${prune} -type d -print 2>/dev/null | sed 's|^|d\\t|'; } | head -n ${budget}`,
		`{ find . -maxdepth ${depth} ${prune} -type f -print 2>/dev/null | sed 's|^|f\\t|'; } | head -n ${budget}`,
	].join("\n");
}

/** "./src/a.ts" → "src/a.ts"; the root itself and anything absolute become "". */
function normalizeWorkspacePath(raw: string): string {
	const withoutPrefix = raw.replace(/^\.\//, "").replace(/\\/g, "/").replace(/\/+$/, "");
	if (!withoutPrefix || withoutPrefix === "." || withoutPrefix.startsWith("/")) {
		return "";
	}
	return withoutPrefix;
}

/** What the `@` menu asked for. Anything the page does not spell out means "both kinds". */
export type MentionTypeFilter = "file" | "folder" | "all";

/**
 * `FileSearchRequest.selected_type` is a proto3-optional enum (`FILE = 0`, `FOLDER = 1`), and this host receives
 * JSON, so the value can arrive as the number, as the enum name (`"FILE"` — what protobuf's JSON mapping emits), or
 * as the lowercase word the desktop's own search service uses. An absent field is not `FILE`: it means the caller
 * did not filter, and answering with files only would hide every folder from someone browsing for one.
 */
export function mentionTypeFilterOf(request: Record<string, unknown> | undefined): MentionTypeFilter {
	const raw = request?.selectedType ?? request?.selected_type;
	if (raw === undefined || raw === null) {
		return "all";
	}
	if (typeof raw === "number") {
		return raw === 1 ? "folder" : "file";
	}
	const spelled = String(raw).toLowerCase();
	if (spelled === "folder" || spelled === "dir" || spelled === "directory") {
		return "folder";
	}
	return spelled === "file" ? "file" : "all";
}

/** Parse a listing into workspace-relative entries, dropping the root and a partial trailing line. */
export function parseWorkspaceListing(
	stdout: string,
	options: { truncated?: boolean; prefix?: string } = {},
): WorkspaceEntry[] {
	const lines = stdout.split("\n");
	// A listing cut at the transport budget ends mid-name, and that name would point at nothing.
	if (options.truncated && lines.length > 0) {
		lines.pop();
	}
	const prefix = options.prefix ? `${options.prefix.replace(/\/+$/, "")}/` : "";
	const entries: WorkspaceEntry[] = [];
	for (const line of lines) {
		const separator = line.indexOf("\t");
		if (separator === -1) {
			continue;
		}
		const path = normalizeWorkspacePath(line.slice(separator + 1));
		if (!path) {
			continue;
		}
		entries.push({ path: `${prefix}${path}`, isDirectory: line.slice(0, separator) === "d" });
	}
	return entries;
}

/**
 * Parse an `ls -1Ap` listing into names with their type.
 *
 * `.` and `..` are dropped — they are navigation, not contents — and a pruned name is filtered here rather than in
 * the script: at depth 1 there is nothing to descend into, so dropping one line out of a few hundred costs nothing
 * and keeps a quoting problem per name out of the shell command.
 */
export function parsePlainListing(
	stdout: string,
	options: { truncated?: boolean; prefix?: string } = {},
): WorkspaceEntry[] {
	const lines = stdout.split("\n");
	if (options.truncated && lines.length > 0) {
		lines.pop();
	}
	const prefix = options.prefix ? `${options.prefix.replace(/\/+$/, "")}/` : "";
	const entries: WorkspaceEntry[] = [];
	for (const line of lines) {
		const isDirectory = line.endsWith("/");
		const name = (isDirectory ? line.slice(0, -1) : line).trim();
		if (!name || name === "." || name === ".." || PRUNED_DIRECTORY_NAMES.includes(name)) {
			continue;
		}
		entries.push({ path: `${prefix}${name}`, isDirectory });
	}
	return entries;
}

/**
 * Rank the workspace against what the user typed after `@`.
 *
 * Buckets, best first: a name that is exactly the query, one starting with it, one containing it, a path
 * containing it, and last a subsequence match ("scrpt" finding "scripts") so a typo still lands. Ties break
 * towards shallower paths, then alphabetically, which puts a top-level file above its deep lookalikes.
 *
 * A query containing "/" is matched against the whole path: "src/ho" means a file under `src`, not one whose
 * name happens to contain "src/ho".
 */
export function rankWorkspaceEntries(
	entries: readonly WorkspaceEntry[],
	query: string,
	options: { type?: MentionTypeFilter; limit?: number } = {},
): WorkspaceEntry[] {
	const limit = Math.max(1, options.limit ?? MENTION_RESULT_LIMIT);
	const type = options.type ?? "all";
	const needle = normalize(query.replace(/^@/, ""));

	const scored: Array<{ entry: WorkspaceEntry; score: number; depth: number }> = [];
	for (const entry of entries) {
		if ((type === "file" && entry.isDirectory) || (type === "folder" && !entry.isDirectory)) {
			continue;
		}
		const segments = entry.path.split("/");
		if (segments.some((segment) => PRUNED_DIRECTORY_NAMES.includes(segment))) {
			continue;
		}
		scored.push({ entry, score: needle ? scoreAgainst(entry, needle, segments) : 0, depth: segments.length });
	}

	return scored
		.filter((candidate) => candidate.score >= 0)
		.sort((a, b) => {
			if (a.score !== b.score) {
				return a.score - b.score;
			}
			if (a.depth !== b.depth) {
				return a.depth - b.depth;
			}
			return a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0;
		})
		.slice(0, limit)
		.map((candidate) => candidate.entry);
}

/** -1 means "no match"; lower is better otherwise. */
function scoreAgainst(entry: WorkspaceEntry, needle: string, segments: readonly string[]): number {
	const name = normalize(segments[segments.length - 1] ?? entry.path);
	const path = normalize(entry.path);

	if (needle.includes("/")) {
		const target = entry.isDirectory ? `${path}/` : path;
		if (target.endsWith(needle)) {
			return 0;
		}
		if (target.includes(needle)) {
			return 2;
		}
		return subsequence(needle, path) ? 4 : -1;
	}

	if (name === needle) {
		return 0;
	}
	if (name.startsWith(needle)) {
		return 1;
	}
	if (name.includes(needle)) {
		return 2;
	}
	if (path.includes(needle)) {
		return 3;
	}
	return subsequence(needle, name) ? 4 : -1;
}

/** "scrpt" in "scripts" → true: characters in order, not necessarily adjacent. */
function subsequence(needle: string, haystack: string): boolean {
	let index = 0;
	for (const character of haystack) {
		if (character === needle[index]) {
			index += 1;
			if (index === needle.length) {
				return true;
			}
		}
	}
	return false;
}

function normalize(value: string): string {
	return value.toLowerCase().replace(/\\/g, "/");
}

export function registerFileSearchService(router: RpcRouter, deps: FileSearchDeps): FileSearchHandle {
	const cache = new ListingCache(LISTING_TTL_MS, deps.now ?? (() => Date.now()));

	/** One `ls` of one directory, as workspace-relative entries, reused while fresh. */
	async function listOneDirectory(
		target: WorkspaceListingTarget,
		root: string,
		directory: string,
	): Promise<WorkspaceEntry[]> {
		const key = `l:${directory}`;
		const cached = cache.peek(key);
		if (cached) {
			return cached;
		}
		const result = await target.exec({
			command: buildDirectoryListingScript(joinWorkspace(root, directory)),
			cwd: root,
			timeoutMs: 10_000,
		});
		if (result.exitCode !== 0) {
			deps.log?.(
				`searchFiles: ls "${directory || "/"}" failed (exit ${result.exitCode}): ${(result.stderr ?? "").trim()}`,
			);
			throw new Error(`Cannot list ${directory || "the workspace"}.`);
		}
		const listing = parsePlainListing(result.stdout, { truncated: result.truncated, prefix: directory });
		cache.remember(key, listing);
		return listing;
	}

	/** A bounded walk under `directory`, cached by path and depth. */
	async function walkUnder(
		target: WorkspaceListingTarget,
		root: string,
		directory: string,
		depth: number,
	): Promise<WorkspaceEntry[]> {
		const key = `w:${directory}:${depth}`;
		const cached = cache.peek(key);
		if (cached) {
			return cached;
		}
		const result = await target.exec({
			command: buildWorkspaceListingScript(joinWorkspace(root, directory), depth),
			cwd: root,
			timeoutMs: 20_000,
		});
		if (result.exitCode !== 0) {
			deps.log?.(
				`searchFiles: walk "${directory || "/"}" (depth ${depth}) failed (exit ${result.exitCode}): ${(result.stderr ?? "").trim()}`,
			);
			throw new Error(`Cannot list the workspace at ${root}.`);
		}
		const listing = parseWorkspaceListing(result.stdout, { truncated: result.truncated, prefix: directory });
		cache.remember(key, listing);
		return listing;
	}

	router.registerUnary(SERVICE, "searchFiles", async (request) => {
		const payload = (request ?? {}) as {
			query?: string;
			selectedType?: unknown;
			selected_type?: unknown;
			limit?: number;
			mentionsRequestId?: string;
		};
		const target = deps.target();
		const root = deps.workspaceRoot?.()?.trim();
		if (!target || !root) {
			// Rejecting rather than answering empty is deliberate: the picker keeps the list it already had and the
			// page's own error path runs, instead of a menu that silently shows nothing from then on.
			throw new Error(
				"Cannot search the workspace: no execution target is attached. Choose a workspace (Termux, a distro, or an SSH host) first.",
			);
		}

		const query = payload.query ?? "";
		const scope = parseMentionQuery(query);
		const filter = mentionTypeFilterOf(payload);
		const rankOptions = { type: filter, limit: payload.limit };
		const started = Date.now();

		const nearby = await listOneDirectory(target, root, scope.directory);
		let strategy = scope.directory ? `ls ${scope.directory}` : "ls /";
		let results = rankWorkspaceEntries(nearby, scope.leaf, rankOptions);

		// A name the top level cannot answer gets a deeper look — but only when nothing narrower was typed. With a
		// directory in the query the person already chose where to look and its contents are the answer; walking
		// beneath it would bury what they came for, and cost a walk per keystroke again. An empty query is browsing,
		// which wants the root's own entries, not a tree dump.
		if (!scope.directory && !scope.browsing && results.length < SHALLOW_RESULT_FLOOR) {
			const deeper = await walkUnder(target, root, scope.directory, DEEP_LISTING_DEPTH);
			results = rankWorkspaceEntries(mergeEntries(nearby, deeper), scope.leaf, rankOptions);
			strategy += ` +walk${DEEP_LISTING_DEPTH}`;
			if (results.length < SHALLOW_RESULT_FLOOR && LISTING_MAX_DEPTH > DEEP_LISTING_DEPTH) {
				const deepest = await walkUnder(target, root, scope.directory, LISTING_MAX_DEPTH);
				results = rankWorkspaceEntries(mergeEntries(nearby, deeper, deepest), scope.leaf, rankOptions);
				strategy += ` +walk${LISTING_MAX_DEPTH}`;
			}
		}

		deps.log?.(
			`searchFiles: "${query}" (${filter}) → ${results.length} rows via ${strategy} in ${Date.now() - started}ms`,
		);

		return {
			// `path` is workspace-relative, which is what the page turns into an `@/path` mention and every tool on
			// this host resolves against the workspace root. `type` must read "folder" for a directory — that is the
			// string the menu compares against (utils/context-mentions.ts), and anything else files it as a file.
			results: results.map((entry) => ({
				path: entry.path,
				type: entry.isDirectory ? "folder" : "file",
				label: entry.path.slice(entry.path.lastIndexOf("/") + 1),
			})),
			...(payload.mentionsRequestId ? { mentionsRequestId: payload.mentionsRequestId } : {}),
		};
	});

	return { clearListings: () => cache.clear() };
}

export interface WorkspaceEntry {
	path: string;
	isDirectory: boolean;
}

/** Where a typed `@` query points: which directory to list, and what to filter its names by. */
export interface MentionScope {
	/** Workspace-relative directory to list, `""` for the root. Always inside the workspace. */
	directory: string;
	/** The text after the last `/`, matched against that directory's names. */
	leaf: string;
	/** True when the query ended with `/`: the person is browsing, not filtering. */
	browsing: boolean;
}

/**
 * Split a mention query into the directory to list and the filter to apply inside it.
 *
 * The page writes mentions as `@/path`, so a leading slash means "from the workspace root", not an absolute device
 * path. `..` is resolved here so `@src/generated/../` lands on `src`, but it never escapes: anything that would walk
 * above the root is clamped to it, because this directory string ends up inside a shell command on someone's machine.
 */
export function parseMentionQuery(query: string): MentionScope {
	const raw = (query ?? "").trim().replace(/^@+/, "").replace(/\\/g, "/").replace(/^\/+/, "");
	const lastSlash = raw.lastIndexOf("/");
	if (lastSlash === -1) {
		// Nothing typed at all is browsing the project's top level, not a search for the empty string: one cheap
		// listing answers it, and escalating to a walk would bury the root under deep lookalikes.
		return { directory: "", leaf: raw, browsing: raw === "" };
	}
	const leaf = raw.slice(lastSlash + 1);
	const segments: string[] = [];
	let escaped = false;
	for (const segment of raw.slice(0, lastSlash).split("/")) {
		if (!segment || segment === ".") {
			continue;
		}
		if (segment === "..") {
			if (segments.length === 0) {
				// Nowhere left to climb. Everything below this point is reported from the root rather than silently
				// re-interpreting `..` as a directory named in the project.
				escaped = true;
				continue;
			}
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	return { directory: escaped ? "" : segments.join("/"), leaf, browsing: leaf === "" };
}

/**
 * Absolute path of a workspace-relative directory.
 *
 * The relative part is re-resolved here (`.` dropped, `..` popping) rather than trusted, because the result goes
 * straight into a shell command on someone's machine and must not be able to name anything above `root`.
 */
export function joinWorkspace(root: string, directory: string): string {
	const base = root.replace(/\/+$/, "");
	const segments: string[] = [];
	let escaped = false;
	for (const segment of directory.replace(/\\/g, "/").split("/")) {
		if (!segment || segment === ".") {
			continue;
		}
		if (segment === "..") {
			if (segments.length === 0) {
				escaped = true;
				continue;
			}
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	// Same rule as `parseMentionQuery`: once the path tries to leave the workspace, the answer is the workspace.
	if (escaped || segments.length === 0) {
		return base;
	}
	return `${base}/${segments.join("/")}`;
}

/**
 * Recently answered listings, keyed by what was asked for.
 *
 * Short-lived on purpose (see `LISTING_TTL_MS`): it exists so a burst of keystrokes does not re-list the same
 * directory, not to remember the tree. An upload clears it outright so a file that just landed is findable at once.
 */
export class ListingCache {
	private readonly stored = new Map<string, { at: number; listing: WorkspaceEntry[] }>();

	constructor(
		private readonly ttlMs: number = LISTING_TTL_MS,
		private readonly now: () => number = () => Date.now(),
	) {}

	peek(key: string): WorkspaceEntry[] | undefined {
		const hit = this.stored.get(key);
		if (!hit) {
			return undefined;
		}
		if (this.now() - hit.at > this.ttlMs) {
			this.stored.delete(key);
			return undefined;
		}
		return hit.listing;
	}

	remember(key: string, listing: WorkspaceEntry[]): void {
		this.stored.set(key, { at: this.now(), listing });
	}

	clear(): void {
		this.stored.clear();
	}

	get size(): number {
		return this.stored.size;
	}
}

/** What `registerFileSearchService` hands back, so the thing that changed the tree (an upload) can invalidate it. */
export interface FileSearchHandle {
	clearListings(): void;
}

/** Keep the first answer for each path; the shallow listing is fresher than a walk started moments later. */
function mergeEntries(...listings: WorkspaceEntry[][]): WorkspaceEntry[] {
	const seen = new Map<string, WorkspaceEntry>();
	for (const listing of listings) {
		for (const entry of listing) {
			if (!seen.has(entry.path)) {
				seen.set(entry.path, entry);
			}
		}
	}
	return [...seen.values()];
}
