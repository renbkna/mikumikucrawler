import { expect, test } from "bun:test";
import { crawlOptions, page, SITE, settled, startScenario, storedPaths } from "./crawlFixture.js";

test("a static crawl follows the links of an XHTML page behind its self-closing script", async () => {
	const manual =
		'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Manual</title><script src="/menu.js"/></head><body><p>Start with <a href="/chapter">chapter one</a></p></body></html>';
	await using site = startScenario({
		"/": () => new Response(manual, { headers: { "content-type": "application/xhtml+xml" } }),
		"/chapter": () => page("Chapter", "First chapter"),
	});
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ target: `${SITE}/`, respectRobots: false }));
	await settled(site.storage, id, "completed");
	expect(storedPaths(site.storage, id)).toEqual(["/", "/chapter"]);
	expect(site.storage.repos.search.search(id, "start with chapter", 10).count).toBe(1);
});
