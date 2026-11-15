/**
 * The module `node:fs` (and `fs`) resolves to in the Android bundles: the real synchronous API, plus a
 * `promises` property that works here. Left alone, `require("node:fs").promises` would hand out the builtin
 * promise API, whose calls never settle in this runtime — the same hang described in `fs-promises-impl.ts`,
 * just reached by a different door.
 *
 * Seven synchronous functions are re-exported with a workspace fallback installed, and they are overrides on purpose:
 * this process's own filesystem is fine untouched. What is not fine is the workspace — Termux's home, another UID — where
 * `existsSync` reported false and `readFileSync` threw ENOENT for files that exist and are readable in the target. Those
 * two are not diagnostics; the SDK branches on them (does this rules file exist? what is already at this path?), so a
 * wrong answer silently disabled a feature or sent the model round in circles. Each override asks the execution target
 * only after the local call fails and only under an installed root; see the sync section of `fs-promises-impl.ts`.
 */

import * as syncFs from "node:fs";
import {
	accessSync,
	existsSync,
	lstatSync,
	promises,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "./fs-promises-impl";

// An explicit export shadows the star re-export of the same name, so a caller that imports `existsSync` directly gets
// the fallback while everything else still arrives from the builtin.
export * from "node:fs";
export { accessSync, existsSync, lstatSync, promises, readdirSync, readFileSync, realpathSync, statSync };

/** `import fs from "node:fs"` and `require("node:fs")` get the module object, overrides included. */
export default {
	...(syncFs as Record<string, unknown>),
	promises,
	accessSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
};

