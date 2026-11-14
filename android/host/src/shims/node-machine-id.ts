/**
 * Stand-in for `node-machine-id`, aliased in by `esbuild.mjs` for the Android core bundle.
 *
 * The published package ships `electron-machine-id`'s webpacked UMD, whose core-js prelude runs
 * `Function("return this")()` at module scope. Javet's Node runtime on Android refuses dynamic code
 * generation (`EvalError: Code generation from strings disallowed for this context`) — and because the call
 * is in the module body, esbuild bundling turns "you asked for a machine id" into "the whole SDK fails to
 * load", long before anything wants an identifier.
 *
 * Throwing is the correct implementation, not a compromise: `resolveCoreDeviceId` /
 * `resolveCoreDistinctId` (`sdk/packages/core/src/services/telemetry/distinct-id.ts`) already probe it in a
 * try/catch and fall back to a generated id persisted as `machine-id` under the Cline data dir — which is a
 * better identity on a phone anyway, since there is no OS-level machine id to read without privileges.
 */

export async function machineId(_original?: boolean): Promise<string> {
	throw new Error("node-machine-id is unavailable on Android: no OS machine id is readable");
}

export function machineIdSync(_original?: boolean): string {
	throw new Error("node-machine-id is unavailable on Android: no OS machine id is readable");
}

export default { machineId, machineIdSync };
