/**
 * A working `crypto.subtle.digest` for the Javet isolate, backed by `node:crypto`.
 *
 * **Why this exists.** An MCP server that wants a sign-in answers `401`, and core runs the standard browser flow. Before it
 * opens a tab it computes a PKCE challenge — `crypto.subtle.digest("SHA-256", verifier)` (`pkce-challenge`, through the MCP
 * SDK's `auth()`). That call *exists* here: Javet ships a real Node build, so `crypto`, `crypto.subtle`, `getRandomValues` and
 * `randomUUID` are all present. But WebCrypto completes a digest on Node's crypto threadpool and settles the promise from
 * libuv, and **libuv is never pumped in this runtime** — the same reason `node:timers/promises` and `fs.promises` needed shims
 * (`timers-promises.ts`, `fs-promises.ts`). Measured on device 2026-11-22: a digest started inside the isolate was still
 * pending eight seconds later, while the synchronous members returned immediately.
 *
 * **What that looked like to a user:** tapping Authenticate on an MCP server did nothing at all. Discovery ran (the 401 and
 * the two `/.well-known` documents), then the flow stopped between discovery and the browser — no tab, no error, nothing on
 * the row but a spinner until core's five-minute wait expired. Nothing in the logs pointed at crypto, because nothing threw.
 *
 * **What stays native:** everything else. `getRandomValues` and `randomUUID` are synchronous and work, so they are untouched,
 * and every other `subtle` member is carried over from the real object. Only `digest` is replaced — computed synchronously with
 * `createHash` and returned in an already-resolved promise, which needs no event loop at all.
 *
 * **If something else needs WebCrypto:** any other `subtle` method will hang the way `digest` did rather than fail. Extend
 * this file instead of adding a try/catch at the call site — a caught hang is still a hang.
 */

import { createHash } from "node:crypto";

/** The algorithms WebCrypto names `SHA-*` and Node names without the dash. */
const NODE_HASH_BY_ALGORITHM: Record<string, string> = {
	"SHA-1": "sha1",
	SHA1: "sha1",
	"SHA-256": "sha256",
	SHA256: "sha256",
	"SHA-384": "sha384",
	SHA384: "sha384",
	"SHA-512": "sha512",
	SHA512: "sha512",
};

/** Marker so a second install reports "already in place" instead of wrapping the shim inside the shim. */
const SHIMMED = "__clineDigestShim";

type SubtleLike = Record<string | symbol, unknown>;

/**
 * Make `crypto.subtle.digest` settle in this runtime, hashing with `node:crypto`.
 *
 * Two strategies, best fix first:
 *
 * 1. Put `digest` on the existing `subtle` object, so anything that already captured `crypto.subtle` gets the working one too.
 * 2. Only if that fails, swap `crypto.subtle` for a proxy that answers `digest` and delegates everything else — narrower,
 *    because an object that grabbed `subtle` before boot keeps the digest that never settles.
 *
 * Javet's Node build needs strategy 1: measured on device 2026-11-22, `crypto.subtle` is a getter-only property and assigning
 * to it throws (`Cannot set property subtle of #<Crypto> which has only a getter`), while defining a property on the
 * SubtleCrypto instance itself works. Node on a desktop accepts either, so the order costs nothing there.
 *
 * Idempotent — the marker rides on the replacement function — and it never throws: a runtime with no crypto object is reported
 * as a string for logcat rather than raised during bootstrap, where one missing builtin would take the whole host down.
 */
export function installWebCryptoDigestShim(cryptoObject: unknown = globalThis.crypto): string {
	const holder = cryptoObject as { subtle?: SubtleLike } | undefined;
	if (!holder || typeof holder !== "object") {
		return "no crypto object in this runtime; digest stays unavailable";
	}

	let native: SubtleLike | undefined;
	try {
		native = holder.subtle as SubtleLike | undefined;
	} catch {
		native = undefined;
	}
	if (isShimmed(native)) {
		return "already installed";
	}

	const digest = createDigest(native);
	(digest as unknown as Record<string, unknown>)[SHIMMED] = true;

	if (native && typeof native === "object" && putDigest(native, digest)) {
		return "installed on crypto.subtle; digest now runs on node:crypto";
	}

	try {
		Object.defineProperty(holder, "subtle", {
			value: withDigest(native ?? {}, { digest }),
			configurable: true,
			writable: true,
		});
	} catch (error) {
		return `could not install a working digest: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (!isShimmed(holder.subtle)) {
		// An accessor that accepts the write and ignores it. Worth saying out loud: without this line the next hang looks
		// like a shim that works.
		return "installed but did not take effect; crypto.subtle still returns its own digest";
	}
	return native ? "installed by replacing crypto.subtle" : "installed (there was no subtle object to begin with)";
}

/** Is this `subtle`'s `digest` already ours? The marker sits on the function, so no extra property lands on the object. */
function isShimmed(subtle: unknown): boolean {
	try {
		const digest = (subtle as { digest?: unknown } | undefined)?.digest as Record<string, unknown> | undefined;
		return !!digest && digest[SHIMMED] === true;
	} catch {
		return false;
	}
}

/** defineProperty, then plain assignment, then a read-back — an accessor can accept a write and ignore it. */
function putDigest(target: SubtleLike, digest: unknown): boolean {
	try {
		Object.defineProperty(target, "digest", { value: digest, writable: true, configurable: true });
	} catch {
		// Frozen or prototype-locked; the assignment below is the last chance.
	}
	if (readsBack(target, digest)) {
		return true;
	}
	try {
		target.digest = digest;
	} catch {
		return readsBack(target, digest);
	}
	return readsBack(target, digest);
}

function readsBack(target: SubtleLike, digest: unknown): boolean {
	try {
		return target.digest === digest;
	} catch {
		return false;
	}
}

/** `subtle.digest(algorithm, data)` computed synchronously and returned as an already-settled promise. */
function createDigest(native: SubtleLike | undefined): (algorithm: unknown, data: unknown) => Promise<ArrayBuffer> {
	const nativeDigest = typeof native?.digest === "function" ? (native.digest as Function) : undefined;

	return (algorithm: unknown, data: unknown): Promise<ArrayBuffer> => {
		const name = algorithmName(algorithm);
		const nodeHash = NODE_HASH_BY_ALGORITHM[name];
		if (!nodeHash) {
			// An algorithm we cannot compute here goes to the real implementation rather than getting an invented answer: if
			// this runtime ever settles native digests that path works, and a wrong digest would corrupt a token exchange
			// far more quietly than a rejection.
			if (nativeDigest) {
				return Promise.resolve(nativeDigest.call(native, algorithm, data)).then(toArrayBuffer);
			}
			return Promise.reject(new TypeError(`Unsupported digest algorithm: ${name || "(none)"}`));
		}

		let bytes: Uint8Array;
		try {
			bytes = toBytes(data);
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
		try {
			const hash = createHash(nodeHash).update(bytes).digest();
			// A copy, so the caller owns the buffer: Node's Buffer can share a pooled ArrayBuffer, and callers do
			// `new Uint8Array(result)` and pass those bytes on.
			const out = new ArrayBuffer(hash.byteLength);
			new Uint8Array(out).set(hash);
			return Promise.resolve(out);
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
	};
}

/**
 * A `subtle` replacement that answers `digest` itself and carries everything else over from `native`, bound so a method does
 * not lose its receiver.
 *
 * A copy, deliberately not a proxy: V8 forbids a proxy from returning a different value for a target property that is
 * non-configurable and non-writable, so the moment this runtime's `SubtleCrypto` froze any member, every read through a proxy
 * over it would throw — turning "the digest hangs" into "WebCrypto is broken". Walking the prototype chain matters too, because
 * the real object keeps its methods there where a spread would miss them.
 */
function withDigest(native: SubtleLike, own: Record<string, unknown>): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...own };
	const claimed = new Set<string>(Object.keys(own));

	let level: object | null = native as object;
	while (level && level !== Object.prototype) {
		for (const key of Object.getOwnPropertyNames(level)) {
			if (claimed.has(key) || key === "constructor") {
				continue;
			}
			claimed.add(key);
			let value: unknown;
			try {
				// Read from `native`, not from this level, so a real getter or already-bound method behaves as it did.
				value = (native as Record<string, unknown>)[key];
			} catch {
				continue;
			}
			copy[key] = typeof value === "function" ? (value as Function).bind(native) : value;
		}
		level = Object.getPrototypeOf(level) as object | null;
	}

	if (!(SHIMMED in copy)) {
		Object.defineProperty(copy, SHIMMED, { value: true, enumerable: false });
	}
	return copy;
}

/** WebCrypto takes `"SHA-256"` or `{ name: "SHA-256" }`; both spellings reach the same key. */
function algorithmName(algorithm: unknown): string {
	if (typeof algorithm === "string") {
		return algorithm.toUpperCase();
	}
	const named = (algorithm as { name?: unknown } | null)?.name;
	return typeof named === "string" ? named.toUpperCase() : "";
}

/** The `BufferSource` half of the signature: an `ArrayBuffer`, a typed array, or a `DataView`. */
function toBytes(data: unknown): Uint8Array {
	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data);
	}
	if (ArrayBuffer.isView(data)) {
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}
	if (typeof data === "string") {
		// Not WebCrypto's signature, but a caller that passes text means its UTF-8 bytes, and hashing them beats throwing.
		return new TextEncoder().encode(data);
	}
	throw new TypeError("digest() requires an ArrayBuffer or a typed array to hash");
}

function toArrayBuffer(value: unknown): ArrayBuffer {
	if (value instanceof ArrayBuffer) {
		return value;
	}
	if (ArrayBuffer.isView(value)) {
		const out = new ArrayBuffer(value.byteLength);
		new Uint8Array(out).set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
		return out;
	}
	return value as ArrayBuffer;
}
