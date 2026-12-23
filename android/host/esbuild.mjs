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
 * esbuild is a devDependency of this package now (it was previously borrowed from `apps/vscode`): the ICU
 * workaround below needs an `onLoad` plugin, and a build that silently depends on another package's install
 * cannot be reproduced.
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

/**
 * Javet's Android Node build ships **without ICU** (`icu: "none"`, `Intl is not defined` — see
 * `cline_host_probe runtime`). That is not a formatting degradation: `/[\p{L}\p{N}]+/gu` fails to *parse*,
 * so any module containing one cannot be required at all, and Vercel's AI SDK (`ai`, which every provider
 * here goes through) contains several. esbuild does not rewrite regular expressions — that is documented and
 * deliberate — so this plugin runs Babel's unicode-regex transform (regexpu tables) on the few dependency
 * files that use them, turning each escape into explicit character ranges.
 *
 * What it cannot reach: regexes assembled from strings at runtime (`new RegExp("\\p{Extended_Pictographic}")`,
 * zod's emoji validation). Those stay as they are and throw only if that code path runs — a parse-time crash
 * for the whole bundle is not the price of one rarely used validator.
 */
const rewrittenForIcu = [];

const unicodePropertyRegex = {
	name: "unicode-property-regex",
	setup(build) {
		build.onLoad({ filter: /\.(js|mjs|cjs)$/ }, async (args) => {
			// Not gated on `node_modules`: esbuild reports the *realpath*, and the workspace links for
			// `@cline/core`, `@cline/shared` and `@cline/llms` resolve to `sdk/packages/*/dist`, where the
			// same regexes live.
			const source = fs.readFileSync(args.path, "utf8");
			if (!source.includes("\\p{") && !source.includes("\\P{")) {
				return null;
			}
			const babel = await import("@babel/core");
			const transformUnicodeRegex = (await import("@babel/plugin-transform-unicode-regex")).default;
			const result = await babel.transformAsync(source, {
				filename: args.path,
				sourceType: "unambiguous",
				configFile: false,
				babelrc: false,
				compact: true,
				comments: false,
				plugins: [transformUnicodeRegex],
			});
			if (!result?.code) {
				return null;
			}
			rewrittenForIcu.push(path.basename(args.path));
			return { loader: "js", contents: result.code, resolveDir: path.dirname(args.path) };
		});
	},
};

/**
 * `node:fs/promises` cannot work in Javet's Android Node build: libuv's thread pool never runs, so every
 * promise it returns stays pending forever — a session start stalls before it reaches the network, with no
 * error to read. Most of the SDK does its I/O through it, so the bundle gets the sync-backed shims in
 * `src/shims/`. `node:fs` is redirected too, because `.promises` reached through the module object hangs the
 * same way; both shims re-export the real synchronous API, so nothing else changes.
 */
const fsPromisesShim = {
	name: "fs-promises-shim",
	setup(build) {
		const shimsDir = path.resolve(__dirname, "src/shims");
		// The shims themselves must keep the real builtin — that is where their sync half comes from.
		const fromShim = (importer) => String(importer || "").startsWith(shimsDir);

		build.onResolve({ filter: /^(node:)?fs\/promises$/ }, (args) =>
			fromShim(args.importer) ? undefined : { path: path.resolve(shimsDir, "fs-promises.ts") },
		);
		build.onResolve({ filter: /^(node:)?fs$/ }, (args) =>
			fromShim(args.importer) ? undefined : { path: path.resolve(shimsDir, "fs.ts") },
		);
	},
};

/**
 * `node:timers/promises` cannot work here either, for the sibling reason to the fs shim above: its `setTimeout` is
 * libuv's, and libuv never runs — while boot.js's replacement of `globalThis.setTimeout` (the JS queue Kotlin ticks)
 * is exactly the door this builtin does not go through. Every promise it returns stays pending, which is how sign-in
 * came to open the browser and then wait on `authorization_pending` forever. See `src/shims/timers-promises.ts`.
 */
const timerPromiseShim = {
	name: "timer-promise-shim",
	setup(build) {
		build.onResolve({ filter: /^(node:)?timers\/promises$/ }, () => ({
			path: path.resolve(__dirname, "src/shims/timers-promises.ts"),
		}));
	},
};

/**
 * The optional core bundle. Built only when `@cline/core` is resolvable from this package — it is not a
 * declared dependency (this package must keep building and testing without the SDK), so the link is set up
 * once, by hand:
 *
 *   mklink /J android\host\node_modules\@cline\core sdk\packages\core      (Windows)
 *   ln -s ../../../sdk/packages/core android/host/node_modules/@cline/core (elsewhere)
 *
 * Without it the host still builds; the app simply boots with no agent.
 */
const coreEntry = path.resolve(__dirname, "src/core-entry.ts");
const coreLink = path.resolve(__dirname, "node_modules/@cline/core");
let coreSummary = "skipped (no @cline/core link in android/host/node_modules)";

if (fs.existsSync(coreEntry) && fs.existsSync(coreLink)) {
	const core = await esbuild.build({
		entryPoints: [coreEntry],
		outfile: path.resolve(__dirname, "dist/cline-core.cjs"),
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node20",
		plugins: [unicodePropertyRegex, fsPromisesShim, timerPromiseShim],
		// No source map: it would be several times the bundle, and device debugging of SDK internals is
		// done against the SDK's own dist, not a bundled copy of it.
		sourcemap: false,
		minify: production,
		logLevel: "warning",
		metafile: true,
		// Empty on purpose. esbuild otherwise picks up the tsconfig nearest each imported file, and the SDK
		// packages' own configs resolve `@cline/*` to TypeScript sources — which drags `src/` into a bundle
		// meant to be built from `dist/`, and fails on dependencies that only their dev install provides.
		tsconfigRaw: {},
		// Optional peers the SDK deliberately loads inside a try/catch, and which must not be bundled here.
		// `ai-sdk-provider-claude-code` pulls in `@anthropic-ai/claude-agent-sdk`, whose source uses Unicode
		// property escapes (`[\p{Cf}\p{Co}\p{Cn}]`) that Javet's ICU-light V8 refuses to *parse* — and because
		// esbuild hoists a bundled dynamic import into the output file, including it fails `require()` of the
		// entire bundle even though no Claude Code turn was ever requested. Left external, the SDK treats it
		// as "peer not installed", which is the honest state on a phone: that provider spawns a `claude`
		// executable, and its platform binaries are ~250 MB each.
		external: ["ai-sdk-provider-claude-code", "@anthropic-ai/claude-agent-sdk"],
		alias: {
			// `node-machine-id`'s UMD prelude runs `Function("return this")()` at module scope, which this
			// runtime refuses; see src/shims/node-machine-id.ts for why throwing is the right stand-in.
			"node-machine-id": path.resolve(__dirname, "src/shims/node-machine-id.ts"),
		},
		define: {
			// esbuild empties `import.meta` in CJS output, and the SDK resolves paths through
			// `createRequire(import.meta.url)`. Pointing it at the staged file keeps those requires relative
			// to something real on device.
			"import.meta.url": JSON.stringify("file:///data/data/ai.cline.host/files/host/cline-core.cjs"),
			"process.env.CLINE_HOST_BUNDLE": JSON.stringify("javet"),
			// The PostHog project key behind the Cline provider wind-down flag — the same build-time
			// secret the extension's CI injects (`apps/vscode/esbuild.mjs` defines it from
			// `TELEMETRY_SERVICE_API_KEY`). Without it the flags port runs the SDK's no-op provider
			// and the stage stays unset: full functionality, which is the desktop sidecar's no-key
			// behavior. Build with the env set to mirror the extension's rollout on the phone.
			...(process.env.TELEMETRY_SERVICE_API_KEY
				? { "process.env.TELEMETRY_SERVICE_API_KEY": JSON.stringify(process.env.TELEMETRY_SERVICE_API_KEY) }
				: {}),
		},
	});
	const coreBytes = fs.statSync(path.resolve(__dirname, "dist/cline-core.cjs")).size;
	coreSummary =
		`dist/cline-core.cjs (${(coreBytes / 1024 / 1024).toFixed(1)} MiB, ` +
		`${Object.keys(core.metafile?.inputs ?? {}).length} modules, ` +
		`${rewrittenForIcu.length} file(s) rewritten for the ICU-less runtime` +
		`${rewrittenForIcu.length > 0 ? ": " + [...new Set(rewrittenForIcu)].join(", ") : ""})`;
}

const outfile = path.resolve(__dirname, "dist/cline-host.cjs");
const bytes = fs.statSync(outfile).size;
const inputs = Object.keys(result.metafile?.inputs ?? {}).length;
console.log(`cline-host: ${inputs} modules -> dist/cline-host.cjs (${(bytes / 1024).toFixed(1)} KiB${production ? ", production" : ""})`);
console.log(`cline-core: ${coreSummary}`);
