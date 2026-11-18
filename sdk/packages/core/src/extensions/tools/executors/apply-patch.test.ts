import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApplyPatchExecutor, type PatchFileSystem } from "./apply-patch";

describe("createApplyPatchExecutor", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "apply-patch-"));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("applies the documented freeform patch format without shell wrappers", async () => {
		const filePath = path.join(tempDir, "page.tsx");
		await fs.writeFile(
			filePath,
			[
				"export default function Page() {",
				"\treturn (",
				"\t\t<div>",
				'\t\t\t<button onClick={() => console.log("clicked")}>Click me</button>',
				"\t\t</div>",
				"\t);",
				"}",
			].join("\n"),
			"utf-8",
		);

		const execute = createApplyPatchExecutor();
		const result = await execute(
			{
				input: [
					"*** Update File: page.tsx",
					"@@",
					" export default function Page() {",
					" \treturn (",
					" \t\t<div>",
					' \t\t\t<button onClick={() => console.log("clicked")}>Click me</button>',
					'+\t\t\t<button onClick={() => console.log("cancel clicked")}>Cancel</button>',
					" \t\t</div>",
					" \t);",
					" }",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toContain(
			'console.log("cancel clicked")',
		);
		expect(result).toContain("Successfully applied patch");
		expect(result).toContain("page.tsx");
	});

	it("accepts the legacy shell wrapper around the patch", async () => {
		const filePath = path.join(tempDir, "note.txt");
		const execute = createApplyPatchExecutor();

		await execute(
			{
				input: [
					"%%bash",
					'apply_patch <<"EOF"',
					"*** Begin Patch",
					"*** Add File: note.txt",
					"+hello",
					"*** End Patch",
					"EOF",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("hello");
	});

	it("does not strip valid patch lines that begin with wrapper tokens after the patch prefix", async () => {
		const filePath = path.join(tempDir, "note.txt");
		await fs.writeFile(
			filePath,
			["alpha", "EOF literal", "``` fence", "omega"].join("\n"),
			"utf-8",
		);

		const execute = createApplyPatchExecutor();
		await execute(
			{
				input: [
					"*** Update File: note.txt",
					"@@",
					" alpha",
					" EOF literal",
					" ``` fence",
					"+tail",
					" omega",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
			["alpha", "EOF literal", "``` fence", "tail", "omega"].join("\n"),
		);
	});

	it("accepts an end sentinel with trailing whitespace", async () => {
		const filePath = path.join(tempDir, "note.txt");
		const execute = createApplyPatchExecutor();

		await execute(
			{
				input: [
					"*** Begin Patch",
					"*** Add File: note.txt",
					"+hello",
					"*** End Patch ",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("hello");
	});

	// The CRLF branch is exercised for real by Windows CI, where os.EOL is
	// "\r\n" (github.com/cline/cline/issues/13504).
	it("adds new files with the platform-native line ending", async () => {
		const filePath = path.join(tempDir, "added.txt");
		const execute = createApplyPatchExecutor();

		await execute(
			{
				input: [
					"*** Begin Patch",
					"*** Add File: added.txt",
					"+one",
					"+two",
					"*** End Patch",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
			["one", "two"].join(os.EOL),
		);
	});

	it("preserves CRLF line endings when updating a CRLF file", async () => {
		const filePath = path.join(tempDir, "note.txt");
		await fs.writeFile(filePath, "alpha\r\nbeta\r\ngamma", "utf-8");
		const execute = createApplyPatchExecutor();

		// Models emit LF-only patch text even for CRLF files.
		await execute(
			{
				input: [
					"*** Update File: note.txt",
					"@@",
					" alpha",
					"-beta",
					"+BETA",
					"+inserted",
					" gamma",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
			"alpha\r\nBETA\r\ninserted\r\ngamma",
		);
	});

	it("preserves CRLF line endings when a patch moves a CRLF file", async () => {
		const filePath = path.join(tempDir, "old.txt");
		await fs.writeFile(filePath, "one\r\ntwo", "utf-8");
		const execute = createApplyPatchExecutor();

		await execute(
			{
				input: [
					"*** Update File: old.txt",
					"*** Move to: new.txt",
					"@@",
					" one",
					"-two",
					"+TWO",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(
			fs.readFile(path.join(tempDir, "new.txt"), "utf-8"),
		).resolves.toBe("one\r\nTWO");
	});

	it("updates a pure-LF file without introducing CRLF", async () => {
		const filePath = path.join(tempDir, "lf.txt");
		await fs.writeFile(filePath, "one\ntwo\nthree", "utf-8");
		const execute = createApplyPatchExecutor();

		await execute(
			{
				input: [
					"*** Update File: lf.txt",
					"@@",
					" one",
					"-two",
					"+TWO",
					" three",
				].join("\n"),
			},
			tempDir,
			{} as never,
		);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
			"one\nTWO\nthree",
		);
	});

	it("refuses to add a file that already exists", async () => {
		const filePath = path.join(tempDir, "note.txt");
		await fs.writeFile(filePath, "important data", "utf-8");
		const execute = createApplyPatchExecutor();

		await expect(
			execute(
				{
					input: [
						"*** Begin Patch",
						"*** Add File: note.txt",
						"+overwritten",
						"*** End Patch",
					].join("\n"),
				},
				tempDir,
				{} as never,
			),
		).rejects.toThrow("Add File Error: File already exists: note.txt");

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
			"important data",
		);
	});

	it("rejects incomplete patch sentinels", async () => {
		const execute = createApplyPatchExecutor();

		await expect(
			execute(
				{
					input: "*** Begin Patch\n*** Add File: note.txt\n+hello",
				},
				tempDir,
				{} as never,
			),
		).rejects.toThrow("Invalid patch text - incomplete sentinels");
	});

	it("rejects a patch when a hunk context does not match", async () => {
		const filePath = path.join(tempDir, "note.txt");
		const original = ["alpha", "beta", "gamma"].join("\n");
		await fs.writeFile(filePath, original, "utf-8");
		const execute = createApplyPatchExecutor();

		await expect(
			execute(
				{
					input: [
						"*** Update File: note.txt",
						"@@",
						" unrelated heading",
						" missing middle",
						"+replacement",
						" absent footer",
					].join("\n"),
				},
				tempDir,
				{} as never,
			),
		).rejects.toThrow(/note\.txt: hunk 1: Could not find matching context/);

		await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(original);
	});

	/**
	 * A workspace that is not on this volume.
	 *
	 * The engine's only contact with a disk is `PatchFileSystem`, which is what lets a host whose files live behind a
	 * bridge — another UID, a container, an SSH server — apply patches there. These tests keep the whole patch in memory
	 * so they also prove nothing leaks onto the machine running them: `tempDir` exists but stays untouched, and any
	 * accidental `node:fs` call would either fail or show up as an unexpected directory.
	 */
	describe("with an injected filesystem", () => {
		function memoryFs(initial: Record<string, string> = {}) {
			const files = new Map(Object.entries(initial));
			const calls: string[] = [];
			const patchFs: PatchFileSystem = {
				async readFile(filePath) {
					calls.push(`read ${filePath}`);
					return files.has(filePath) ? (files.get(filePath) as string) : null;
				},
				async mkdirp(dir) {
					calls.push(`mkdirp ${dir}`);
				},
				async writeFile(filePath, content) {
					calls.push(`write ${filePath}`);
					files.set(filePath, content);
				},
				async remove(filePath) {
					calls.push(`remove ${filePath}`);
					files.delete(filePath);
				},
			};
			return { files, calls, fs: patchFs };
		}

		it("reads and writes only through the injected filesystem", async () => {
			const target = path.join(tempDir, "note.txt");
			const remote = memoryFs({ [target]: ["alpha", "beta"].join("\n") });
			const execute = createApplyPatchExecutor({ fs: remote.fs });

			const result = await execute(
				{
					input: [
						"*** Update File: note.txt",
						"@@",
						" alpha",
						"+added",
						" beta",
					].join("\n"),
				},
				tempDir,
				{} as never,
			);

			expect(remote.files.get(target)).toBe(["alpha", "added", "beta"].join("\n"));
			expect(result).toContain("Successfully applied patch");
			expect(remote.calls).toEqual([`read ${target}`, `write ${target}`]);
			// The same path exists on this machine's disk only as a directory that was never written to.
			await expect(fs.readFile(target, "utf-8")).rejects.toThrow(/ENOENT/);
		});

		it("creates the parent directory of an added file", async () => {
			const target = path.join(tempDir, "src", "deep", "new.ts");
			const remote = memoryFs();
			const execute = createApplyPatchExecutor({ fs: remote.fs });

			await execute(
				{
					input: ["*** Add File: src/deep/new.ts", "+export const x = 1;"].join("\n"),
				},
				tempDir,
				{} as never,
			);

			expect(remote.files.get(target)).toBe("export const x = 1;");
			expect(remote.calls).toContain(`mkdirp ${path.join(tempDir, "src", "deep")}`);
		});

		it("moves a file by writing the new path and removing the old one", async () => {
			const from = path.join(tempDir, "old.txt");
			const to = path.join(tempDir, "sub", "new.txt");
			const remote = memoryFs({ [from]: "keep me\n" });
			const execute = createApplyPatchExecutor({ fs: remote.fs });

			const result = await execute(
				{
					input: [
						"*** Update File: old.txt",
						"*** Move to: sub/new.txt",
						"@@",
						"-keep me",
						"+changed",
					].join("\n"),
				},
				tempDir,
				{} as never,
			);

			expect(remote.files.get(to)).toBe("changed\n");
			expect(remote.files.has(from)).toBe(false);
			expect(result).toContain("old.txt -> sub/new.txt");
		});

		it("deletes a file", async () => {
			const target = path.join(tempDir, "gone.txt");
			const remote = memoryFs({ [target]: "bye\n" });
			const execute = createApplyPatchExecutor({ fs: remote.fs });

			const result = await execute(
				{ input: "*** Delete File: gone.txt" },
				tempDir,
				{} as never,
			);

			expect(remote.files.has(target)).toBe(false);
			expect(result).toContain("gone.txt: [deleted]");
		});

		it("reports a missing update target without writing anything", async () => {
			const remote = memoryFs();
			const execute = createApplyPatchExecutor({ fs: remote.fs });

			await expect(
				execute(
					{ input: ["*** Update File: absent.txt", "@@", "+x"].join("\n") },
					tempDir,
					{} as never,
				),
			).rejects.toThrow("File not found: absent.txt");
			expect(remote.calls.filter((call) => call.startsWith("write"))).toEqual([]);
		});

		it("keeps a relative path inside cwd before touching the filesystem", async () => {
			const remote = memoryFs();
			const execute = createApplyPatchExecutor({ fs: remote.fs });

			await expect(
				execute(
					{ input: ["*** Update File: ../outside.txt", "@@", "+x"].join("\n") },
					tempDir,
					{} as never,
				),
			).rejects.toThrow(/Path must stay within cwd/);
			expect(remote.calls).toEqual([]);
		});

		it("lets a transport failure surface rather than reading as a missing file", async () => {
			const execute = createApplyPatchExecutor({
				fs: {
					async readFile() {
						throw new Error("target unreachable");
					},
					async mkdirp() {},
					async writeFile() {},
					async remove() {},
				},
			});

			await expect(
				execute(
					{ input: ["*** Update File: note.txt", "@@", "+x"].join("\n") },
					tempDir,
					{} as never,
				),
		).rejects.toThrow("target unreachable");
		});
	});
});
