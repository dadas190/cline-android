/**
 * Payload budgeting for transports whose results travel as strings inside a
 * size-capped envelope (Termux RUN_COMMAND returns stdout through a broadcast).
 *
 * Binary content never crosses the wire raw: it is base64 encoded, which costs
 * 4/3, so reads and writes are chunked against that expanded size.
 */

export function toBytes(input: string | Uint8Array): Uint8Array {
	return typeof input === "string" ? new TextEncoder().encode(input) : input;
}

export function utf8Decode(bytes: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function encodeBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/** Decode base64, tolerating the newlines `base64` emits by default. */
export function decodeBase64(text: string): Uint8Array {
	const compact = text.replace(/[^0-9A-Za-z+/=]/g, "");
	if (compact.length === 0) {
		return new Uint8Array(0);
	}
	return new Uint8Array(Buffer.from(compact, "base64"));
}

/**
 * Largest raw byte count whose base64 form (plus the surrounding command and a
 * little slack for stderr) still fits the envelope.
 */
export function rawChunkSize(budgetBytes: number, overheadBytes = 1024): number {
	const usable = Math.max(1024, budgetBytes - overheadBytes);
	return Math.floor((usable * 3) / 4);
}

export function chunkCount(totalBytes: number, chunkBytes: number): number {
	if (totalBytes <= 0) {
		return 1;
	}
	return Math.ceil(totalBytes / chunkBytes);
}

/** Byte-exact truncation that never splits a UTF-8 sequence mid-flight. */
export function truncateToBudget(
	text: string,
	maxBytes: number,
): { text: string; truncated: boolean } {
	if (maxBytes <= 0) {
		return { text: "", truncated: text.length > 0 };
	}
	const bytes = toBytes(text);
	if (bytes.byteLength <= maxBytes) {
		return { text, truncated: false };
	}
	let end = maxBytes;
	// UTF-8 continuation bytes are 0b10xxxxxx; walk back off a partial sequence.
	while (end > 0) {
		const byte = bytes[end - 1];
		if (byte === undefined || (byte & 0xc0) !== 0x80) {
			break;
		}
		end -= 1;
	}
	return { text: utf8Decode(bytes.subarray(0, end)), truncated: true };
}
