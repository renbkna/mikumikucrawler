import { expect, test } from "bun:test";
import { CONSENT_WORDS, requiresStrictConsentBypass } from "../consent.js";

test("only youtube hides its documents behind a consent wall", () => {
	expect(requiresStrictConsentBypass("https://www.youtube.com/watch?v=fidFUKnRGNQ&t=1139s")).toBe(
		true,
	);
	expect(requiresStrictConsentBypass("https://m.youtube.com/watch?v=fidFUKnRGNQ")).toBe(true);
	expect(requiresStrictConsentBypass("not a URL")).toBe(false);
	expect(requiresStrictConsentBypass("https://example.com/watch?v=test")).toBe(false);
});

// An empty word is in every text, and one in another form is in none.
test.each(Object.entries(CONSENT_WORDS))(
	"the consent words for %s are in the form that pages are compared in",
	(_, words) => {
		expect(words.length).toBeGreaterThan(0);
		for (const word of words) {
			expect(word).not.toBeEmpty();
			expect(word.trim().toLowerCase().replace(/\s+/g, " ")).toBe(word);
		}
	},
);
