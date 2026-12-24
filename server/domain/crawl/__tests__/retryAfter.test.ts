import { expect, test, vi } from "bun:test";
import { parseRetryAfter } from "../retryAfter.js";

/** Reads `value` as if it arrived at `now`. */
function readAt(now: number, value: string) {
	vi.useFakeTimers({ now });
	try {
		return parseRetryAfter(value);
	} finally {
		vi.useRealTimers();
	}
}

const NEW_YEAR = Date.UTC(2026, 0, 1);

test.serial.each([
	[" 42 ", 42000],
	["0", 0],
	["Thu, 01 Jan 2026 00:01:00 GMT", 60000],
	["Thursday, 01-Jan-26 00:01:00 GMT", 60000],
	["Thu Jan  1 00:01:00 2026", 60000],
	["Sat Jan 10 00:00:00 2026", Date.UTC(2026, 0, 10) - NEW_YEAR],
	["Friday, 01-Jan-27 00:00:00 GMT", Date.UTC(2027, 0, 1) - NEW_YEAR],
	["Tue, 29 Feb 2028 00:00:00 GMT", Date.UTC(2028, 1, 29) - NEW_YEAR],
	["Wednesday, 01-Jan-76 00:00:00 GMT", Date.UTC(2076, 0, 1) - NEW_YEAR],
	// The RFC takes a year more than 50 years ahead for one of the past century.
	["Friday, 02-Jan-76 00:00:00 GMT", 0],
] as const)("%p asks for a wait of %i ms on New Year's Day 2026", (value, delay) => {
	expect(readAt(NEW_YEAR, value)).toBe(delay);
});

test.serial("the RFC 850 window retains February and rolls March back on a leap-day origin", () => {
	const leapDay = Date.UTC(2024, 1, 29, 12);
	expect(readAt(leapDay, "Wednesday, 28-Feb-74 23:59:59 GMT")).toBe(
		Date.UTC(2074, 1, 28, 23, 59, 59) - leapDay,
	);
	expect(readAt(leapDay, "Friday, 01-Mar-74 00:00:00 GMT")).toBe(0);
});

test.each([
	null,
	"",
	"-1",
	"1.5",
	"3s",
	"2029-01-01",
	"1e4",
	"Mon, 29 Feb 2027 00:00:00 GMT",
	"Invalid Date",
])("%p asks for nothing", (value) => {
	expect(parseRetryAfter(value)).toBeUndefined();
});
