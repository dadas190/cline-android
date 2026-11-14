/**
 * Entry point of the **optional** second bundle, `dist/cline-core.cjs`.
 *
 * Why a separate bundle instead of importing `@cline/core` from `javet-entry.ts`: this package installs
 * none of the SDK's dependency tree (opentelemetry, MCP sdk, ws, zod, …), and it must keep building and
 * testing without one. So the app stages this file next to `cline-host.cjs` when it exists, boot.js
 * requires it and hands the factory below to `startHost({ newCore })`, and with no bundle present the host
 * still boots — task RPCs just answer "no agent client attached".
 *
 * There is deliberately no cast here. `cline-core-conformance.ts` proves `ClineCore` satisfies
 * `ClineCoreLike` and `core-factory-conformance.ts` proves `CoreCreateOptions` is what
 * `ClineCore.create` accepts, so if either drifts this file stops compiling rather than silently
 * mis-marshalling across the V8 <-> JVM boundary.
 *
 * Built by `esbuild.mjs` only when `sdk/packages/core/dist/index.js` exists (i.e. `bun run build:sdk`
 * has been run), with the SDK aliased to that path so this package needs no dependency of its own.
 */

import { ClineCore } from "@cline/core";
import type { CoreCreateOptions } from "./agent/core-factory";
import type { ClineCoreLike } from "./agent/cline-core-adapter";

/** `ClineCore.create`, shaped for `startHost({ newCore })`. */
export async function newCore(options: CoreCreateOptions): Promise<ClineCoreLike> {
	return await ClineCore.create(options);
}
