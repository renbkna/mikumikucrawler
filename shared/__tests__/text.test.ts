import { expect, test } from "bun:test";
import { bytesToKilobytes, kilobytesToBytes, truncateUtf8Text } from "../text.js";

test("UTF-8 truncation keeps the longest complete prefix at every byte boundary", () => {
	for (const text of ["", "aé日🎵_é", "🎵🎵abc", "日本語", "\uFEFFabc", "a".repeat(12)]) {
		for (let limit = 0; limit <= Buffer.byteLength(text) + 1; limit++) {
			let expected = "";
			for (const character of text) {
				if (Buffer.byteLength(expected + character) > limit) break;
				expected += character;
			}
			expect(truncateUtf8Text(text, limit)).toBe(expected);
		}
	}
});

test("invalid UTF-8 limits fail even for empty strings", () => {
	for (const limit of [-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => truncateUtf8Text("", limit)).toThrow();
	}
});

test("persisted byte totals survive fractional kilobytes without losing a byte", () => {
	for (const bytes of [0, 1, 511, 1023, 1024, 1536, 1048577, Number.MAX_SAFE_INTEGER]) {
		const kb = bytesToKilobytes(bytes);
		expect(kb).toBe(bytes / 1024);
		expect(kilobytesToBytes(kb)).toBe(bytes);
	}
	for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => bytesToKilobytes(invalid)).toThrow(/byte count/i);
	}
	for (const invalid of [-1, -0.0001, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
		expect(() => kilobytesToBytes(invalid)).toThrow(/kilobyte count/i);
	}
});
