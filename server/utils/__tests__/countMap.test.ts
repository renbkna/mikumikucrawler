import { expect, test } from "bun:test";
import { CountMap } from "../CountMap.js";

test("releasing one reservation preserves its peers and cannot underflow", () => {
	const counts = new CountMap<string>();
	counts.increment("a", 2);
	counts.increment("b");
	expect(counts.decrement("a")).toBe(true);
	expect(counts.get("a")).toBe(1);
	expect(counts.decrement("a")).toBe(true);
	expect(counts.decrement("a")).toBe(false);
	expect(counts.get("a")).toBe(0);
	expect(counts.get("b")).toBe(1);
});
