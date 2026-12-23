const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function truncateUtf8Text(value: string, maximumBytes: number): string {
	if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
		throw new Error("UTF-8 byte limit must be a non-negative safe integer");
	}
	// A UTF-16 code unit needs at most three UTF-8 bytes. encodeInto stops at a complete character.
	if (value.length * 3 <= maximumBytes) return value;
	const buffer = new Uint8Array(maximumBytes);
	const { read, written } = encoder.encodeInto(value, buffer);
	return read === value.length ? value : decoder.decode(buffer.subarray(0, written));
}

/**
 * Soft hyphen, zero width space, word joiner and its older form. They only say where a line may
 * break. Readers don't see them, and search would take a word with one for two words.
 */
export const LINE_BREAK_MARK = "[\\u00AD\\u200B\\u2060\\uFEFF]";
const LINE_BREAK_MARKS = new RegExp(LINE_BREAK_MARK, "g");

export function withoutLineBreakMarks(text: string): string {
	return text.replace(LINE_BREAK_MARKS, "");
}

export function bytesToKilobytes(bytes: number): number {
	if (!Number.isSafeInteger(bytes) || bytes < 0) {
		throw new Error("Byte count must be a non-negative safe integer");
	}
	return bytes / 1024;
}

export function kilobytesToBytes(kilobytes: number): number {
	const bytes = Math.round(kilobytes * 1024);
	if (!Number.isFinite(kilobytes) || kilobytes < 0 || !Number.isSafeInteger(bytes)) {
		throw new Error("Kilobyte count must represent a non-negative safe byte count");
	}
	return bytes;
}
