/**
 * Compile-time proof that the real `ClineCore` satisfies `ClineCoreLike`.
 *
 * The port in `cline-core-adapter.ts` is structural so this package can build without the
 * SDK. That speed has a cost: if `@cline/core` changes a method name or arity, nothing fails
 * until someone wires it up on a device. This file closes that gap — it is a type error the
 * moment the two drift apart.
 *
 * It is excluded from the default `typecheck` (see tsconfig.json) because resolving
 * `@cline/core` needs the workspace installed and the SDK built. Run it with:
 *
 *   bun run build:sdk        # repo root, once
 *   bun install              # this package, once
 *   bun run check:sdk-conformance
 *
 * Two real drifts this would have caught while writing the adapter: `ClineCore` exposes
 * `stop()`, not `stopSession()`; and `send()` takes a single `SendSessionInput`.
 */

import type { ClineCore } from "@cline/core";
import type { ClineCoreLike } from "./cline-core-adapter";

/** Fails to compile if `ClineCore` stops being usable through the port. */
export const clineCoreSatisfiesThePort = (core: ClineCore): ClineCoreLike => core;
