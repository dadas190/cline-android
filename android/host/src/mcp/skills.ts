/**
 * Marketplace skills, installed into this app's own skills directory.
 *
 * **Why a phone can do this at all.** On a laptop `cline skill install` shells out to an npm CLI that clones the skill's
 * repository into `~/.cline/skills`. A phone cannot run that CLI — but it does not need to: what the CLI produces is a
 * directory of markdown, and everything needed to produce one is an HTTP GET plus a file write. The catalog row names the
 * repository (`repo`, or the first install argument) and which skill inside it (`--skill <name>`), so the host asks GitHub
 * for the commit tree, finds that directory, and downloads its files through the app's own bridge. No git, no node, no
 * Termux — and nothing is executed, which matters because a skill is somebody else's text.
 *
 * **Where they go: `<CLINE_DIR>/skills/<name>/`.** That is one of the directories `resolveSkillsConfigSearchPaths` reads
 * on every host, so a skill installed here is picked up by the next turn with no reload — and it is app-private storage,
 * which this process can write directly (unlike the workspace, which belongs to the execution target's UID). Global rather
 * than per-workspace is the matching choice too: switching workspaces would otherwise throw away what the user just
 * installed.
 *
 * **The tree is fetched once, and every file comes from that commit.** `git/trees/HEAD?recursive=1` answers the whole
 * repository layout in one call (≈170 KB for `cline/skills`) including each blob's size, so the budget is checked before a
 * single byte is downloaded, and files are then fetched by raw path at the returned commit sha — a skill cannot
 * half-install from one commit and half from the next because someone pushed mid-download.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const GITHUB_API = "https://api.github.com";
const GITHUB_RAW = "https://raw.githubusercontent.com";

/** One file of a skill. Bigger than this is not a skill asset; it is somebody's dataset. */
export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
/** One unpacked skill, all files together. */
export const MAX_SKILL_TOTAL_BYTES = 12 * 1024 * 1024;
/** Raw fetches in flight: a phone pays a round trip per file, and six saturates before it starts failing. */
const FILE_CONCURRENCY = 6;
/**
 * One install must end. The app's HTTP bridge bounds each request on its own (10 s to connect, long to read because a
 * streaming completion goes quiet between chunks), which is right for a call and wrong for a whole skill: twenty files that
 * each stall near the read limit would leave the page spinning with nothing to say. So the sequence races its own clock — see
 * `withinDeadline`. It is deliberately not `AbortSignal.timeout()`: a builtin timer never fires inside Javet (boot.js replaces
 * global `setTimeout` with a JS queue Kotlin ticks), and the bridge cannot be told to abort a request already in flight anyway.
 * This is a ceiling on the sequence, not a cancellation of the fetch.
 */
export const SKILL_INSTALL_DEADLINE_MS = 90_000;

/** What a directory an install is staging into is called — and what must never read as an installed skill. */
const STAGING_SUFFIX = ".installing";

/**
 * The file that makes a directory a skill, and the name the loader reads. One constant because rows carry **this path** while
 * resolvers work in **directories**: on device a row's `path` came back as `<root>/<name>/SKILL.md`, and code that compared it
 * against `<root>/<name>/SKILL.md/SKILL.md` read every real row as "not installed". Keeping the spelling in one place is what
 * stops the two halves disagreeing again.
 */
export const SKILL_FILE = "SKILL.md";

/** The part of a bridged `Response` these helpers read. */
interface SkillResponse {
	ok?: boolean;
	status?: number;
	json(): Promise<unknown>;
	arrayBuffer(): Promise<ArrayBuffer>;
}

export type SkillFetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<SkillResponse>;

/** Where skills live and how to say what happened. Injectable so tests use a temp directory. */
export interface SkillStore {
	/**
	 * Every skills directory this host lists, switches, and deletes, in the order the loader reads them — so **index 0 is
	 * where a new skill lands**. Defaults to `defaultSkillRoots()`.
	 */
	skillRoots?(): string[];
	log?(message: string): void;
	/** Ceiling on one install; overridable so a test does not wait 90 s. */
	installDeadlineMs?(): number;
}

export interface SkillDeps extends SkillStore {
	/** The app's bridged fetch. Only the installer needs it: the rest is storage. */
	fetch: SkillFetch;
}

/** The global skills directory Cline's loader reads, honouring `CLINE_DIR` exactly like the SDK does. */
export function defaultSkillsRoot(env: Record<string, string | undefined> = {}): string {
	const home = env.HOME?.trim() || homedir();
	const clineDir = env.CLINE_DIR?.trim() || join(home, ".cline");
	return join(clineDir, "skills");
}

/**
 * Both skills directories that live inside this app's own storage, in the order
 * `resolveSkillsConfigSearchPaths` reads them (`sdk/packages/shared/src/storage/paths.ts`): `<CLINE_DIR>/skills`, then
 * `$HOME/.agents/skills` — which on a phone is also app storage, because boot.js points `HOME` at it. Listing the second
 * one matters because the in-process loader searches it too: a skill dropped there loads, so the panel has to show and
 * manage it rather than leave a working skill invisible.
 *
 * Workspace skills are deliberately **not** managed here. The workspace lives on the execution target, and the loader
 * looks in four spellings of it, so listing them costs a directory read across the transport every time the panel opens
 * or a switch flips — the cost that made `@`-mention search read one scoped `ls`. Such a skill still loads; it just has
 * no row here.
 */
export function defaultSkillRoots(env: Record<string, string | undefined> = {}): string[] {
	const home = env.HOME?.trim() || homedir();
	return [defaultSkillsRoot(env), join(home, ".agents", "skills")];
}

function skillRootsOf(deps: SkillStore): string[] {
	const roots = deps.skillRoots?.();
	if (roots && roots.length > 0) {
		return roots;
	}
	return defaultSkillRoots(process.env ?? {});
}

/** Where a new skill lands: the first managed root, `<CLINE_DIR>/skills` by default. */
function installRootOf(deps: SkillStore): string {
	return skillRootsOf(deps)[0] ?? defaultSkillsRoot(process.env ?? {});
}

function text(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** The install arguments of a catalog row, defensively: the page hands these over as untyped JSON. */
function installArgsOf(entry: Record<string, unknown> | undefined): unknown[] {
	const install = entry?.install;
	if (!install || typeof install !== "object") {
		return [];
	}
	const args = (install as { args?: unknown }).args;
	return Array.isArray(args) ? args : [];
}

/** A directory name that cannot escape the skills root, whatever spelling a catalog row or repository uses. */
export function sanitizeSkillSegment(value: string | undefined): string {
	const cleaned = (value ?? "")
		.trim()
		.replace(/[\\/:*?"<>|\s]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-.]+/, "")
		.replace(/[-.]+$/, "");
	return cleaned.slice(0, 64);
}

/**
 * Which directory names could be this skill: the `--skill` argument first (that is what the publisher named), then the
 * row's `id` and display `name`. The same candidate set the desktop builds, so both hosts agree on "installed".
 */
export function skillNameCandidates(entry: Record<string, unknown>): string[] {
	const args = installArgsOf(entry);
	const named: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = text(args[index]);
		if ((arg === "--skill" || arg === "-s") && args[index + 1]) {
			named.push(String(args[index + 1]));
			index += 1;
			continue;
		}
		// `some-repo@skill-name` is the other spelling the skills CLI accepts.
		const filter = (arg ?? "").split("@")[1];
		if (filter) {
			named.push(filter);
		}
	}
	const candidates = [...named, text(entry?.id), text(entry?.name)]
		.map(sanitizeSkillSegment)
		.filter((candidate) => candidate.length > 0);
	return [...new Set(candidates)];
}

/** `owner/repo` from a slug, a URL, or a deep `/tree/<ref>/<path>` link — plus that ref and directory when present. */
export function parseSkillSource(
	values: Array<string | undefined>,
): { repo: string; ref?: string; directory?: string } | undefined {
	for (const value of values) {
		const raw = text(value);
		if (!raw) {
			continue;
		}
		// Two shapes are accepted, and only these. A URL has to be on github.com: the API calls below are made against
		// api.github.com, so a GitLab or Bitbucket row would otherwise be fetched from GitHub under a guessed owner and
		// fail as "no such repository" for a repository that exists. A bare value has to be an `owner/repo` slug with no
		// host in it — which also rules out the ssh clone form (`git@github.com:owner/repo.git`), whose colon would arrive
		// here as part of an owner name that cannot exist.
		const isUrl = /^[a-z]+:\/\//i.test(raw);
		const hostless = raw.replace(/^https?:\/\/www\./i, "").replace(/^https?:\/\/github\.com\//i, "");
		if (isUrl ? !/^https?:\/\/(www\.)?github\.com\//i.test(raw) : raw.includes(":") || hostless !== raw) {
			continue;
		}
		const segments = hostless.split("/").filter((segment) => segment.length > 0);
		if (segments.length < 2) {
			continue;
		}
		const owner = segments[0];
		const repository = segments[1];
		// GitHub organization names are alphanumeric plus hyphens — no dots — so requiring that of the owner also rejects
		// a value that still carries a host (`www.github.com/owner/repo`). Repository names may contain dots, hence the wider
		// second pattern.
		if (!owner || !repository || !/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repository)) {
			continue;
		}
		const repo = `${owner}/${repository.replace(/\.git$/i, "")}`;
		const treeAt = segments.indexOf("tree");
		const refSegment = treeAt < 0 ? undefined : segments[treeAt + 1];
		if (!refSegment) {
			return { repo };
		}
		// A `/tree/<ref>/skills/<name>` link names the branch the publisher pointed at. Refs containing slashes exist but
		// are rare, and a wrong one fails as a 404 rather than installing something unintended.
		const ref = refSegment;
		// The link points at the skill's own directory, which is what `findSkillDirectory` wants: it checks
		// `<hint>/SKILL.md`. Anything past a file name (a blob link) would only ever miss, so trailing slashes go first.
		const directory = segments
			.slice(treeAt + 2)
			.join("/")
			.replace(/\/+$/, "");
		return { repo, ref, ...(directory ? { directory } : {}) };
	}
	return undefined;
}

interface TreeEntry {
	path: string;
	type: string;
	size?: number;
}

/** The shallowest directory named one of `candidates` that actually holds a `SKILL.md`. */
export function findSkillDirectory(
	tree: readonly TreeEntry[],
	candidates: readonly string[],
	directoryHint?: string,
): string | undefined {
	const files = new Set(tree.filter((entry) => entry.type === "blob").map((entry) => entry.path));
	if (directoryHint && files.has(`${directoryHint}/${SKILL_FILE}`)) {
		return directoryHint;
	}
	const wanted = new Set(candidates.map((candidate) => candidate.toLowerCase()));
	const matches = tree
		.filter((entry) => entry.type === "tree" && wanted.has(basename(entry.path).toLowerCase()) && files.has(`${entry.path}/${SKILL_FILE}`))
		.sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path));
	const first = matches[0];
	if (first) {
		return first.path;
	}
	// A repository that *is* one skill keeps `SKILL.md` at the root.
	return candidates.length > 0 && files.has(SKILL_FILE) ? "" : undefined;
}

async function fetchCommitTree(deps: SkillDeps, repo: string, ref: string): Promise<{ sha: string; tree: TreeEntry[] }> {
	const url = `${GITHUB_API}/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
	let response: SkillResponse;
	try {
		response = await deps.fetch(url, { headers: { Accept: "application/vnd.github+json" } });
	} catch (error) {
		throw new Error(`Could not reach github.com for ${repo}: ${String((error as Error)?.message ?? error)}`);
	}
	if (!response?.ok) {
		const status = String(response?.status ?? "?");
		const why =
			status === "404"
				? `no such repository or ref (${ref})`
				: status === "403"
					? "GitHub rate-limited this device — try again in an hour"
					: `HTTP ${status}`;
		throw new Error(`Could not read ${repo}: ${why}.`);
	}
	const body = (await response.json()) as { sha?: unknown; tree?: unknown; truncated?: unknown };
	if (!Array.isArray(body?.tree)) {
		throw new Error(`${repo} did not answer with a repository tree.`);
	}
	if (body.truncated === true) {
		throw new Error(`${repo} is too large to browse from here. Install that skill on a computer instead.`);
	}
	const tree = (body.tree as unknown[]).filter(
		(entry): entry is TreeEntry =>
			!!entry && typeof (entry as TreeEntry).path === "string" && typeof (entry as TreeEntry).type === "string",
	);
	return { sha: text(body.sha) ?? ref, tree };
}

/** A path inside the skills root, or nothing. GitHub paths are POSIX and relative; a hostile repository is not. */
function safeJoin(root: string, ...parts: string[]): string | undefined {
	const boundary = resolve(root);
	const target = resolve(boundary, ...parts);
	// Compared with `relative`, not a `startsWith("<root>/")`: the separator is whatever this platform uses, and on a
	// backslash host that literal never matches — every path, including the legitimate ones, reads as outside the root.
	const within = relative(boundary, target);
	return within === "" || (!within.startsWith(`..${sep}`) && within !== ".." && !isAbsolute(within)) ? target : undefined;
}

async function downloadInPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		for (;;) {
			const index = next;
			next += 1;
			const item = items[index];
			if (item === undefined) {
				return;
			}
			await worker(item);
		}
	});
	await Promise.all(runners);
}

export interface SkillInstallResult {
	name: string;
	files: number;
	bytes: number;
	path: string;
	skipped: string[];
}

/**
 * One install at a time per skill, keyed on what identifies it: two taps on two cards would otherwise both download the same
 * repository and both rename into the same directory. The key is the repo plus the names the row could install as, because the
 * destination itself is only known once the tree comes back.
 */
const installsInFlight = new Set<string>();

function reserveInstall(key: string): (() => void) | undefined {
	if (installsInFlight.has(key)) {
		return undefined;
	}
	installsInFlight.add(key);
	return () => installsInFlight.delete(key);
}

/**
 * Race one step against the install's remaining budget. The timer is the global `setTimeout`, which boot.js replaces with a JS
 * queue Kotlin ticks — `node:timers/promises` and `AbortSignal.timeout()` never fire inside Javet, so neither may be used here.
 * A step that loses the race runs on until the bridge gives up, because a request already in flight cannot be cancelled; its
 * rejection is therefore swallowed, and the `.installing` directory it may still write into is hidden from the lister and deleted
 * by the next attempt.
 */
function withinDeadline<T>(step: Promise<T>, remainingMs: number, phase: string): Promise<T> {
	step.catch(() => {});
	if (remainingMs <= 0) {
		return Promise.reject(new Error(`Installing this skill ran out of time while it tried to ${phase}. Nothing on this device changed.`));
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expiry = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(
				new Error(
					`Installing this skill took longer than ${Math.max(1, Math.round(remainingMs / 1000))} s while it tried to ${phase}. The install was abandoned; nothing on this device changed.`,
				),
			);
		}, remainingMs);
	});
	return Promise.race([step, expiry]).finally(() => {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	});
}

/** Fetch a catalog skill and write it into the first managed skills directory. Throws with the reason when it cannot. */
export async function installMarketplaceSkill(entry: Record<string, unknown>, deps: SkillDeps): Promise<SkillInstallResult> {
	const args = installArgsOf(entry).map(text);
	const source = parseSkillSource([text(entry?.sourceUrl), text(entry?.repo), text(entry?.homepage), ...args]);
	if (!source) {
		throw new Error("This skill has no GitHub source in the catalog, so there is nothing to download.");
	}
	const candidates = skillNameCandidates(entry);
	// Checked before a byte is fetched: the common case is a row whose `--skill` name is the directory it installs as, and a
	// user's own skill in `$HOME/.agents/skills` should cost them nothing to be told about, not a round trip to GitHub.
	for (const candidate of candidates) {
		const shadowed = shadowedBy(deps, candidate);
		if (shadowed) {
			refuseShadowing(candidate, shadowed);
		}
	}
	const release = reserveInstall(`${source.repo}::${source.directory ?? ""}::${candidates.join(",")}`);
	if (!release) {
		throw new Error(`"${candidates[0] ?? source.repo}" is already being installed on this device — wait for that to finish.`);
	}
	const deadlineMs = deps.installDeadlineMs?.() ?? SKILL_INSTALL_DEADLINE_MS;
	const startedAt = Date.now();
	const remaining = (): number => deadlineMs - (Date.now() - startedAt);

	try {
		const { sha, tree } = await withinDeadline(
			fetchCommitTree(deps, source.repo, source.ref ?? "HEAD"),
			remaining(),
			"read the file list from github.com",
		);
		return await writeSkillFromTree(deps, { root: installRootOf(deps), source, candidates, sha, tree, remaining });
	} finally {
		release();
	}
}

interface InstallTarget {
	root: string;
	source: { repo: string; ref?: string; directory?: string };
	candidates: string[];
	sha: string;
	tree: TreeEntry[];
	/** Time left in this install's budget; see `withinDeadline`. */
	remaining(): number;
}

/** The second half of an install: pick the skill's directory, settle the budget, fetch every file, then move it into place. */
async function writeSkillFromTree(deps: SkillDeps, ctx: InstallTarget): Promise<SkillInstallResult> {
	const { root, source, candidates, sha, tree, remaining } = ctx;
	const directory = findSkillDirectory(tree, candidates, source.directory);
	if (directory === undefined) {
		throw new Error(`"${source.repo}" has no skill named ${candidates.slice(0, 2).join(" or ") || "(unnamed)"} at ${sha.slice(0, 7)}.`);
	}

	const name = sanitizeSkillSegment(directory ? basename(directory) : candidates[0]);
	if (!name) {
		throw new Error(`"${directory}" is not a usable skill directory name.`);
	}
	const target = safeJoin(root, name);
	if (!target) {
		throw new Error(`Refusing to install a skill outside ${root}.`);
	}
	// The tree gets the last word: what lands in `<CLINE_DIR>/skills/<name>` is what the loader will find first, whatever the
	// row's own names looked like when the cheap check above ran.
	const shadowed = shadowedBy(deps, name);
	if (shadowed) {
		refuseShadowing(name, shadowed);
	}

	// The tree already carries sizes, so the budget settles before a byte moves: a 40 MB "skill" must cost one API call to
	// discover, not a download that has to be abandoned halfway through.
	const prefix = directory ? `${directory}/` : "";
	const kept: TreeEntry[] = [];
	const skipped: string[] = [];
	let total = 0;
	for (const file of tree) {
		if (file.type !== "blob" || !file.path.startsWith(prefix)) {
			continue;
		}
		if (!safeJoin(target, file.path.slice(prefix.length))) {
			skipped.push(file.path);
			continue;
		}
		const size = typeof file.size === "number" ? file.size : 0;
		if (size > MAX_SKILL_FILE_BYTES || total + size > MAX_SKILL_TOTAL_BYTES) {
			skipped.push(file.path);
			continue;
		}
		total += size;
		kept.push(file);
	}
	if (kept.length === 0) {
		throw new Error(`The "${name}" skill has no files that can be installed from here.`);
	}

	// Staged beside its final name and moved in at the end, for two reasons. A skill is loaded by directory scan on
	// every turn, so a half-written one would be handed to the model; and re-installing over an existing copy has to
	// not leave files behind that the new version deleted. The swap itself (`renameSync` within this directory) is as
	// close to atomic as app-private storage gets.
	const staging = `${target}.installing`;
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	let bytes = 0;
	try {
		await withinDeadline(
			downloadInPool(kept, FILE_CONCURRENCY, async (file) => {
				const relativePath = file.path.slice(prefix.length);
				const response = await deps.fetch(`${GITHUB_RAW}/${source.repo}/${sha}/${encodeURI(file.path)}`);
				if (!response?.ok) {
					throw new Error(`Could not download ${relativePath}: HTTP ${String(response?.status ?? "?")}.`);
				}
				const payload = new Uint8Array(await response.arrayBuffer());
				const destination = safeJoin(staging, relativePath);
				if (!destination) {
					throw new Error(`Refusing to write ${relativePath} outside ${root}.`);
				}
				mkdirSync(dirname(destination), { recursive: true });
				writeFileSync(destination, payload);
				bytes += payload.byteLength;
			}),
			remaining(),
			"download its files",
		);
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		deps.log?.(`[skills] install of ${name} failed; the previous copy, if any, is untouched`);
		throw error;
	}
	// Only now does the finished directory become the skill the loader will find.
	rmSync(target, { recursive: true, force: true });
	renameSync(staging, target);

	deps.log?.(`[skills] installed ${name}: ${kept.length} file(s), ${bytes} bytes from ${source.repo}@${sha.slice(0, 7)}`);
	if (skipped.length > 0) {
		deps.log?.(`[skills] skipped ${skipped.length} oversized or unsafe file(s) of ${name}`);
	}
	return { name, files: kept.length, bytes, path: target, skipped };
}

/**
 * A path inside `root`, never `root` itself. `safeJoin` allows the boundary (it is what a write into the root wants); a row
 * claiming the root as its own skill directory must not resolve, or trashing that row would delete every skill in it.
 */
function managedChild(root: string, candidate: string): string | undefined {
	const boundary = resolve(root);
	const target = resolve(boundary, candidate);
	const within = relative(boundary, target);
	if (within === "" || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
		return undefined;
	}
	return target;
}

/**
 * The directory a row points at by its own `path`, when that path belongs to one of the managed roots.
 *
 * Both app-global directories get rows, so two rows can carry one skill name out of two different files, and the copy the user
 * tapped is the copy the switch or the trash belongs to. A row's `path` is what the lister read — **the `SKILL.md` file**, not
 * its directory — so that spelling is normalized here; a caller that built the entry by hand may pass either, and both mean the
 * same skill.
 *
 * `refuse` means the claim was specific enough to outrank a search by name but does not point at an installed skill: the row
 * named a managed root itself (or a `SKILL.md` sitting directly in one), or a directory inside one that no longer holds a
 * `SKILL.md`. Such a row gets "not installed" instead of quietly resolving to a same-named copy elsewhere, because an entry comes
 * back from the webview and this module is the only place the host deletes files. A claim outside every managed root is simply not
 * ours to touch and falls back.
 */
function claimedSkillDirectory(
	entry: Record<string, unknown>,
	deps: SkillStore,
): { directory?: string; refuse: boolean } {
	const claimed = text(entry?.path);
	if (!claimed) {
		return { refuse: false };
	}
	let insideAManagedRoot = false;
	for (const root of skillRootsOf(deps)) {
		const boundary = resolve(root);
		if (resolve(claimed) === boundary) {
			deps.log?.(`[skills] a row claimed the skills directory itself, which is not a skill: ${claimed}`);
			return { refuse: true };
		}
		const direct = managedChild(root, claimed);
		if (!direct) {
			continue;
		}
		insideAManagedRoot = true;
		const directory = basename(direct).toLowerCase() === SKILL_FILE.toLowerCase() ? dirname(direct) : direct;
		// `<root>/SKILL.md` would make the root itself the skill directory, which is every skill at once.
		if (resolve(directory) === boundary) {
			continue;
		}
		if (existsSync(join(directory, SKILL_FILE))) {
			return { directory, refuse: false };
		}
	}
	if (insideAManagedRoot) {
		deps.log?.(`[skills] a row's path is inside a managed root but holds no skill any more: ${claimed}`);
		return { refuse: true };
	}
	deps.log?.(`[skills] ignored a skill path outside the managed directories: ${claimed}`);
	return { refuse: false };
}

/**
 * The directory a catalog skill is installed in, or nothing when it is not.
 *
 * A row that carries its own path is authoritative (see `claimedSkillDirectory`), which is what makes two same-named copies
 * in different roots switch and delete independently. Without a path — a row built from a name alone — roots are searched in
 * loader order, so `<CLINE_DIR>/skills` shadows `$HOME/.agents/skills` and the operation lands on the copy that loads.
 */
export function installedSkillDirectory(entry: Record<string, unknown>, deps: SkillStore): string | undefined {
	const claim = claimedSkillDirectory(entry, deps);
	if (claim.refuse) {
		return undefined;
	}
	if (claim.directory) {
		return claim.directory;
	}
	for (const root of skillRootsOf(deps)) {
		for (const candidate of skillNameCandidates(entry)) {
			const dir = safeJoin(root, candidate);
			if (dir && existsSync(join(dir, SKILL_FILE))) {
				return dir;
			}
		}
	}
	return undefined;
}

/**
 * An existing copy of `name` in a managed root this host does not install into — `$HOME/.agents/skills`, where a hand-written
 * or desktop-synced skill lives. Nothing here may overwrite or hide that: it is the user's own file, not something Cline put
 * there, and it has no row of its own once a same-named copy lands in front of it in loader order.
 */
function shadowedBy(deps: SkillStore, name: string): string | undefined {
	for (const root of skillRootsOf(deps).slice(1)) {
		const directory = safeJoin(root, name);
		if (directory && existsSync(join(directory, SKILL_FILE))) {
			return directory;
		}
	}
	return undefined;
}

/** Why an install stops when it would cover someone else's skill, and what to do about it. */
function refuseShadowing(name: string, shadowed: string): never {
	throw new Error(
		`"${name}" is already installed at ${shadowed}. A copy installed here would load instead of that one, so remove it first — its row in the Installed list has a trash button — then install again.`,
	);
}

export function uninstallMarketplaceSkill(entry: Record<string, unknown>, deps: SkillStore): { name: string; path: string } {
	const directory = installedSkillDirectory(entry, deps);
	if (!directory) {
		throw new Error(`No skill named ${skillNameCandidates(entry)[0] ?? text(entry?.id) ?? "that"} is installed on this device.`);
	}
	rmSync(directory, { recursive: true, force: true });
	deps.log?.(`[skills] removed ${basename(directory)}`);
	return { name: basename(directory), path: directory };
}

/**
 * A SKILL.md split into its frontmatter block and everything after it, or no block at all. The delimiters come back verbatim
 * so a rewrite can keep the file's own style: core re-serializes the whole block with `YAML.stringify`, which would drop every
 * comment and reorder every key the author wrote, and this file belongs to the skill's author.
 */
interface FrontmatterParts {
	/** The opening delimiter as written (`---\n` or `---\r\n`). */
	open: string;
	/** The lines strictly between the delimiters, without their line endings. */
	lines: string[];
	/** The closing delimiter as written (`\n---`). */
	close: string;
	/** Everything after the closing delimiter, including the newline that follows it. */
	tail: string;
}

const FRONTMATTER = /^(---\r?\n)([\s\S]*?)(\r?\n---)([\s\S]*)$/;

function splitFrontmatter(content: string): { bom: string; body: string; parts?: FrontmatterParts } {
	const bom = content.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
	const body = bom ? content.slice(1) : content;
	const match = FRONTMATTER.exec(body);
	if (!match || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
		return { bom, body };
	}
	return {
		bom,
		body,
		parts: { open: match[1], lines: match[2].split(/\r?\n/), close: match[3], tail: match[4] ?? "" },
	};
}

/**
 * The value of a **top-level** frontmatter key — column 0 only. Core parses the block as YAML and reads its top level, so an
 * indented `metadata:\n  disabled: false` is the publisher's own field: reading it as this switch would report a skill off that
 * is on, and rewriting it would delete somebody's metadata.
 */
function topLevelValue(lines: readonly string[], key: string): string | undefined {
	for (const line of lines) {
		const match = new RegExp(`^${key}[ \\t]*:[ \\t]*(.*)$`).exec(line);
		if (match && match[1] !== undefined) {
			return match[1].trim().replace(/^["'](.*)["']$/, "$1");
		}
	}
	return undefined;
}

const isTopLevelDisabledLine = (line: string): boolean => /^disabled[ \t]*:/.test(line);
const isTopLevelEnabledLine = (line: string): boolean => /^enabled[ \t]*:/.test(line);

/** `true` / `false` as YAML and core's `parseBooleanField` spell them; anything else is not a decision either way. */
const readsAsFalse = (value: string | undefined): boolean => value !== undefined && /^false$/i.test(value);
const readsAsTrue = (value: string | undefined): boolean => value !== undefined && /^true$/i.test(value);

/**
 * `disabled:` / `enabled:` from a SKILL.md frontmatter block — the switch the skill loader itself obeys, with core's precedence
 * (`parseBooleanField(data.disabled) ?? parseBooleanField(data.enabled) === false`): a top-level `disabled` answers for the skill
 * whether it says true or false, and `enabled` is consulted only when there is no `disabled` line at all. Indented spellings of
 * either key belong to the publisher and say nothing about this switch.
 */
export function frontmatterDisabled(content: string): boolean {
	const { parts } = splitFrontmatter(content);
	if (!parts) {
		return false;
	}
	const disabled = topLevelValue(parts.lines, "disabled");
	if (disabled !== undefined) {
		return readsAsTrue(disabled);
	}
	return readsAsFalse(topLevelValue(parts.lines, "enabled"));
}

/** An Installed row's summary stays short: it travels in a state frame every time the panel opens. */
const DESCRIPTION_LIMIT = 300;

/**
 * The skill's own `description`, for the Installed row — what makes a list of directory names readable on a phone. A block
 * scalar (`description: >`) carries its text on the indented lines below, so those are folded in.
 */
export function frontmatterDescription(content: string): string | undefined {
	const { parts } = splitFrontmatter(content);
	if (!parts) {
		return undefined;
	}
	const cap = (value: string): string => (value.length > DESCRIPTION_LIMIT ? `${value.slice(0, DESCRIPTION_LIMIT - 3)}...` : value);
	for (let index = 0; index < parts.lines.length; index += 1) {
		const match = /^description[ \t]*:[ \t]*(.*)$/.exec(parts.lines[index] ?? "");
		if (!match || match[1] === undefined) {
			continue;
		}
		const inline = match[1].trim().replace(/^["'](.*)["']$/, "$1");
		// A block scalar (`description: >` or `|`, with the optional chomping/indentation indicators) carries no text on its
		// own line — the sentence is the indented ones below, so those are folded in rather than reported as ">".
		if (inline.length > 0 && !/^[>|][-+]?\d*[-+]?$/.test(inline)) {
			return cap(inline);
		}
		const folded: string[] = [];
		while (index + 1 < parts.lines.length && /^[ \t]+\S/.test(parts.lines[index + 1] ?? "")) {
			index += 1;
			folded.push((parts.lines[index] ?? "").trim());
		}
		return folded.length > 0 ? cap(folded.join(" ")) : undefined;
	}
	return undefined;
}

/**
 * Flip a skill's own on/off switch by rewriting its frontmatter, which is the flag the loader reads.
 *
 * The rules mirror core's `updateSkillMarkdownEnabledState`
 * (`sdk/packages/core/src/extensions/config/skill-frontmatter-toggle.ts`) so that a switch flipped here lands in the state the
 * desktop would have written — pinned against that function itself in `test/marketplace-skills.test.ts`. It writes `disabled`
 * rather than `enabled: false`, because that is what core's parser treats as authoritative
 * (`parseBooleanField(data.disabled) ?? parseBooleanField(data.enabled) === false`); it deletes the `disabled` line when turning
 * a skill on, and an `enabled` line **only when that line said false**, so a publisher who wrote `enabled: true` keeps it; and it
 * never touches an indented key. What differs on purpose is the rest of the file: core re-serializes the block through
 * `YAML.stringify`, which would strip its comments and reorder the author's keys, so this edits only the flag lines and leaves
 * everything else — including line endings — where it was.
 */
export function setSkillDisabled(entry: Record<string, unknown>, disabled: boolean, deps: SkillStore): string {
	const directory = installedSkillDirectory(entry, deps);
	if (!directory) {
		throw new Error(`No skill named ${skillNameCandidates(entry)[0] ?? text(entry?.id) ?? "that"} is installed on this device.`);
	}
	const path = join(directory, SKILL_FILE);
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`Could not read ${path}: ${String((error as Error)?.message ?? error)}`);
	}

	const { bom, body, parts } = splitFrontmatter(content);
	if (!parts) {
		// Nothing to edit. Only switching off needs a block; something with no frontmatter was never switched off, so turning it
		// on is already the state asked for — and core returns the file untouched in that case too.
		if (disabled) {
			writeFileSync(path, `${bom}---\ndisabled: true\n---\n${body}`);
			deps.log?.(`[skills] disabled ${basename(directory)}`);
		}
		return directory;
	}

	const kept = parts.lines.filter((line) => {
		if (isTopLevelDisabledLine(line)) {
			return false;
		}
		if (!disabled && isTopLevelEnabledLine(line)) {
			return !readsAsFalse(topLevelValue([line], "enabled"));
		}
		return true;
	});
	if (disabled) {
		kept.push("disabled: true");
	}

	const eol = /^---\r\n/m.test(body) ? "\r\n" : "\n";
	const inner = kept.join(eol);
	if (inner.trim().length === 0) {
		// A block with no keys left in it is not a block. Core drops it and returns the body, consuming one newline after the
		// closing delimiter; this matches, so toggling a two-line managed file back on gives the original bytes.
		writeFileSync(path, `${bom}${parts.tail.replace(/^\r?\n/, "")}`);
	} else {
		writeFileSync(path, `${bom}${parts.open}${inner}${parts.close}${parts.tail}`);
	}

	deps.log?.(`[skills] ${disabled ? "disabled" : "enabled"} ${basename(directory)}`);
	return directory;
}

export interface InstalledSkill {
	name: string;
	path: string;
	disabled: boolean;
	description?: string;
}

/**
 * Every installed skill across the managed roots, for the Installed tab. A name present in two roots produces two rows — the
 * desktop lists per directory too, and collapsing them would hide which copy a switch is about to change.
 */
export function listInstalledSkills(deps: SkillStore): InstalledSkill[] {
	const rows: InstalledSkill[] = [];
	for (const root of skillRootsOf(deps)) {
		if (!existsSync(root)) {
			continue;
		}
		let names: string[];
		try {
			names = readdirSync(root, { withFileTypes: true })
				// `.installing` is where an install stages. One that died between creating the directory and renaming it leaves a
				// `SKILL.md` behind, and without this filter the loader would go on offering `my-skill.installing` as a skill.
				.filter(
					(entry) => entry.isDirectory() && !entry.name.endsWith(STAGING_SUFFIX) && existsSync(join(root, entry.name, SKILL_FILE)),
				)
				.map((entry) => entry.name);
		} catch (error) {
			deps.log?.(`[skills] cannot list ${root}: ${String((error as Error)?.message ?? error)}`);
			continue;
		}
		for (const name of names) {
			const path = join(root, name, SKILL_FILE);
			let disabled = false;
			let description: string | undefined;
			try {
				const content = readFileSync(path, "utf8");
				disabled = frontmatterDisabled(content);
				description = frontmatterDescription(content);
			} catch {
				// An unreadable file is not a reason to hide the skill — the loader reports it when the model asks for it.
			}
			rows.push({ name, path, disabled, ...(description ? { description } : {}) });
		}
	}
	return rows.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}
