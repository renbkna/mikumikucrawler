import { expect, test } from "bun:test";
import { recordableStatus } from "../httpStatusPolicy.js";

test.each([
	[0, null],
	[99, null],
	[100, 100],
	[599, 599],
	[600, null],
])("a received status %i is recorded as %p", (received, recorded) => {
	expect(recordableStatus(received)).toBe(recorded);
});
