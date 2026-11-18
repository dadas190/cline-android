/**
 * The `node:timers/promises` stand-in the Android core bundle builds against.
 *
 * On a phone this is not a nicety: Javet's Node runtime never runs libuv, so the builtin `setTimeout` returns a
 * promise that never settles, and the WorkOS device flow stops between polls — sign-in opens the browser and then
 * waits out the code without ever asking again. These tests pin the semantics the SDK relies on (`await sleep(ms,
 * undefined, { signal })`) and that the bundle actually resolves this file instead of the builtin.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setInterval, setTimeout } from "../src/shims/timers-promises";

describe("setTimeout", () => {
	it("resolves with the supplied value once the delay passes", async () => {
		const started = Date.now();
		const result = await setTimeout(20, "polled");
		expect(result).toBe("polled");
		expect(Date.now() - started).toBeGreaterThanOrEqual(10);
	});

	it("resolves with undefined when no value was given, like Node", async () => {
		expect(await setTimeout(1)).toBeUndefined();
	});

	it("resolves with a function value instead of calling it, like Node and unlike the global", async () => {
		let called = false;
		const marker = () => {
			called = true;
		};
		expect(await setTimeout(1, marker)).toBe(marker);
		expect(called).toBe(false);
	});

	it("treats a nonsense delay as immediate rather than never", async () => {
		for (const delay of [-5, Number.NaN]) {
			const started = Date.now();
			await setTimeout(delay);
			expect(Date.now() - started).toBeLessThan(100);
		}
	});

	it("rejects an already-aborted wait without waiting", async () => {
		const controller = new AbortController();
		controller.abort(new Error("cancelled by logout"));
		const started = Date.now();
		expect(await setTimeout(10_000, undefined, { signal: controller.signal }).catch((e: Error) => e.message)).toBe(
			"cancelled by logout",
		);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("rejects and cancels the pending timer when the signal aborts mid-wait", async () => {
		const controller = new AbortController();
		const waiting = setTimeout(30, "should never arrive", { signal: controller.signal });
		// The real global, not this module's `setTimeout`: Node's resolves with a value rather than calling one.
		globalThis.setTimeout(() => controller.abort(), 5);
		const outcome = await waiting.then(
			() => "resolved",
			(error: Error) => error.name,
		);
		expect(outcome).toBe("AbortError");
	});

	it("names an abort with no reason AbortError, the way Node does", async () => {
		const controller = new AbortController();
		controller.abort();
		const error = (await setTimeout(5, undefined, { signal: controller.signal }).catch(
			(e: Error) => e,
		)) as Error;
		expect(error.name).toBe("AbortError");
	});
});

describe("setInterval", () => {
	it("yields the value repeatedly and ends when the signal aborts", async () => {
		const controller = new AbortController();
		const ticks = setInterval(5, "tick", { signal: controller.signal });
		const seen: string[] = [];
		globalThis.setTimeout(() => void controller.abort(), 18);
		try {
			for await (const tick of ticks) {
				seen.push(tick);
			}
		} catch (error) {
			expect((error as Error).name).toBe("AbortError");
		}
		expect(seen.length).toBeGreaterThan(0);
	});

	it("ends a waiting iterator when return() is called", async () => {
		const ticks = setInterval(5, "tick");
		const pending = ticks.next();
		const ended = ticks.return ? await ticks.return() : undefined;
		expect(ended?.done).toBe(true);
		// An outstanding next() has to settle as well, or a `for await` would hang on the way out.
		expect((await pending).done).toBe(true);
	});
});

describe("the bundle wiring", () => {
	it("routes node:timers/promises to the shim, so a removed plugin re-breaks sign-in loudly", () => {
		const build = readFileSync(resolve(import.meta.dir, "../esbuild.mjs"), "utf8");
		expect(build).toMatch(/filter:\s*\/\^\(node:\)\?timers\\\/promises\$\//);
		// The plugin has to be in the core build's list; a definition nobody passes to esbuild does nothing.
		expect(build).toMatch(/plugins:\s*\[[^\]]*timerPromiseShim[^\]]*\]/);
	});
});
