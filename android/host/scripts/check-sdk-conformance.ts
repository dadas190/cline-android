/**
 * Gate: typecheck the `ClineCore` -> `ClineCoreLike` conformance proof.
 *
 * Exits non-zero when the SDK is missing so the check cannot quietly stop running, and
 * prints the exact remediation. Pass `--allow-skip` for an opportunistic run that reports
 * SKIPPED instead of failing (useful before the dependency has been wired in).
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sdkRoot = resolve(packageRoot, "../../sdk/packages/core");

const allowSkip = process.argv.includes("--allow-skip");

function skip(reason: string): never {
	if (allowSkip) {
		console.log(`sdk-conformance: SKIPPED — ${reason}`);
		process.exit(0);
	}
	console.error(`sdk-conformance: cannot run — ${reason}\n`);
	console.error("Remediation:");
	console.error("  1. repo root:  bun install && bun run build:sdk");
	console.error(`  2. this package: add "@cline/core": "link:${sdkRoot}" to dependencies, then bun install`);
	console.error("  3. re-run:     bun run check:sdk-conformance");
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
