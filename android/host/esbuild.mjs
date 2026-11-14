/**
 * Bundles the Android host for the Javet Node runtime.
 *
 * Output is CommonJS because that is what Javet's `nodeAPI` loads most reliably on Android (an ESM
 * entry would need a file URL and a full event loop bootstrap per engine). The SDK packages stay
 * external: this package installs none of the SDK's dependency tree, so it builds and tests standalone,
 * and the app injects `newCore` when a core bundle is available. Nothing here needs a native SQLite
 * build — the SDK's local backend falls back to file-backed session storage when `node:sqlite` is absent,
 * which is Javet's case.
 *
 *   bun esbuild.mjs                 -> dist/cline-host.cjs
 *   bun esbuild.mjs --production    -> minified, no source map
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const production = process.argv.includes("--production");

/**
 * esbuild is deliberately not a dependency of this package: reusing the workspace copy in
 * apps/vscode keeps the Android host on the same bundler as the extension whose behavior it mirrors.
 */
async function loadEsbuild() {
	try {
		const local = await import("esbuild");
		return local.esbuild ?? local.default ?? local;
	} catch {
		// Fall through to the workspace copy.
	}
	const workspaceCopy = path.resolve(__dirname, "../../apps/vscode/node_modules/esbuild/lib/main.js");
	if (fs.existsSync(workspaceCopy)) {
		const remote = await import(pathToFileURL(workspaceCopy).href);
		return remote.esbuild ?? remote.default ?? remote;
	}
	throw new Error(
		"esbuild not found. Run `bun install` in apps/vscode, or add esbuild to android/host devDependencies.",
	);
}

const esbuild = await loadEsbuild();

const result = await esbuild.build({
	entryPoints: [path.resolve(__dirname, "src/javet-entry.ts")],
	outfile: path.resolve(__dirname, "dist/cline-host.cjs"),
	bundle: true,
	platform: "node",
	format: "cjs",
	// Javet 4.x embeds a Node 20-class runtime; anything newer risks syntax it cannot parse.
	target: "node20",
	sourcemap: production ? false : "linked",
	minify: production,
	logLevel: "info",
	metafile: true,
	external: ["@cline/core", "@cline/shared", "@cline/llms", "@cline/agents", "@cline/sdk"],
	define: {
		"process.env.CLINE_HOST_BUNDLE": JSON.stringify("javet"),
	},
});

const outfile = path.resolve(__dirname, "dist/cline-host.cjs");
const bytes = fs.statSync(outfile).size;
const inputs = Object.keys(result.metafile?.inputs ?? {}).length;
console.log(`cline-host: ${inputs} modules -> dist/cline-host.cjs (${(bytes / 1024).toFixed(1)} KiB${production ? ", production" : ""})`);
