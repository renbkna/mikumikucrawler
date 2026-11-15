import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const [css, index] = await Promise.all([
	readFile(new URL("../index.css", import.meta.url), "utf8"),
	readFile(new URL("../../index.html", import.meta.url), "utf8"),
]);

test("the page opts into OS text scaling and leaves the root font size to the browser", () => {
	expect(index).toContain('<meta name="text-scale" content="scale" />');
	const rootRules = [...css.matchAll(/(?:^|\n)\s*(?:html|:root)\s*\{([^}]*)\}/g)].map(
		(match) => match[1],
	);
	expect(rootRules.length, "the root rules are found").toBeGreaterThan(0);
	for (const declarations of rootRules)
		expect(declarations).not.toMatch(/(^|[\s;])font(-size)?\s*:/);
});
