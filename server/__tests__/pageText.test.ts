import { expect, test } from "bun:test";
import { crawlOptions, SITE, settled, startScenario } from "./crawlFixture.js";

/** Crawls one page. Returns what the crawl saved, and those of the words that find the page. */
async function crawlPage(html: string, words: string[] = []) {
	await using site = startScenario({
		"/": () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
	});
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ target: `${SITE}/`, respectRobots: false }));
	await settled(site.storage, id, "completed");
	return {
		saved: [...site.storage.repos.pages.iterateForExport(id)],
		found: words.filter((word) => site.storage.repos.search.search(id, word, 10).count === 1),
	};
}

test("a word with invisible line break marks is saved and found as readers spell it", async () => {
	// A word copied from the page keeps its marks.
	const words = ["Bundesregierung", "Bundeskanzler", "Bundes\u00ADregierung"];
	const { saved, found } = await crawlPage(
		`<title>Bundes&shy;kanzler</title><meta name="description" content="Bundes&shy;tag">
<h1>Aktuell</h1><p>Die Bundes&shy;regierung tagt. Open docs/&#8203;setup&#8288;.md or read&#xFEFF;me.</p>`,
		words,
	);
	expect(saved).toMatchObject([
		{
			title: "Bundeskanzler",
			description: "Bundestag",
			content: "Aktuell Die Bundesregierung tagt. Open docs/setup.md or readme.",
		},
	]);
	expect(found).toEqual(words);
});
