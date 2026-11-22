import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";

import { installWebCryptoDigestShim } from "../src/shims/webcrypto-digest";

/**
 * The digest replacement an MCP sign-in depends on.
 *
 * In the Javet isolate `crypto.subtle.digest` is present and never settles, so a PKCE challenge is computed here instead —
 * against `node:crypto`, which needs no event loop. These tests hold two things at once: the bytes must be the ones WebCrypto
 * would have produced (a wrong hash fails only at the token exchange, minutes later and in someone else's logs), and nothing
 * else about `subtle` may change, because everything that works today works synchronously.
 */

function hex(buffer: ArrayBuffer): string {
	return Buffer.from(buffer).toString("hex");
}

/** A `subtle` stand-in with the members the shim must leave alone. */
function fakeNative(options: { digest?: (algorithm: unknown, data: unknown) => unknown } = {}) {
	return {
		digest:
			options.digest ??
			(() => {
				// The real one would never settle here; a fake that returns immediately keeps the delegation test honest
				// about *which* implementation answered.
				return Promise.resolve(new Uint8Array([1, 2, 3]).buffer);
			}),
		sign: function (algorithm: unknown) {
			return `signed:${algorithm}`;
		},
		version: "native-1",
	};
}

function installWith(native?: ReturnType<typeof fakeNative>) {
	const holder: { subtle?: unknown } = native ? { subtle: native } : {};
	const status = installWebCryptoDigestShim(holder);
	return { status, subtle: holder.subtle as any };
}

describe("computing a digest without an event loop", () => {
	it("produces the bytes WebCrypto would have produced", async () => {
		const { subtle } = installWith(fakeNative());
		const payload = new TextEncoder().encode("cline-pkce-verifier");

		for (const [algorithm, nodeHash, length] of [
			["SHA-1", "sha1", 20],
			["SHA-256", "sha256", 32],
			["SHA-384", "sha384", 48],
			["SHA-512", "sha512", 64],
		] as const) {
			const expected = createHash(nodeHash).update(payload).digest("hex");
			expect(hex(await subtle.digest(algorithm, payload))).toBe(expected);
			expect((await subtle.digest({ name: algorithm }, payload)).byteLength).toBe(length);
		}
	});

	it("settles now, not when something pumps a loop", async () => {
		const { subtle } = installWith(fakeNative());
		let settled = false;
		const pending = subtle.digest("SHA-256", new TextEncoder().encode("x")).then((buffer: ArrayBuffer) => {
			settled = true;
			return buffer.byteLength;
		});
		// One microtask turn is all an already-resolved promise needs. The hang this shim exists for looked exactly like a
		// test that never finished, so the assertion is about having arrived at all.
		expect(await pending).toBe(32);
		expect(settled).toBe(true);
	});

	it("reads every shape of BufferSource, including one that starts partway into a buffer", async () => {
		const { subtle } = installWith(fakeNative());
		const whole = new Uint8Array([0, 1, 2, 3, 4, 5]);
		const expected = createHash("sha256").update(new Uint8Array([2, 3, 4])).digest("hex");

		expect(hex(await subtle.digest("SHA-256", whole.slice(2, 5)))).toBe(expected);
		expect(hex(await subtle.digest("SHA-256", whole.buffer.slice(2, 5) as ArrayBuffer))).toBe(expected);
		expect(hex(await subtle.digest("SHA-256", new DataView(whole.buffer, 2, 3)))).toBe(expected);
	});

	it("accepts the algorithm spelled either way and text a caller meant as bytes", async () => {
		const { subtle } = installWith(fakeNative());
		const expected = createHash("sha256").update("cline").digest("hex");

		expect(hex(await subtle.digest("sha-256", new TextEncoder().encode("cline")))).toBe(expected);
		expect(hex(await subtle.digest({ name: "SHA256" }, "cline"))).toBe(expected);
	});

	it("hands back a buffer the caller owns", async () => {
		const { subtle } = installWith(fakeNative());
		const first = (await subtle.digest("SHA-256", new TextEncoder().encode("a"))) as ArrayBuffer;
		new Uint8Array(first).fill(0);
		const second = await subtle.digest("SHA-256", new TextEncoder().encode("a"));
		expect(hex(second)).toBe(createHash("sha256").update("a").digest("hex"));
	});

	it("says so rather than hashing nothing when handed no bytes", async () => {
		const { subtle } = installWith(fakeNative());
		await expect(subtle.digest("SHA-256", undefined)).rejects.toThrow(/ArrayBuffer/);
	});
});

describe("leaving the rest of WebCrypto alone", () => {
	it("delegates every other member to what the runtime already had", async () => {
		const native = fakeNative();
		const { subtle } = installWith(native);

		expect(await subtle.sign("ed25519")).toBe("signed:ed25519");
		expect(subtle.version).toBe("native-1");
		expect("sign" in subtle).toBe(true);
	});

	it("sends an algorithm it cannot compute to the native implementation", async () => {
		const { subtle } = installWith(fakeNative({ digest: () => Promise.resolve(new Uint8Array([9, 9]).buffer) }));
		expect(hex(await subtle.digest("SHA3-256", new TextEncoder().encode("x")))).toBe("0909");
	});

	it("rejects an unknown algorithm when there is nothing to delegate to", async () => {
		const { subtle } = installWith();
		await expect(subtle.digest("MD5", new TextEncoder().encode("x"))).rejects.toThrow(/Unsupported digest/);
	});

	it("works with no native subtle at all", async () => {
		const { status, subtle } = installWith();
		expect(status).toContain("no subtle object");
		expect(hex(await subtle.digest("SHA-256", new TextEncoder().encode("cline")))).toBe(
			createHash("sha256").update("cline").digest("hex"),
		);
	});

	it("patches a crypto whose subtle is getter-only, which is what Javet's Node build hands back", async () => {
		// On device the first version of this shim died here: `crypto.subtle = …` throws ("has only a getter"), so the whole
		// install failed and an MCP sign-in hung exactly as before. The fix goes onto the SubtleCrypto object itself.
		const native = fakeNative();
		const holder: Record<string, unknown> = {};
		Object.defineProperty(holder, "subtle", { get: () => native, configurable: true });

		const status = installWebCryptoDigestShim(holder);
		expect(status).toContain("on crypto.subtle");
		expect(hex((await native.digest("SHA-256", new TextEncoder().encode("cline"))) as ArrayBuffer)).toBe(
			createHash("sha256").update("cline").digest("hex"),
		);
	});

	it("reaches code that captured crypto.subtle before the shim was installed", async () => {
		const native = fakeNative();
		const captured = native;
		installWebCryptoDigestShim({ subtle: native });

		expect(hex((await captured.digest("SHA-256", new TextEncoder().encode("verifier"))) as ArrayBuffer)).toBe(
			createHash("sha256").update("verifier").digest("hex"),
		);
	});

	it("falls back to replacing crypto.subtle when the object itself cannot be written", async () => {
		const native = Object.freeze(fakeNative()) as unknown as ReturnType<typeof fakeNative>;
		const holder: { subtle?: unknown } = { subtle: native };

		const status = installWebCryptoDigestShim(holder);
		expect(status).toContain("replacing crypto.subtle");
		const subtle = holder.subtle as any;
		expect(hex(await subtle.digest("SHA-256", new TextEncoder().encode("cline")))).toBe(
			createHash("sha256").update("cline").digest("hex"),
		);
		// The delegation half still holds, or a provider that needs another `subtle` member breaks silently.
		expect(subtle.version).toBe("native-1");
	});

	it("carries over methods living on the prototype, where the real SubtleCrypto keeps them", async () => {
		class BaseSubtle {
			sign(algorithm: unknown) {
				return `signed:${algorithm}`;
			}
		}
		const native = new BaseSubtle() as any;
		native.digest = () => Promise.resolve(new Uint8Array([1]).buffer);
		Object.freeze(native);

		const holder: { subtle?: unknown } = { subtle: native };
		expect(installWebCryptoDigestShim(holder)).toContain("replacing crypto.subtle");

		const subtle = holder.subtle as any;
		expect(await subtle.sign("ed25519")).toBe("signed:ed25519");
		expect(hex(await subtle.digest("SHA-256", new TextEncoder().encode("cline")))).toBe(
			createHash("sha256").update("cline").digest("hex"),
		);
	});

	it("reports a runtime with no crypto object instead of throwing during bootstrap", () => {
		// Explicit non-objects only: omitting the argument means "the isolate's own crypto", which is what boot.js wants.
		expect(installWebCryptoDigestShim(null)).toContain("no crypto object");
		expect(installWebCryptoDigestShim("nonsense")).toContain("no crypto object");
	});

	it("is safe to install twice, because boot.js and a caller may both ask", async () => {
		const holder: { subtle?: unknown } = { subtle: fakeNative() };
		expect(installWebCryptoDigestShim(holder)).toContain("installed");
		expect(installWebCryptoDigestShim(holder)).toBe("already installed");
		const subtle = holder.subtle as any;
		expect(hex(await subtle.digest("SHA-256", new TextEncoder().encode("cline")))).toBe(
			createHash("sha256").update("cline").digest("hex"),
		);
	});
});
