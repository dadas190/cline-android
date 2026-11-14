/**
 * Gate: typecheck the `ClineCore` -> `ClineCoreLike` conformance proof.
 *
 * Exits non-zero when the SDK is missing so the check cannot quietly stop running, and
 * prints the exact remediation. Pass `--allow-skip` for an opportunistic run that reports
 * SKIPPED instead of failing (useful before the dependency has been wired in).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sdkRoot = resolve(packageRoot, "../../sdk/packages/core");
const sdkLink = join(packageRoot, "node_modules/@cline/core");

const allowSkip = process.argv.includes("--allow-skip");

function skip(reason: string): never {
	if (allowSkip) {
		console.log(`sdk-conformance: SKIPPED — ${reason}`);
		process.exit(0);
	}
	console.error(`sdk-conformance: cannot run — ${reason}\n`);
	console.error("Remediation:");
	console.error('  1. repo root:    bun install --ignore-scripts && bun run build:sdk');
	console.error("  2. this package: mkdir -p node_modules/@cline && ln -s ../../sdk/packages/core node_modules/@cline/core");
	console.error("     Windows:      mklink /D node_modules\\@cline\\core ..\\..\\sdk\\packages\\core");
	console.error("  3. re-run:       bun run check:sdk-conformance");
	process.exit(1);
}

if (!existsSync(sdkRoot)) {
	skip(`${sdkRoot} not found (this package appears vendored outside the monorepo)`);
}

// The SDK resolves sibling packages through compiled dist/, so a missing dist means
// build:sdk has not run yet — installing alone is not enough.
if (!existsSync(join(sdkRoot, "dist/index.d.ts"))) {
	skip(`${sdkRoot}/dist/index.d.ts is missing — run "bun run build:sdk" at the repo root`);
}

// `@cline/core` is deliberately not a package.json dependency: bun's `link:` protocol fails on
// some filesystems (drvfs under WSL reports FileNotFound and then leaves the scope directory
// empty), which would break `bun install` for the whole package. A plain symlink is all TypeScript
// needs to resolve the built types, so create it here when it is absent.
if (!existsSync(join(sdkLink, "package.json"))) {
	try {
		mkdirSync(dirname(sdkLink), { recursive: true });
		symlinkSync(sdkRoot, sdkLink, "junction");
		console.log(`sdk-conformance: linked node_modules/@cline/core -> ${sdkRoot}`);
	} catch (error) {
		skip(`@cline/core is not linked and could not be linked automatically: ${(error as Error).message}`);
	}
}

const localTsc = join(packageRoot, "node_modules/typescript/bin/tsc");
if (!existsSync(localTsc)) {
	skip("typescript is not installed in this package — run bun install");
}

const result = spawnSync(
	process.execPath,
	[localTsc, "-p", join(packageRoot, "tsconfig.sdk-conformance.json"), "--noEmit"],
	{ cwd: packageRoot, stdio: "inherit" },
);

if (result.status === 0) {
	console.log("sdk-conformance: OK — ClineCore satisfies ClineCoreLike");
} else if (result.error) {
	console.error(`sdk-conformance: failed to run tsc: ${result.error.message}`);
}
process.exit(result.status ?? 1);
