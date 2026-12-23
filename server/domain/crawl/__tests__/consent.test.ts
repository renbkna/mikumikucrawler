import { expect, test } from "bun:test";
import { requiresStrictConsentBypass } from "../consent.js";

test("only youtube hides its documents behind a consent wall", () => {
	expect(requiresStrictConsentBypass("https://www.youtube.com/watch?v=fidFUKnRGNQ&t=1139s")).toBe(
		true,
	);
	expect(requiresStrictConsentBypass("https://m.youtube.com/watch?v=fidFUKnRGNQ")).toBe(true);
	expect(requiresStrictConsentBypass("not a URL")).toBe(false);
	expect(requiresStrictConsentBypass("https://example.com/watch?v=test")).toBe(false);
});
