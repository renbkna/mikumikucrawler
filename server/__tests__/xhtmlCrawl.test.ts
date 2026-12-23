import { expect, setDefaultTimeout, test } from "bun:test";
import { crawlOptions, page, settled, startScenario, storedPaths } from "./crawlFixture.js";

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

test.each([
	["a static", false],
	["a rendered", true],
])(
	"%s crawl follows the links of an XHTML page behind its self-closing script",
	async (_, dynamic) => {
		const manual =
			'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Manual</title><script src="/menu.js"/></head><body><p>Start with <a href="/chapter">chapter one</a></p></body></html>';
		await using site = startScenario({
			"/": () => new Response(manual, { headers: { "content-type": "application/xhtml+xml" } }),
			"/chapter": () => page("Chapter", "First chapter"),
		});
		const id = crypto.randomUUID();
		site.manager.create(id, crawlOptions({ dynamic, respectRobots: false }));
		await settled(site.storage, id, "completed", 25_000);
		expect(storedPaths(site.storage, id)).toEqual(["/", "/chapter"]);
		expect(site.storage.repos.search.search(id, "start with chapter", 10).results).toMatchObject([
			{ title: "Manual" },
		]);
	},
);
