/**
 * Installing a Marketplace skill on Android, against a fake GitHub and a temp directory.
 *
 * A phone has no npm, no git, and no shell to run an installer with, so the whole operation is two kinds of HTTP: one
 * `git/trees/<ref>?recursive=1` call that says what the repository contains and how big each file is, then raw fetches
 * pinned to the commit that listing returned. Everything refusible is therefore refused *before* a byte moves — an unknown
 * host, a missing skill directory, a file too large to be a skill asset — and what does arrive lands in a staging directory
 * that becomes the skill only once every file is present, because the loader scans this directory on every turn.
 *
 * The rest of the contract is the directory afterwards, which is all the Installed tab can act on: listing reads what is on
 * disk rather than what some settings file claims, the switch writes the `disabled:` key in the skill's own frontmatter, and
 * the trash removes the directory. Two app-global directories are managed — `<CLINE_DIR>/skills`, where installs land, and
 * `$HOME/.agents/skills`, which the loader searches too; see the header of `skills.ts` for why workspace skills stay out. An
 * install is bounded by a deadline and allowed one attempt at a time per skill, because a phone must not sit on a request
 * that will never answer, and the switch's rules are pinned against core's own `updateSkillMarkdownEnabledState` so a flip
 * here lands in the state the desktop would have written.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	frontmatterDisabled,
	findSkillDirectory,
	installMarketplaceSkill,
	installedSkillDirectory,
	listInstalledSkills,
	parseSkillSource,
	setSkillDisabled,
	skillNameCandidates,
	SKILL_FILE,
	uninstallMarketplaceSkill,
	type SkillFetch,
} from "../src/mcp/skills";

const SKILL_MD = "---\nname: pdf-tools\ndescription: Work with PDF files\n---\n\nRead them.\n";

function tempRoot(): string {
	return mkdtempSync(join(tmpdir(), "cline-skills-"));
}

/** The storage-only half of the deps: every test below points the module at a temp directory. */
const store = (root: string) => ({ skillRoots: () => [root], log: () => {} });

/** Two managed roots, as a device has them: installs land in the first, both are listed, switched and deleted. */
const multiStore = (primary: string, secondary: string) => ({ skillRoots: () => [primary, secondary], log: () => {} });

/** A skill that did not arrive through this module — the shape a hand-edited or desktop-written file has. */
function writeSkillInto(root: string, name: string, frontmatter = `name: ${name}\ndescription: A skill\n`): void {
	mkdirSync(join(root, name), { recursive: true });
	writeFileSync(join(root, name, "SKILL.md"), `---\n${frontmatter}---\n\nBody.\n`);
}

/**
 * GitHub as this module sees it: `git/trees` answers a listing derived from these paths (directory entries included, as the
 * real API returns them), and every other URL is a raw file fetch at a commit sha. The sha in the URL is asserted below, so
 * a response here is only correct if the caller asked for the commit the tree came from.
 */
function github(
	files: Record<string, string>,
	options: { sha?: string; truncated?: boolean; failOn?: (path: string) => boolean } = {},
) {
	const entries: Array<{ path: string; type: string; size?: number }> = [];
	const directories = new Set<string>();
	for (const path of Object.keys(files)) {
		const parts = path.split("/");
		for (let index = 1; index < parts.length; index += 1) {
			directories.add(parts.slice(0, index).join("/"));
		}
	}
	for (const path of [...directories].sort()) {
		entries.push({ path, type: "tree" });
	}
	for (const [path, body] of Object.entries(files)) {
		entries.push({ path, type: "blob", size: body.length });
	}

	const urls: string[] = [];
	const fetch: SkillFetch = async (url) => {
		urls.push(url);
		if (url.includes("/git/trees/")) {
			return {
				ok: true,
				status: 200,
				json: async () => ({ sha: options.sha ?? "0f5780d5", truncated: options.truncated ?? false, tree: entries }),
				arrayBuffer: async () => new ArrayBuffer(0),
			};
		}
		// `raw.githubusercontent.com/<owner>/<repo>/<sha>/<path>`; the sha is dropped here and asserted by the caller.
		const relative = decodeURIComponent((url.split("raw.githubusercontent.com/")[1] ?? "").split("/").slice(3).join("/"));
		const body = files[relative];
		if (body === undefined || options.failOn?.(relative)) {
			return {
				ok: false,
				status: 404,
				json: async () => ({ message: "Not Found" }),
				arrayBuffer: async () => new ArrayBuffer(0),
			};
		}
		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => new TextEncoder().encode(body).buffer,
		};
	};
	return { urls, fetch };
}

/** The catalog row the published file uses: a repository, and `--skill` naming which directory inside it is the skill. */
const entry = (extra: Record<string, unknown> = {}) => ({
	id: "pdf-tools",
	type: "skill",
	name: "PDF Tools",
	sourceUrl: "https://github.com/cline/skills",
	install: { args: ["cline/skills", "--skill", "pdf-tools"] },
	...extra,
});

describe("naming the skill a catalog row points at", () => {
	test("--skill names the directory, and `repo@skill` is the other spelling", () => {
		expect(skillNameCandidates(entry())).toEqual(["pdf-tools", "PDF-Tools"]);
		// The `--skill` argument leads and the row's own id and display name follow, so a repository that named its
		// directory after either still matches. Case is kept: the directory being looked for was chosen by the publisher.
		expect(skillNameCandidates({ install: { args: ["acme/skills@commit-message"] } })).toEqual(["commit-message"]);
	});

	test("with no --skill the row's own id and name are tried, sanitized into safe segments", () => {
		expect(skillNameCandidates({ id: "web-design", name: "Web Design Skill" })).toEqual([
			"web-design",
			"Web-Design-Skill",
		]);
		// Nothing usable at all means "this row cannot be matched to an install", not "install it somewhere".
		expect(skillNameCandidates({ name: "  /..  " })).toEqual([]);
	});

	test("an installed skill is recognised by any of its candidate names", () => {
		const root = tempRoot();
		mkdirSync(join(root, "web-design"), { recursive: true });
		writeFileSync(join(root, "web-design", "SKILL.md"), SKILL_MD);

		expect(installedSkillDirectory({ id: "web-design", name: "Web Design Skill" }, store(root))).toBe(
			join(root, "web-design"),
		);

		// A publisher who named the directory after the row's display name is found by that second candidate.
		mkdirSync(join(root, "Acme-PDF-Helper"), { recursive: true });
		writeFileSync(join(root, "Acme-PDF-Helper", "SKILL.md"), SKILL_MD);
		expect(installedSkillDirectory({ id: "pdf-pro", name: "Acme PDF Helper" }, store(root))).toBe(
			join(root, "Acme-PDF-Helper"),
		);
		// A directory without SKILL.md is not a skill whatever it is named — the loader would skip it too.
		mkdirSync(join(root, "pdf-tools"), { recursive: true });
		expect(installedSkillDirectory({ id: "pdf-tools" }, store(root))).toBeUndefined();
	});
});

describe("reading the GitHub source out of a catalog row", () => {
	test("an `owner/repo` slug or a github.com URL, with the ref and directory of a deep link", () => {
		expect(parseSkillSource(["cline/skills"])).toEqual({ repo: "cline/skills" });
		expect(parseSkillSource(["https://github.com/cline/skills"])).toEqual({ repo: "cline/skills" });
		expect(parseSkillSource(["https://github.com/cline/skills/tree/main/skills/pdf-tools"])).toEqual({
			repo: "cline/skills",
			ref: "main",
			directory: "skills/pdf-tools",
		});
	});

	test("anything that is not github.com or a slug is no source at all", () => {
		// The API calls go to api.github.com, so another host's row must not be fetched from GitHub under a guessed owner —
		// that fails as "no such repository" for a repository that exists.
		expect(parseSkillSource(["https://gitlab.com/cline/skills"])).toBeUndefined();
		// The ssh clone form has no API behind it; its colon would otherwise arrive as part of an owner name.
		expect(parseSkillSource(["git@github.com:cline/skills.git"])).toBeUndefined();
		expect(parseSkillSource(["just-one-segment"])).toBeUndefined();
		// First usable value wins, so a row whose `sourceUrl` is empty still installs from its install arguments.
		expect(parseSkillSource([undefined, "", "  ", "cline/skills"])).toEqual({ repo: "cline/skills" });
	});

	test("the shallowest directory holding a SKILL.md wins, and a hint outranks it", () => {
		const tree = [
			{ path: "docs", type: "tree" },
			{ path: "docs/pdf-tools", type: "tree" },
			{ path: "docs/pdf-tools/SKILL.md", type: "blob", size: 1 },
			{ path: "skills", type: "tree" },
			{ path: "skills/pdf-tools", type: "tree" },
			{ path: "skills/pdf-tools/SKILL.md", type: "blob", size: 1 },
			{ path: "skills/renamed", type: "tree" },
			{ path: "skills/renamed/SKILL.md", type: "blob", size: 1 },
		];
		expect(findSkillDirectory(tree, ["pdf-tools"])).toBe("docs/pdf-tools");
		expect(findSkillDirectory(tree, ["pdf-tools"], "skills/renamed")).toBe("skills/renamed");
		// A hint that does not hold a SKILL.md is ignored rather than installed half-empty.
		expect(findSkillDirectory(tree, ["pdf-tools"], "skills/nothing")).toBe("docs/pdf-tools");
		expect(findSkillDirectory(tree, ["absent"])).toBeUndefined();
	});

	test("a repository that is one skill keeps SKILL.md at the root", () => {
		expect(findSkillDirectory([{ path: "SKILL.md", type: "blob", size: 1 }], ["anything"])).toBe("");
		expect(findSkillDirectory([{ path: "README.md", type: "blob", size: 1 }], ["anything"])).toBeUndefined();
	});
});

describe("installing one", () => {
	test("the skill directory lands where Cline loads skills from, nested layout included", async () => {
		const root = tempRoot();
		const source = github({
			"README.md": "not part of it",
			"skills/pdf-tools/SKILL.md": SKILL_MD,
			"skills/pdf-tools/references/format.md": "# Format\n",
			"skills/other/SKILL.md": "another skill",
		});

		const installed = await installMarketplaceSkill(entry(), { ...store(root), fetch: source.fetch });

		expect(installed).toMatchObject({ name: "pdf-tools", files: 2, skipped: [] });
		expect(readFileSync(join(root, "pdf-tools", "SKILL.md"), "utf8")).toBe(SKILL_MD);
		expect(readFileSync(join(root, "pdf-tools", "references", "format.md"), "utf8")).toBe("# Format\n");
		expect(existsSync(join(root, "other"))).toBe(false);
		// Pinning the raw fetches to the sha the tree came back with is what keeps a multi-file skill from being two
		// different versions of itself if somebody pushes mid-download.
		const rawFetches = source.urls.filter((url) => url.includes("raw.githubusercontent.com"));
		expect(rawFetches.length).toBe(2);
		expect(rawFetches.every((url) => url.includes("/cline/skills/0f5780d5/"))).toBe(true);
	});

	test("a file over the per-file cap is skipped and reported, and nothing was fetched for it", async () => {
		const root = tempRoot();
		const source = github({
			"skills/pdf-tools/SKILL.md": SKILL_MD,
			"skills/pdf-tools/assets/huge.png": "x".repeat(3 * 1024 * 1024),
		});

		const installed = await installMarketplaceSkill(entry(), { ...store(root), fetch: source.fetch });

		expect(installed.files).toBe(1);
		expect(installed.skipped).toEqual(["skills/pdf-tools/assets/huge.png"]);
		// The size came from the tree listing, so the cap costs one API call rather than three megabytes of radio.
		expect(source.urls.filter((url) => url.includes("huge.png"))).toEqual([]);
	});

	test("the total budget stops the download list before a byte moves", async () => {
		const root = tempRoot();
		// Each file is under the two-megabyte per-file cap; eight of them together are not under the twelve-megabyte
		// total, which is what the listing settles before anything is fetched.
		const big = "x".repeat(Math.floor(1.5 * 1024 * 1024));
		const source = github({
			"skills/pdf-tools/SKILL.md": SKILL_MD,
			...Object.fromEntries("abcdefgh".split("").map((letter) => [`skills/pdf-tools/${letter}.bin`, big])),
		});

		const installed = await installMarketplaceSkill(entry(), { ...store(root), fetch: source.fetch });

		// Seven fit inside the total; the eighth is refused from the listing rather than downloaded and then deleted.
		expect(installed.files).toBe(8);
		expect(installed.skipped).toEqual(["skills/pdf-tools/h.bin"]);
		expect(source.urls.filter((url) => url.includes("h.bin"))).toEqual([]);
	});

	test("a path that would escape the skill directory is refused", async () => {
		const root = tempRoot();
		const source = github({ "skills/pdf-tools/SKILL.md": SKILL_MD, "skills/pdf-tools/../../evil.md": "no" });

		const installed = await installMarketplaceSkill(entry(), { ...store(root), fetch: source.fetch });

		expect(installed.skipped).toContain("skills/pdf-tools/../../evil.md");
		expect(existsSync(join(root, "evil.md"))).toBe(false);
	});
});

describe("installing one, when it cannot", () => {
	test("a repository that does not have the skill says which one it looked in", async () => {
		const root = tempRoot();
		const missing = github({ "README.md": "nothing here" });
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: missing.fetch })).rejects.toThrow(
			/"cline\/skills" has no skill named pdf-tools or PDF-Tools at 0f5780d\./,
		);
	});

	test("a row with no GitHub source is refused before any request", async () => {
		const root = tempRoot();
		const asked: string[] = [];
		const fetch: SkillFetch = async (url) => {
			asked.push(url);
			return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
		};

		await expect(
			installMarketplaceSkill({ id: "local-notes", name: "Local Notes" }, { ...store(root), fetch }),
		).rejects.toThrow(/no GitHub source in the catalog/);
		expect(asked).toEqual([]);
	});

	test("an unreachable or rate-limited GitHub is described as what it is", async () => {
		const root = tempRoot();
		const offline: SkillFetch = async () => {
			throw new Error("Unable to resolve host");
		};
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: offline })).rejects.toThrow(
			/Could not reach github\.com for cline\/skills: Unable to resolve host/,
		);

		const forbidden: SkillFetch = async () => ({
			ok: false,
			status: 403,
			json: async () => ({}),
			arrayBuffer: async () => new ArrayBuffer(0),
		});
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: forbidden })).rejects.toThrow(/rate-limited/);

		const huge = github({ "skills/pdf-tools/SKILL.md": SKILL_MD }, { truncated: true });
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: huge.fetch })).rejects.toThrow(
			/too large to browse from here/,
		);
	});

	test("a failed download leaves the previous install exactly as it was", async () => {
		const root = tempRoot();
		const first = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });
		await installMarketplaceSkill(entry(), { ...store(root), fetch: first.fetch });

		const second = github(
			{ "skills/pdf-tools/SKILL.md": "# changed\n", "skills/pdf-tools/notes.md": "# Notes\n" },
			{ failOn: (path) => path.endsWith("notes.md") },
		);
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: second.fetch })).rejects.toThrow(
			/Could not download notes\.md: HTTP 404/,
		);

		// The half-download happened inside `<name>.installing`, which is gone; the live skill was never rewritten, so a
		// flaky connection costs the update rather than the skill.
		expect(readFileSync(join(root, "pdf-tools", "SKILL.md"), "utf8")).toBe(SKILL_MD);
		expect(existsSync(join(root, "pdf-tools.installing"))).toBe(false);
	});

	test("installing again replaces the skill instead of merging with the old copy", async () => {
		const root = tempRoot();
		const first = github({
			"skills/pdf-tools/SKILL.md": SKILL_MD,
			"skills/pdf-tools/stale.md": "from the first install",
		});
		await installMarketplaceSkill(entry(), { ...store(root), fetch: first.fetch });

		const second = github({ "skills/pdf-tools/SKILL.md": "# newer\n" });
		await installMarketplaceSkill(entry(), { ...store(root), fetch: second.fetch });

		expect(readFileSync(join(root, "pdf-tools", "SKILL.md"), "utf8")).toBe("# newer\n");
		// A re-install that left `stale.md` behind would keep shipping a file the new version deleted.
		expect(existsSync(join(root, "pdf-tools", "stale.md"))).toBe(false);
	});

	test("a skill whose every file is too large installs nothing", async () => {
		const root = tempRoot();
		const source = github({ "skills/pdf-tools/SKILL.md": "x".repeat(3 * 1024 * 1024) });
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: source.fetch })).rejects.toThrow(
			/no files that can be installed from here/,
		);
		expect(existsSync(join(root, "pdf-tools"))).toBe(false);
	});
});

describe("the Installed tab: list, switch, trash", () => {
	const writeSkill = (root: string, name: string, extraFrontmatter = "") => {
		mkdirSync(join(root, name), { recursive: true });
		writeFileSync(
			join(root, name, "SKILL.md"),
			`---\nname: ${name}\ndescription: A skill\n${extraFrontmatter}---\n\nBody.\n`,
		);
	};

	test("what is on disk is what the page is told, including whether it is switched on", () => {
		const root = tempRoot();
		writeSkill(root, "pdf-tools");
		writeSkill(root, "quiet-one", "disabled: true\n");
		mkdirSync(join(root, "not-a-skill"));

		const rows = listInstalledSkills(store(root));
		expect(rows.map((row) => [row.name, row.disabled])).toEqual([
			["pdf-tools", false],
			["quiet-one", true],
		]);
		// `enabled: false` is the other spelling a hand-edited or desktop-written file carries.
		writeSkill(root, "legacy", "enabled: false\n");
		expect(listInstalledSkills(store(root)).find((row) => row.name === "legacy")?.disabled).toBe(true);
		// A directory with no SKILL.md is not a skill, and an interrupted install's staging directory must never appear.
		expect(listInstalledSkills(store(root)).some((row) => row.name === "not-a-skill")).toBe(false);
	});

	test("the switch writes the key the loader reads, and turning it back on removes both spellings", () => {
		const root = tempRoot();
		writeSkill(root, "pdf-tools");
		const path = join(root, "pdf-tools", "SKILL.md");

		setSkillDisabled({ id: "pdf-tools" }, true, store(root));
		expect(readFileSync(path, "utf8")).toContain("disabled: true");
		// The body is the skill; a frontmatter rewrite that ate it would be a destroyed install.
		expect(readFileSync(path, "utf8")).toContain("Body.");
		expect(readFileSync(path, "utf8")).toContain("description: A skill");

		writeFileSync(path, readFileSync(path, "utf8").replace("---\n", "---\nenabled: false\n"));
		setSkillDisabled({ id: "pdf-tools" }, false, store(root));
		const after = readFileSync(path, "utf8");
		expect(after).not.toContain("disabled:");
		expect(after).not.toContain("enabled:");
		expect(after).toContain("Body.");
	});

	test("a skill with no frontmatter gets one when it is switched off, and none when it was never off", () => {
		const root = tempRoot();
		mkdirSync(join(root, "bare"), { recursive: true });
		writeFileSync(join(root, "bare", "SKILL.md"), "# Bare\n\nNo frontmatter here.\n");

		setSkillDisabled({ id: "bare" }, false, store(root));
		expect(readFileSync(join(root, "bare", "SKILL.md"), "utf8")).toBe("# Bare\n\nNo frontmatter here.\n");

		setSkillDisabled({ id: "bare" }, true, store(root));
		const content = readFileSync(join(root, "bare", "SKILL.md"), "utf8");
		expect(content.startsWith("---\ndisabled: true\n---")).toBe(true);
		expect(content).toContain("No frontmatter here.");
	});

	test("the trash removes the directory, and refuses one that is not there", () => {
		const root = tempRoot();
		writeSkill(root, "pdf-tools");

		expect(uninstallMarketplaceSkill({ id: "pdf-tools" }, store(root)).name).toBe("pdf-tools");
		expect(existsSync(join(root, "pdf-tools"))).toBe(false);
		expect(() => uninstallMarketplaceSkill({ id: "pdf-tools" }, store(root))).toThrow(/No skill named pdf-tools/);
		// The switch has the same guard: a row the page holds for something already deleted must not write a new file.
		expect(() => setSkillDisabled({ id: "pdf-tools" }, true, store(root))).toThrow(/No skill named pdf-tools/);
		expect(existsSync(join(root, "pdf-tools"))).toBe(false);
	});

	test("nothing outside the skills root is ever a target", () => {
		const root = tempRoot();

		// An id that sanitizes away, and one that would climb out, both read as "not installed" rather than as a path.
		expect(installedSkillDirectory({ id: "../../etc" }, store(root))).toBeUndefined();
		expect(() => uninstallMarketplaceSkill({ id: "../../etc" }, store(root))).toThrow(/No skill named/);
	});
});

describe("the two app-global skill directories", () => {
	/** A second root, as `$HOME/.agents/skills` is on a device: the loader searches it, so the panel has to see it too. */
	const secondRoot = (): string => {
		const dir = join(tempRoot(), "agents-skills");
		mkdirSync(dir, { recursive: true });
		return dir;
	};

	test("an install lands in the first root while both are listed", async () => {
		const primary = tempRoot();
		const secondary = secondRoot();
		writeSkillInto(secondary, "legacy-notes");
		const source = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });

		const installed = await installMarketplaceSkill(entry(), { ...multiStore(primary, secondary), fetch: source.fetch });

		expect(installed.path).toBe(join(primary, "pdf-tools"));
		expect(existsSync(join(secondary, "pdf-tools"))).toBe(false);
		expect(listInstalledSkills(multiStore(primary, secondary)).map((row) => row.name)).toEqual(["legacy-notes", "pdf-tools"]);
	});

	test("a skill in the second root is switched and deleted there", () => {
		const primary = tempRoot();
		const secondary = secondRoot();
		writeSkillInto(secondary, "legacy-notes");
		const deps = multiStore(primary, secondary);

		setSkillDisabled({ id: "legacy-notes" }, true, deps);
		expect(readFileSync(join(secondary, "legacy-notes", "SKILL.md"), "utf8")).toContain("disabled: true");
		expect(listInstalledSkills(deps).find((row) => row.name === "legacy-notes")?.disabled).toBe(true);

		expect(uninstallMarketplaceSkill({ id: "legacy-notes" }, deps).path).toBe(join(secondary, "legacy-notes"));
		expect(existsSync(join(secondary, "legacy-notes"))).toBe(false);
	});

	test("the first root wins, so the switch acts on the copy that loads", () => {
		const primary = tempRoot();
		const secondary = secondRoot();
		writeSkillInto(primary, "pdf-tools");
		writeSkillInto(secondary, "pdf-tools");
		const deps = multiStore(primary, secondary);

		expect(installedSkillDirectory({ id: "pdf-tools" }, deps)).toBe(join(primary, "pdf-tools"));
		// Both copies are on disk and both get a row: collapsing them would hide which one the switch is about to change.
		expect(listInstalledSkills(deps).filter((row) => row.name === "pdf-tools").length).toBe(2);
	});

	test("an interrupted install's staging directory is never offered as a skill", () => {
		const root = tempRoot();
		writeSkillInto(root, "pdf-tools");
		// A run killed between creating this and renaming it leaves a real `SKILL.md` behind — the loader would happily
		// advertise a skill called `half-done.installing` if the lister did not know what that suffix means.
		mkdirSync(join(root, "half-done.installing"), { recursive: true });
		writeFileSync(join(root, "half-done.installing", "SKILL.md"), SKILL_MD);

		expect(listInstalledSkills(store(root)).map((row) => row.name)).toEqual(["pdf-tools"]);
	});

	test("a row carries the skill's own description, folded from a block scalar when that is how it was written", () => {
		const root = tempRoot();
		writeSkillInto(root, "one-liner");
		mkdirSync(join(root, "folded"), { recursive: true });
		writeFileSync(
			join(root, "folded", "SKILL.md"),
			"---\nname: folded\ndescription: >\n  Summarises a repository\n  in two lines.\nmetadata:\n  description: not this one\n---\n\nBody.\n",
		);
		mkdirSync(join(root, "silent"), { recursive: true });
		writeFileSync(join(root, "silent", "SKILL.md"), "---\nname: silent\n---\n\nBody.\n");

		const rows = listInstalledSkills(store(root));
		expect(rows.find((row) => row.name === "one-liner")?.description).toBe("A skill");
		expect(rows.find((row) => row.name === "folded")?.description).toBe("Summarises a repository in two lines.");
		// A nested `description` belongs to the publisher's own metadata, and no description means no line on the page.
		expect(rows.find((row) => row.name === "silent")?.description).toBeUndefined();
	});
});

describe("a skill that is already there, but not ours to overwrite", () => {
	/** `$HOME/.agents/skills` on a device: searched by the loader, managed here, and **not** where installs land. */
	const otherRoot = (): string => {
		const dir = join(tempRoot(), "agents-skills");
		mkdirSync(dir, { recursive: true });
		return dir;
	};

	test("installing over a hand-written copy in the other root is refused before anything is fetched", async () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(secondary, "pdf-tools");
		const source = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });

		await expect(installMarketplaceSkill(entry(), { ...multiStore(primary, secondary), fetch: source.fetch })).rejects.toThrow(
			join(secondary, "pdf-tools"),
		);
		// The row's `--skill` name is the directory it would install as, so this costs no network at all — and nothing moved.
		expect(source.urls).toEqual([]);
		expect(existsSync(join(primary, "pdf-tools"))).toBe(false);
		expect(readFileSync(join(secondary, "pdf-tools", "SKILL.md"), "utf8")).not.toContain("disabled:");
	});

	test("the directory the tree names gets the same refusal, and no file is downloaded", async () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(secondary, "pdf-tools");
		// A deep link decides the destination, not the row's `id`, so the cheap pre-check above cannot see this one coming. The
		// row's own names are deliberately nothing like `pdf-tools`: on a case-insensitive filesystem a candidate spelled
		// `PDF-Tools` would match that directory and trip the earlier check, which is not what this test is about.
		const row = entry({
			sourceUrl: "https://github.com/cline/skills/tree/main/skills/pdf-tools",
			install: { args: [] },
			id: "unrelated-row",
			name: "Unrelated Row",
		});
		const source = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });

		await expect(installMarketplaceSkill(row, { ...multiStore(primary, secondary), fetch: source.fetch })).rejects.toThrow(
			join(secondary, "pdf-tools"),
		);
		expect(source.urls.filter((url) => url.includes("/git/trees/")).length).toBe(1);
		expect(source.urls.filter((url) => url.includes("raw.githubusercontent.com"))).toEqual([]);
		expect(existsSync(join(primary, "pdf-tools"))).toBe(false);
	});

	test("a copy this host installed itself is still replaced in place", async () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		// An update must not leave files the new version deleted, and the refusal above must not reach into our own root.
		writeFileSync(join(primary, "pdf-tools", "stale-notes.md"), "from the old version\n");
		const source = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });

		const installed = await installMarketplaceSkill(entry(), { ...multiStore(primary, secondary), fetch: source.fetch });

		expect(installed.path).toBe(join(primary, "pdf-tools"));
		expect(existsSync(join(primary, "pdf-tools", "stale-notes.md"))).toBe(false);
		expect(readFileSync(join(primary, "pdf-tools", "SKILL.md"), "utf8")).toContain("Work with PDF files");
	});

	test("two same-named copies switch independently when the row carries its path", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		writeSkillInto(secondary, "pdf-tools");
		const deps = multiStore(primary, secondary);

		// The device sends the file the lister read — `<root>/<name>/SKILL.md` — not its directory.
		setSkillDisabled({ id: "pdf-tools", path: join(secondary, "pdf-tools", "SKILL.md") }, true, deps);

		expect(readFileSync(join(secondary, "pdf-tools", "SKILL.md"), "utf8")).toContain("disabled: true");
		expect(readFileSync(join(primary, "pdf-tools", "SKILL.md"), "utf8")).not.toContain("disabled:");
	});

	test("a directory means the same skill as its SKILL.md path", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		writeSkillInto(secondary, "pdf-tools");
		const deps = multiStore(primary, secondary);

		expect(installedSkillDirectory({ id: "pdf-tools", path: join(secondary, "pdf-tools") }, deps)).toBe(join(secondary, "pdf-tools"));
		expect(installedSkillDirectory({ id: "pdf-tools", path: join(secondary, "pdf-tools", "SKILL.md") }, deps)).toBe(
			join(secondary, "pdf-tools"),
		);
	});

	test("a row as the lister emitted it round-trips into a switch and a trash", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		writeSkillInto(secondary, "pdf-tools");
		writeSkillInto(secondary, "user-notes");
		const deps = multiStore(primary, secondary);

		// Nothing here hand-writes a path: whatever `listInstalledSkills` puts on a row is what the page sends back when that row
		// is tapped, and the host has to act on exactly that. This is the test the device run forced into existence — rows carried
		// `<root>/<name>/SKILL.md` while the resolver appended `SKILL.md` to it again, so every real tap answered "not installed".
		const agentsRow = listInstalledSkills(deps).filter((row) => row.path === join(secondary, "pdf-tools", SKILL_FILE))[0];
		if (!agentsRow) {
			throw new Error(`the second root's skill was not listed at all: ${JSON.stringify(listInstalledSkills(deps))}`);
		}

		setSkillDisabled({ id: agentsRow.name, path: agentsRow.path }, false, deps);
		expect(readFileSync(join(secondary, "pdf-tools", "SKILL.md"), "utf8")).not.toContain("disabled:");

		const removed = uninstallMarketplaceSkill({ id: agentsRow.name, path: agentsRow.path }, deps);
		expect(removed.path).toBe(join(secondary, "pdf-tools"));
		expect(existsSync(join(primary, "pdf-tools", "SKILL.md"))).toBe(true);
		expect(existsSync(join(secondary, "user-notes", "SKILL.md"))).toBe(true);

		const left = listInstalledSkills(deps).map((row) => row.path);
		expect(left).toContain(join(primary, "pdf-tools", SKILL_FILE));
		expect(left).not.toContain(join(secondary, "pdf-tools", SKILL_FILE));
	});

	test("a path at the top of a root is not a skill and deletes nothing", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		const deps = multiStore(primary, secondary);

		expect(() => uninstallMarketplaceSkill({ id: "pdf-tools", path: join(primary, "SKILL.md") }, deps)).toThrow(/No skill named/);
		expect(existsSync(join(primary, "pdf-tools", "SKILL.md"))).toBe(true);
	});

	test("trashing one row deletes only the directory that row came from", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		writeSkillInto(secondary, "pdf-tools");
		const deps = multiStore(primary, secondary);

		expect(uninstallMarketplaceSkill({ id: "pdf-tools", path: join(secondary, "pdf-tools") }, deps).path).toBe(
			join(secondary, "pdf-tools"),
		);

		expect(existsSync(join(secondary, "pdf-tools"))).toBe(false);
		expect(existsSync(join(primary, "pdf-tools", "SKILL.md"))).toBe(true);
	});

	test("a row claiming the skills directory itself is not allowed to delete it", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		const deps = multiStore(primary, secondary);

		expect(() => uninstallMarketplaceSkill({ id: "pdf-tools", path: primary }, deps)).toThrow(/No skill named/);
		expect(existsSync(join(primary, "pdf-tools", "SKILL.md"))).toBe(true);
	});

	test("a row whose directory vanished under it acts on nothing, not on a same-named copy", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		writeSkillInto(primary, "pdf-tools");
		const ghost = join(secondary, "pdf-tools");
		mkdirSync(ghost, { recursive: true }); // no SKILL.md: deleted between listing this row and tapping it
		const deps = multiStore(primary, secondary);

		expect(() => uninstallMarketplaceSkill({ id: "pdf-tools", path: ghost }, deps)).toThrow(/No skill named/);
		expect(existsSync(join(primary, "pdf-tools", "SKILL.md"))).toBe(true);
	});

	test("a path outside the managed roots is refused and falls back to the name alone", () => {
		const primary = tempRoot();
		const secondary = otherRoot();
		const elsewhere = join(tempRoot(), "somewhere-else", "pdf-tools");
		mkdirSync(elsewhere, { recursive: true });
		writeFileSync(join(elsewhere, "SKILL.md"), SKILL_MD);
		const deps = multiStore(primary, secondary);

		expect(() => uninstallMarketplaceSkill({ id: "nothing-here", path: elsewhere }, deps)).toThrow(/No skill named/);
		expect(existsSync(join(elsewhere, "SKILL.md"))).toBe(true);
	});
});

describe("an install that would not finish", () => {
	test("a hung download is abandoned at the deadline with the previous copy intact", async () => {
		const root = tempRoot();
		const first = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });
		await installMarketplaceSkill(entry(), { ...store(root), fetch: first.fetch });

		const tree = github({ "skills/pdf-tools/SKILL.md": "# newer\n" });
		const hung: SkillFetch = async (url, init) => {
			if (url.includes("/git/trees/")) {
				return tree.fetch(url, init);
			}
			// The bridge's read timeout is deliberately long because a streaming completion goes quiet between chunks — which
			// is exactly why a whole skill needs its own ceiling rather than trusting one request's.
			return new Promise<never>(() => {});
		};

		await expect(
			installMarketplaceSkill(entry(), { ...store(root), fetch: hung, installDeadlineMs: () => 60 }),
		).rejects.toThrow(/took longer than \d+ s while it tried to download its files/);

		expect(readFileSync(join(root, "pdf-tools", "SKILL.md"), "utf8")).toBe(SKILL_MD);
		expect(existsSync(join(root, "pdf-tools.installing"))).toBe(false);
	});

	test("a tree listing that never answers is abandoned too", async () => {
		const root = tempRoot();
		const silent: SkillFetch = () => new Promise<never>(() => {});

		await expect(
			installMarketplaceSkill(entry(), { ...store(root), fetch: silent, installDeadlineMs: () => 60 }),
		).rejects.toThrow(/while it tried to read the file list from github\.com/);
		expect(existsSync(join(root, "pdf-tools"))).toBe(false);
	});

	test("a second tap on the same skill is refused while the first is still running", async () => {
		const root = tempRoot();
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const source = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });
		const gated: SkillFetch = async (url, init) => {
			if (url.includes("/git/trees/")) {
				return source.fetch(url, init);
			}
			await gate;
			return source.fetch(url, init);
		};

		const first = installMarketplaceSkill(entry(), { ...store(root), fetch: gated });
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: gated })).rejects.toThrow(
			/pdf-tools" is already being installed on this device/,
		);
		release?.();

		expect((await first).name).toBe("pdf-tools");
		// The reservation is gone once the attempt ends, either way — a row must never be locked out of retrying.
		const again = github({ "skills/pdf-tools/SKILL.md": "# newer\n" });
		expect((await installMarketplaceSkill(entry(), { ...store(root), fetch: again.fetch })).name).toBe("pdf-tools");
	});

	test("a failed attempt frees the reservation", async () => {
		const root = tempRoot();
		const broken = github({ "skills/pdf-tools/SKILL.md": SKILL_MD }, { failOn: (path) => path.endsWith("SKILL.md") });
		await expect(installMarketplaceSkill(entry(), { ...store(root), fetch: broken.fetch })).rejects.toThrow(/HTTP 404/);

		const working = github({ "skills/pdf-tools/SKILL.md": SKILL_MD });
		expect((await installMarketplaceSkill(entry(), { ...store(root), fetch: working.fetch })).name).toBe("pdf-tools");
	});
});

/**
 * What core's own `updateSkillMarkdownEnabledState` writes, captured from
 * `sdk/packages/core/src/extensions/config/skill-frontmatter-toggle.ts` rather than restated by hand. It is the other half of
 * the same switch — a skill toggled on a desktop has to read the same way on a phone and vice versa — but it cannot be called
 * from here: `android/host` installs its own dependencies outside the root workspaces, so core's source and its `yaml`
 * dependency are not resolvable in CI, and importing them statically would drag all of core into `bun run typecheck`. So the
 * outputs are checked in. To refresh after core's toggle changes, put this in `android/host` as `tmp-golden.ts`, run it, paste
 * what it prints, and delete the file:
 *
 * ```ts
 * import { updateSkillMarkdownEnabledState as t } from "../../sdk/packages/core/src/extensions/config/skill-frontmatter-toggle";
 * for (const [c, m] of FIXTURES) console.log(JSON.stringify({ case: c, markdown: m, disabled: t(m, false), enabled: t(m, true) }));
 * ```
 */
const CORE_TOGGLE_OUTPUTS: Array<{ case: string; markdown: string; disabled: string; enabled: string }> = [
	{
		case: "plain",
		markdown: "---\nname: x\ndescription: D\n---\n\nBody.\n",
		disabled: "---\nname: x\ndescription: D\ndisabled: true\n---\n\nBody.\n",
		enabled: "---\nname: x\ndescription: D\n---\n\nBody.\n",
	},
	{
		case: "author enabled",
		markdown: "---\nname: x\nenabled: true\n---\n\nBody.\n",
		disabled: "---\nname: x\nenabled: true\ndisabled: true\n---\n\nBody.\n",
		enabled: "---\nname: x\nenabled: true\n---\n\nBody.\n",
	},
	{
		case: "switched off",
		markdown: "---\nname: x\ndisabled: true\n---\n\nBody.\n",
		disabled: "---\nname: x\ndisabled: true\n---\n\nBody.\n",
		enabled: "---\nname: x\n---\n\nBody.\n",
	},
	{
		case: "legacy enabled false",
		markdown: "---\nname: x\nenabled: false\n---\n\nBody.\n",
		disabled: "---\nname: x\nenabled: false\ndisabled: true\n---\n\nBody.\n",
		enabled: "---\nname: x\n---\n\nBody.\n",
	},
	{
		case: "nested metadata",
		markdown: "---\nname: x\nmetadata:\n  disabled: true\n---\n\nBody.\n",
		disabled: "---\nname: x\nmetadata:\n  disabled: true\ndisabled: true\n---\n\nBody.\n",
		enabled: "---\nname: x\nmetadata:\n  disabled: true\n---\n\nBody.\n",
	},
	{
		case: "commented",
		markdown: "---\nname: x\n# keep me\ndescription: D\n---\n\nBody.\n",
		disabled: "---\nname: x\ndescription: D\ndisabled: true\n---\n\nBody.\n",
		enabled: "---\nname: x\ndescription: D\n---\n\nBody.\n",
	},
	{
		case: "crlf",
		markdown: "---\r\nname: x\r\ndescription: D\r\n---\r\n\r\nBody.\r\n",
		disabled: "---\nname: x\ndescription: D\ndisabled: true\n---\n\r\nBody.\r\n",
		enabled: "---\nname: x\ndescription: D\n---\n\r\nBody.\r\n",
	},
	{
		case: "no frontmatter",
		markdown: "# Bare\n\nBody.\n",
		disabled: "---\ndisabled: true\n---\n# Bare\n\nBody.\n",
		enabled: "# Bare\n\nBody.\n",
	},
];

/** Cases with nothing worth preserving in them, where both hosts are expected to land on the same bytes. */
const BYTE_IDENTICAL_TO_CORE = new Set([
	"plain",
	"author enabled",
	"switched off",
	"legacy enabled false",
	"nested metadata",
	"no frontmatter",
]);

describe("the switch agrees with core's own toggle", () => {
	for (const fixture of CORE_TOGGLE_OUTPUTS) {
		test(`${fixture.case}: the same file, the same two decisions`, () => {
			const root = tempRoot();
			mkdirSync(join(root, "x"), { recursive: true });
			const path = join(root, "x", "SKILL.md");
			const deps = store(root);

			writeFileSync(path, fixture.markdown);
			setSkillDisabled({ id: "x" }, true, deps);
			const mineOff = readFileSync(path, "utf8");
			writeFileSync(path, fixture.markdown);
			setSkillDisabled({ id: "x" }, false, deps);
			const mineOn = readFileSync(path, "utf8");

			// The contract is what the loader sees, not the bytes: one host writes `disabled`, never `enabled: false`, and the
			// other reads whichever it finds.
			expect(frontmatterDisabled(mineOff)).toBe(true);
			expect(frontmatterDisabled(mineOn)).toBe(false);
			// The same two files read by this host after core wrote them — a skill switched on a desktop must list correctly here.
			expect(frontmatterDisabled(fixture.disabled)).toBe(true);
			expect(frontmatterDisabled(fixture.enabled)).toBe(false);

			if (BYTE_IDENTICAL_TO_CORE.has(fixture.case)) {
				expect(mineOff).toBe(fixture.disabled);
				expect(mineOn).toBe(fixture.enabled);
			}
		});
	}

	test("an indented disabled is the publisher's field, not this switch", () => {
		// Core parses the block as YAML and reads its top level. Matching that matters twice over: a skill carrying its own
		// `metadata.disabled` must not be reported off, and toggling it must not delete what the author wrote.
		expect(frontmatterDisabled("---\nname: x\nmetadata:\n  disabled: true\n---\n\nBody.\n")).toBe(false);
		expect(frontmatterDisabled("---\nname: x\nmetadata:\n  enabled: false\n---\n\nBody.\n")).toBe(false);

		const root = tempRoot();
		mkdirSync(join(root, "x"), { recursive: true });
		const path = join(root, "x", "SKILL.md");
		writeFileSync(path, "---\nname: x\nmetadata:\n  disabled: false\n---\n\nBody.\n");
		setSkillDisabled({ id: "x" }, true, store(root));
		expect(readFileSync(path, "utf8")).toMatch(/^ {2}disabled: false$/m);
	});

	test("what core re-serializes away, this host keeps", () => {
		const root = tempRoot();
		mkdirSync(join(root, "x"), { recursive: true });
		const path = join(root, "x", "SKILL.md");

		// Core round-trips the block through `YAML.stringify`, which drops comments and normalizes line endings. This file is the
		// skill author's, so only the flag line moves — same loader state, nothing else lost.
		writeFileSync(path, "---\nname: x\n# keep me\ndescription: D\n---\n\nBody.\n");
		setSkillDisabled({ id: "x" }, true, store(root));
		const commented = readFileSync(path, "utf8");
		expect(commented).toContain("# keep me");
		expect(frontmatterDisabled(commented)).toBe(true);

		writeFileSync(path, "---\r\nname: x\r\ndescription: D\r\n---\r\n\r\nBody.\r\n");
		setSkillDisabled({ id: "x" }, true, store(root));
		expect(readFileSync(path, "utf8")).toBe("---\r\nname: x\r\ndescription: D\r\ndisabled: true\r\n---\r\n\r\nBody.\r\n");
		setSkillDisabled({ id: "x" }, false, store(root));
		expect(readFileSync(path, "utf8")).toBe("---\r\nname: x\r\ndescription: D\r\n---\r\n\r\nBody.\r\n");
	});
});
