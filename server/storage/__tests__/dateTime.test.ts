import { expect, test } from "bun:test";
import { canonicalizeStorageDateTime } from "../dateTime.js";

test.each([
	[" 2024-02-29 23:59:59 ", "2024-02-29T23:59:59.000Z"],
	["2024-01-01T23:59:59+23:59", "2024-01-01T00:00:59.000Z"],
	["2000-02-29T00:00:00.1Z", "2000-02-29T00:00:00.100Z"],
	["2025-01-01T00:15:00.123456789+01:30", "2024-12-31T22:45:00.123Z"],
	["2025-04-30T23:59:59.99-00:01", "2025-05-01T00:00:59.990Z"],
])("normalizes %s to UTC", (input, expected) =>
	expect(canonicalizeStorageDateTime(input)).toBe(expected),
);

test.each([
	"1900-02-29",
	"2023-02-29",
	"2024-04-31",
	"2024-00-01",
	"2024-13-01",
	"2024-01-00",
	"2024-02-30",
])("rejects impossible calendar date %s", (date) =>
	expect(canonicalizeStorageDateTime(`${date} 00:00:00`)).toBeNull(),
);

test.each([
	"24:00:00",
	"00:60:00",
	"00:00:60",
	"00:00:00+24:00",
	"00:00:00-10:60",
	"01:02:03.1234567890Z",
	"01:02",
	"1:02:03",
	"01:02:03Zjunk",
])("rejects invalid clock or offset %s", (clock) =>
	expect(canonicalizeStorageDateTime(`2024-01-01T${clock}`)).toBeNull(),
);

test("calendar validation treats year zero as a leap year without mapping it to 1900", () => {
	expect(canonicalizeStorageDateTime("0000-02-29 12:00:00")).toBe("0000-02-29T12:00:00.000Z");
});
