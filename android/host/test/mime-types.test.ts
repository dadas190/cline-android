import { describe, expect, it } from "bun:test";

import { FALLBACK_MIME, mimeForFileName } from "../src/mime-types";

describe("mimeForFileName", () => {
	it("maps the extensions people tap most", () => {
		expect(mimeForFileName("report.pdf")).toBe("application/pdf");
		expect(mimeForFileName("photo.JPG")).toBe("image/jpeg");
		expect(mimeForFileName("archive.zip")).toBe("application/zip");
		expect(mimeForFileName("clip.mp4")).toBe("video/mp4");
	});

	it("falls back for unknown, missing or trailing-dot extensions", () => {
		expect(mimeForFileName("mystery.qqq")).toBe(FALLBACK_MIME);
		expect(mimeForFileName("noextension")).toBe(FALLBACK_MIME);
		expect(mimeForFileName("trailing.")).toBe(FALLBACK_MIME);
		expect(FALLBACK_MIME).toBe("application/octet-stream");
	});
});