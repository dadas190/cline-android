/**
 * The module `node:fs/promises` (and `fs/promises`) resolves to in the Android bundles. Named exports are
 * listed explicitly because esbuild has to see them at build time — a namespace re-export would break every
 * `import { readFile } from "node:fs/promises"` inside the SDK. The implementations come from
 * `fs-promises-impl.ts`; anything not listed here is still reachable through the default export.
 */

import { promiseOf, promises } from "./fs-promises-impl";

export default promises;

export const access = promiseOf("access");
export const appendFile = promiseOf("appendFile");
export const chmod = promiseOf("chmod");
export const chown = promiseOf("chown");
export const copyFile = promiseOf("copyFile");
export const cp = promiseOf("cp");
export const glob = promiseOf("glob");
export const lchmod = promiseOf("lchmod");
export const lchown = promiseOf("lchown");
export const lutimes = promiseOf("lutimes");
export const mkdir = promiseOf("mkdir");
export const mkdtemp = promiseOf("mkdtemp");
export const open = promiseOf("open");
export const opendir = promiseOf("opendir");
export const read = promiseOf("read");
export const readdir = promiseOf("readdir");
export const readFile = promiseOf("readFile");
export const readlink = promiseOf("readlink");
export const realpath = promiseOf("realpath");
export const rename = promiseOf("rename");
export const rm = promiseOf("rm");
export const rmdir = promiseOf("rmdir");
export const stat = promiseOf("stat");
export const statfs = promiseOf("statfs");
export const symlink = promiseOf("symlink");
export const truncate = promiseOf("truncate");
export const unlink = promiseOf("unlink");
export const utimes = promiseOf("utimes");
export const watch = promiseOf("watch");
export const watchFile = promiseOf("watchFile");
export const write = promiseOf("write");
export const writeFile = promiseOf("writeFile");
export const writev = promiseOf("writev");
export const lstat = promiseOf("lstat");
export const constants = promises.constants;
