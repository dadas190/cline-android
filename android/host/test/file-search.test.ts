/**
 * The `@` menu's workspace search: the listing script the target runs, and the ranking that turns a few typed
 * characters into the file or folder the user meant.
 *
 * Both halves get tested on their own because they fail differently. A wrong script means the menu shows nothing
 * (or shows `node_modules`), which is a device-only symptom; a wrong ranking means it shows the right files in an
 * order that makes the user type the whole path anyway, which is visible from data alone.
 */

import { describe, expect, it } from "bun:test";
import { RpcRouter } from "../src/rpc/router";
import {
	buildDirectoryListingScript,
	buildWorkspaceListingScript,
	joinWorkspace,
	LISTING_MAX_DEPTH,
	ListingCache,
	LISTING_TTL_MS,
	MENTION_RESULT_LIMIT,
	mentionTypeFilterOf,
	parseMentionQuery,
	parsePlainListing,
	parseWorkspaceListing,
	rankWorkspaceEntries,
	registerFileSearchService,
	type WorkspaceEntry,
	type WorkspaceListingTarget,
} from "../src/rpc/services/file-search";
import type { HostInbound, HostOutbound } from "../src/protocol";

const ROOT = "/data/data/com.termux/files/home/proj";

describe("buildWorkspaceListingScript", () => {
	it("lists the tree relative to a quoted root, pruned and capped", () => {
		const script = buildWorkspaceListingScript("/home/me/my project");
		expect(script).toContain("cd '/home/me/my project'");
		expect(script).toContain("-maxdepth 8");
		expect(script).toContain("-name 'node_modules' -prune -o");
		expect(script).toContain("-name '.git' -prune -o");
		expect(script).toContain(`head -n 2001`);
	});

	it("survives a root containing a single quote", () => {
		const script = buildWorkspaceListingScript("/home/o'brien/proj");
		expect(script).toContain(`cd '/home/o'\\''brien/proj'`);
	});
});

describe("parseWorkspaceListing", () => {
	it("reads the type-and-path lines into workspace-relative entries", () => {
		const entries = parseWorkspaceListing("./\nd\tsrc\nf\tREADME.md\nf\tsrc/app.ts\n");
		expect(entries).toEqual([
			{ path: "src", isDirectory: true },
			{ path: "README.md", isDirectory: false },
			{ path: "src/app.ts", isDirectory: false },
		]);
	});

	it("keeps a name with a space and drops anything that is not a type-and-path line", () => {
		const entries = parseWorkspaceListing("f\tsrc/my note.md\nfind: permission denied\n\n");
		expect(entries).toEqual([{ path: "src/my note.md", isDirectory: false }]);
	});

	it("drops the partial last line of a listing cut at the transport budget", () => {
		const truncated = parseWorkspaceListing("f\ta.ts\nf\tsrc/long-na", { truncated: true });
		expect(truncated).toEqual([{ path: "a.ts", isDirectory: false }]);
		// The same bytes are whole when nothing was cut.
		expect(parseWorkspaceListing("f\ta.ts\nf\tsrc/long-na").length).toBe(2);
	});
});

/** A small project with the noise a real one carries. */
const FIXTURE: WorkspaceEntry[] = [
	{ path: "README.md", isDirectory: false },
	{ path: "package.json", isDirectory: false },
	{ path: "src", isDirectory: true },
	{ path: "src/app.ts", isDirectory: false },
	{ path: "src/components", isDirectory: true },
	{ path: "src/components/AppHeader.tsx", isDirectory: false },
	{ path: "src/scripts/deploy.ts", isDirectory: false },
	{ path: "android/build/output.apk", isDirectory: false },
	{ path: "node_modules/left-pad/index.js", isDirectory: false },
];

describe("rankWorkspaceEntries", () => {
	const paths = (query: string, options = {}) =>
		rankWorkspaceEntries(FIXTURE, query, options).map((entry) => entry.path);

	it("puts a prefix match above one further down the name", () => {
		expect(paths("app")).toEqual(["src/app.ts", "src/components/AppHeader.tsx"]);
	});

	it("prefers the shallower of two equally good matches", () => {
		expect(paths("readme")[0]).toBe("README.md");
	});

	it("matches a query with a slash against the whole path", () => {
		expect(paths("src/comp")).toEqual(["src/components", "src/components/AppHeader.tsx"]);
	});

	it("still lands on a file when the name is typed out of order", () => {
		expect(paths("depoy")[0]).toBe("src/scripts/deploy.ts");
	});

	it("never offers a path through a pruned directory", () => {
		expect(paths("index")).toEqual([]);
		expect(paths("output")).toEqual([]);
	});

	it("honours the type the menu asked for", () => {
		expect(paths("src", { type: "folder" })).toContain("src/components");
		expect(paths("src", { type: "folder" })).not.toContain("src/app.ts");
		expect(paths("app", { type: "file" })).not.toContain("src/components");
	});

	it("shows the top of the project before anything is typed", () => {
		const first = rankWorkspaceEntries(FIXTURE, "", { limit: 3 }).map((entry) => entry.path);
		// Nothing to rank on, so the root's own entries come first, alphabetically — and a folder at the top
		// outranks nothing; it is simply listed where its name falls.
		expect(first).toEqual(["README.md", "package.json", "src"]);
	});

	it("caps what it hands the picker", () => {
		const many: WorkspaceEntry[] = Array.from({ length: MENTION_RESULT_LIMIT + 10 }, (_, i) => ({
			path: `f${i}.ts`,
			isDirectory: false,
		}));
		expect(rankWorkspaceEntries(many, "").length).toBe(MENTION_RESULT_LIMIT);
	});
});

describe("FileService.searchFiles", () => {
	/** What `ls -1Ap` answers for the root and for `src`, dotfiles and noise included. */
	const ROOT_LS = ["README.md", "package.json", ".git/", "node_modules/", "src/"].join("\n");
	const SRC_LS = ["app.ts", "components/", "notes.md"].join("\n");
	/** What a `find` walk answers: type-tagged paths relative to wherever it started. */
	const DEEP = ["d\tsrc", "f\tREADME.md", "f\tpackage.json", "f\tsrc/app.ts", "f\tsrc/components/AppHeader.tsx"].join(
		"\n",
	);

	/** A target that answers an `ls` with depth-1 names and a `find` with the whole tree, recording each command. */
	function scriptTarget(): { target: WorkspaceListingTarget; requests: Array<{ command: string; cwd?: string }> } {
		const requests: Array<{ command: string; cwd?: string }> = [];
		const target: WorkspaceListingTarget = {
			exec: async (request) => {
				requests.push(request);
				if (request.command.includes("ls -1Ap")) {
					const directory = /cd '([^']+)'/.exec(request.command)?.[1] ?? "";
					return { stdout: directory === `${ROOT}/src` ? SRC_LS : ROOT_LS, exitCode: 0 };
				}
				return { stdout: DEEP, exitCode: 0 };
			},
		};
		return { target, requests };
	}

	function setup(options: { target?: WorkspaceListingTarget | null; root?: string; now?: () => number } = {}) {
		const frames: HostOutbound[] = [];
		const logs: string[] = [];
		const router = new RpcRouter((frame) => frames.push(frame));
		const handle = registerFileSearchService(router, {
			target: () => ("target" in options ? (options.target ?? null) : scriptTarget().target),
			workspaceRoot: () => options.root ?? ROOT,
			log: (message) => void logs.push(message),
			...(options.now ? { now: options.now } : {}),
		});

		const call = async (message: Record<string, unknown>): Promise<SearchReply> => {
			const inbound: HostInbound = {
				type: "grpc_request",
				grpc_request: {
					service: "cline.FileService",
					method: "searchFiles",
					message,
					request_id: `req-${frames.length}`,
					is_streaming: false,
				},
			};
			await router.handle(inbound);
			return frames.at(-1) as SearchReply;
		};

		return { call, logs, handle };
	}

	interface SearchReply {
		grpc_response?: {
			message?: { results?: Array<{ path: string; type: string; label: string }>; mentionsRequestId?: string };
			error?: string;
		};
	}

	const pathsOf = (reply: SearchReply): string[] => (reply.grpc_response?.message?.results ?? []).map((r) => r.path);

	it("returns ranked results with basename labels and echoes the request id", async () => {
		const { call } = setup({});
		const reply = await call({ query: "app", selectedType: 0, mentionsRequestId: "m-1" });
		expect(pathsOf(reply)).toEqual(["src/app.ts", "src/components/AppHeader.tsx"]);
		expect(reply.grpc_response?.message?.results?.[0]).toEqual({
			path: "src/app.ts",
			type: "file",
			label: "app.ts",
		});
		expect(reply.grpc_response?.message?.mentionsRequestId).toBe("m-1");
	});

	it("types a folder as \"folder\", which is the string the menu branches on", async () => {
		const { call } = setup({});
		const reply = await call({ query: "src", selectedType: 1 });
		expect(reply.grpc_response?.message?.results).toContainEqual({ path: "src", type: "folder", label: "src" });
		expect(pathsOf(reply)).not.toContain("src/app.ts");
	});

	it("reads the enum however the page spelled it, and treats an absent one as no filter", () => {
		expect(mentionTypeFilterOf({ selectedType: 0 })).toBe("file");
		expect(mentionTypeFilterOf({ selectedType: 1 })).toBe("folder");
		expect(mentionTypeFilterOf({ selected_type: "FOLDER" })).toBe("folder");
		expect(mentionTypeFilterOf({ selectedType: "FILE" })).toBe("file");
		// FILE is the enum's zero value, so a missing field must not be read as it.
		expect(mentionTypeFilterOf({})).toBe("all");
		expect(mentionTypeFilterOf(undefined)).toBe("all");
	});

	it("lists the typed directory on its own, without walking the tree", async () => {
		const { target, requests } = scriptTarget();
		const { call } = setup({ target });
		const reply = await call({ query: "src/ap" });
		expect(pathsOf(reply)).toEqual(["src/app.ts"]);
		// The whole point of the scoped pass: one cheap `ls` of that directory and no walk behind it.
		expect(requests.length).toBe(1);
		expect(requests[0]?.command).toContain(`cd '${ROOT}/src'`);
		expect(requests[0]?.command).toContain("ls -1Ap");
	});

	it("escalates a bare name the root cannot answer, and says so in the log", async () => {
		const { target, requests } = scriptTarget();
		const { call, logs } = setup({ target });
		const reply = await call({ query: "app" });
		// Nothing at the top level is called anything like "app", so the deeper walk supplies it.
		expect(pathsOf(reply)).toEqual(["src/app.ts", "src/components/AppHeader.tsx"]);
		expect(requests.length).toBeGreaterThan(1);
		expect(logs.join("\n")).toContain("+walk");
	});

	it("rejects with a reason when no workspace is attached", async () => {
		const { call } = setup({ target: null, root: "" });
		const reply = await call({ query: "app" });
		expect(reply.grpc_response?.error).toContain("no execution target");
	});

	it("rejects when the listing command fails, instead of showing an empty project", async () => {
		const target: WorkspaceListingTarget = {
			exec: async () => ({ stdout: "", exitCode: 1, stderr: "cd: permission denied" }),
		};
		const { call, logs } = setup({ target });
		const reply = await call({ query: "app" });
		expect(reply.grpc_response?.error).toContain("Cannot list the workspace");
		expect(logs.join("\n")).toContain("permission denied");
	});

	it("answers an empty query with the root's own entries, not a tree dump", async () => {
		const { target, requests } = scriptTarget();
		const { call } = setup({ target });
		expect(pathsOf(await call({}))).toEqual(["README.md", "package.json", "src"]);
		// Browsing costs one `ls`: no walk behind it, and the pruned names never made it out of the directory.
		expect(requests.length).toBe(1);
		expect(requests[0]?.command).toContain("ls -1Ap");
	});

	it("never surfaces a noise directory, even when the deeper walk runs", async () => {
		const { target, requests } = scriptTarget();
		const { call } = setup({ target });
		expect(pathsOf(await call({ query: "git" }))).toEqual([]);
		// It did escalate — a name nothing at the top level matches is exactly when a walk is worth it.
		expect(requests.length).toBeGreaterThan(1);
	});

	it("reuses a listing while it is fresh and asks again once it ages out", async () => {
		let clock = 1_000;
		const { target, requests } = scriptTarget();
		const { call } = setup({ target, now: () => clock });
		await call({ query: "src/" });
		const afterFirst = requests.length;
		await call({ query: "src/n" });
		expect(requests.length).toBe(afterFirst);
		clock += LISTING_TTL_MS + 1;
		await call({ query: "src/n" });
		expect(requests.length).toBeGreaterThan(afterFirst);
	});

	it("drops cached listings when something writes into the workspace", async () => {
		const { target, requests } = scriptTarget();
		const { call, handle } = setup({ target });
		await call({ query: "src/" });
		const afterFirst = requests.length;
		await call({ query: "src/a" });
		expect(requests.length).toBe(afterFirst);
		handle.clearListings();
		await call({ query: "src/a" });
		expect(requests.length).toBeGreaterThan(afterFirst);
	});
});

describe("parseMentionQuery", () => {
	it("treats a leading slash as the workspace root, which is how the page writes mentions", () => {
		expect(parseMentionQuery("/README.md")).toEqual({ directory: "", leaf: "README.md", browsing: false });
		expect(parseMentionQuery("@/src/app.ts")).toEqual({ directory: "src", leaf: "app.ts", browsing: false });
	});

	it("splits a nested query into the directory to list and the filter inside it", () => {
		expect(parseMentionQuery("src/components/App")).toEqual({
			directory: "src/components",
			leaf: "App",
			browsing: false,
		});
	});

	it("reads a trailing slash as browsing that directory", () => {
		expect(parseMentionQuery("src/components/")).toEqual({
			directory: "src/components",
			leaf: "",
			browsing: true,
		});
	});

	it("resolves `.` and `..` but never climbs out of the workspace", () => {
		expect(parseMentionQuery("src/generated/../")).toEqual({ directory: "src", leaf: "", browsing: true });
		// Anything above the root is clamped to it: this string ends up inside a shell command.
		expect(parseMentionQuery("../../etc/")).toEqual({ directory: "", leaf: "", browsing: true });
		expect(joinWorkspace("/home/me/proj", "../../etc")).toBe("/home/me/proj");
	});

	it("leaves a bare word unscoped, and reads nothing typed as browsing the root", () => {
		expect(parseMentionQuery("readme")).toEqual({ directory: "", leaf: "readme", browsing: false });
		expect(parseMentionQuery("")).toEqual({ directory: "", leaf: "", browsing: true });
	});
});

describe("listing scripts and parsers", () => {
	it("lists one directory with POSIX `ls`, never GNU `-printf`", () => {
		const script = buildDirectoryListingScript("/home/me/my project");
		expect(script).toContain("cd '/home/me/my project' 2>/dev/null || exit 0");
		expect(script).toContain("ls -1Ap");
		expect(script).not.toContain("-printf");
	});

	it("walks with two `-print` passes tagged by sed, at the depth asked for", () => {
		const script = buildWorkspaceListingScript("/home/me/proj", 4);
		expect(script).toContain("-maxdepth 4");
		expect(script).toContain("-type d -print");
		expect(script).toContain("-type f -print");
		expect(script).toContain("sed 's|^|d\\t|'");
		expect(script).not.toContain("-printf");
		expect(buildWorkspaceListingScript("/home/me/proj")).toContain(`-maxdepth ${LISTING_MAX_DEPTH}`);
	});

	it("reads an `ls -1Ap` listing into typed entries under a prefix", () => {
		expect(parsePlainListing("app.ts\ncomponents/\n.git/\nnode_modules/\n", { prefix: "src" })).toEqual([
			{ path: "src/app.ts", isDirectory: false },
			{ path: "src/components", isDirectory: true },
		]);
	});

	it("keeps a name with a space and drops the partial tail of a cut listing", () => {
		expect(parsePlainListing("my note.md\nsub/")).toEqual([
			{ path: "my note.md", isDirectory: false },
			{ path: "sub", isDirectory: true },
		]);
		expect(parsePlainListing("a.ts\nlong-na", { truncated: true })).toEqual([{ path: "a.ts", isDirectory: false }]);
	});

	it("drops `.` and `..` even when a shell lists them", () => {
		expect(parsePlainListing(".\n..\nreal.ts\n")).toEqual([{ path: "real.ts", isDirectory: false }]);
	});
});

describe("ListingCache", () => {
	it("expires an entry past the ttl and keeps it before that", () => {
		let clock = 0;
		const cache = new ListingCache(1_000, () => clock);
		cache.remember("l:", [{ path: "a.ts", isDirectory: false }]);
		clock = 999;
		expect(cache.peek("l:")?.length).toBe(1);
		clock = 1_001;
		expect(cache.peek("l:")).toBeUndefined();
	});

	it("keys walks by depth so a shallow answer is not reused for a deeper ask", () => {
		const cache = new ListingCache(1_000, () => 0);
		cache.remember("w::4", [{ path: "a.ts", isDirectory: false }]);
		expect(cache.peek("w::8")).toBeUndefined();
	});

	it("empties on clear, which is what an upload does to it", () => {
		const cache = new ListingCache(1_000, () => 0);
		cache.remember("l:src", [{ path: "src/a.ts", isDirectory: false }]);
		expect(cache.size).toBe(1);
		cache.clear();
		expect(cache.size).toBe(0);
	});
});
