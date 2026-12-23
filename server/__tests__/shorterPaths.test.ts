import { expect, test } from "bun:test";
import { link, page, SITE, type SiteRoutes } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

/**
 * Pages leave 200 ms apart: home, /a, /b, /c, /hub. Home links to /a and /b, which both lead to
 * /hub: /a directly, /b through /c. /a takes 500 ms, so the longer path to /hub is found first and
 * the shorter one at 700 ms, while /hub still waits for its turn at 800 ms.
 */
const site: SiteRoutes = {
	"/": () => page("Home", link("/a") + link("/b")),
	"/a": async () => {
		await Bun.sleep(500);
		return page("A", link("/hub"));
	},
	"/b": () => page("B", link("/c")),
	"/c": () => page("C", link("/hub")),
	"/hub": () => page("Hub", link("/leaf")),
	"/leaf": () => page("Leaf", "The end."),
};
const hubFrom = (path: string, depth: number) =>
	expect.objectContaining({ url: `${SITE}/hub`, parentUrl: SITE + path, depth });

const crawlSite = () =>
	startQueuedCrawl(site, [`${SITE}/`], { crawlDelay: 200, crawlDepth: 3, respectRobots: false });

// README: crawl depth counts hops from the starting URL. docs/usage.md: a shorter path to a page
// counts while the page still waits.
test.serial(
	"links count from the shortest path found before their page was requested",
	async () => {
		await using crawl = crawlSite();
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.results()).toContainEqual(hubFrom("/a", 2));
		expect(crawl.results()).toContainEqual(
			expect.objectContaining({ url: `${SITE}/leaf`, depth: 3, outcome: "success" }),
		);
		// The shorter path does not move the page forward.
		expect(crawl.requests.map(([, path]) => path)).toEqual([
			"/",
			"/a",
			"/b",
			"/c",
			"/hub",
			"/leaf",
		]);
	},
);

test.serial("a shorter path is saved with the queue", async () => {
	await using crawl = crawlSite();
	await crawl.advanceTo(650);
	expect(crawl.pending()).toContainEqual(hubFrom("/c", 3));
	await crawl.advanceTo(750);
	const stopped = crawl.manager.stop(crawl.id, "pause");
	expect(await crawl.finish()).toMatchObject({ status: "paused" });
	await stopped;
	expect(crawl.pending()).toEqual([hubFrom("/a", 2)]);

	crawl.manager.resume(crawl.id);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.results().map(({ url }) => new URL(url).pathname)).toContain("/leaf");
});
