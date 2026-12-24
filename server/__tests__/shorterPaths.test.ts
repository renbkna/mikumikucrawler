import { expect, test } from "bun:test";
import { link, page, SITE, type SiteRoute, type SiteRoutes } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

const hubPage = () => page("Hub", link("/leaf"));
const hubFrom = (path: string, depth: number) =>
	expect.objectContaining({ url: `${SITE}/hub`, parentUrl: SITE + path, depth });
const crawledLeaf = expect.objectContaining({ url: `${SITE}/leaf`, depth: 3, outcome: "success" });

/**
 * Pages leave 200 ms apart: home, /a, /b, /c, /hub. Home links to /a and /b, which both lead to
 * /hub: /a directly, /b through /c. The longer path is found first, at 600 ms. The shorter one
 * shows up when /a answers, by default at 700 ms, while /hub still waits for its turn at 800 ms.
 */
function crawlSite({ aTakes = 500, hub = hubPage }: { aTakes?: number; hub?: SiteRoute } = {}) {
	const site: SiteRoutes = {
		"/": () => page("Home", link("/a") + link("/b")),
		"/a": async () => {
			await Bun.sleep(aTakes);
			return page("A", link("/hub"));
		},
		"/b": () => page("B", link("/c")),
		"/c": () => page("C", link("/hub")),
		"/hub": hub,
		"/leaf": () => page("Leaf", "The end."),
	};
	const options = { crawlDelay: 200, crawlDepth: 3, retryLimit: 1, respectRobots: false };
	return startQueuedCrawl(site, [`${SITE}/`], options);
}

// README: crawl depth counts hops from the starting URL. docs/usage.md: a shorter path to a page
// counts until the page is finished.
test.serial("links count from the shortest path found while their page waited", async () => {
	await using crawl = crawlSite();
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.results()).toContainEqual(hubFrom("/a", 2));
	expect(crawl.results()).toContainEqual(crawledLeaf);
	// The shorter path does not move the page forward.
	expect(crawl.requests.map(([, path]) => path)).toEqual(["/", "/a", "/b", "/c", "/hub", "/leaf"]);
});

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

/** Answers the first request with a server error, so that the page goes back to the queue. */
function failingOnce(answer: SiteRoute): SiteRoute {
	let failed = false;
	return (request) => {
		if (failed) return answer(request);
		failed = true;
		return new Response(null, { status: 503 });
	};
}

test.serial.each([
	["succeeds", hubPage],
	["fails and is repeated", failingOnce(hubPage)],
])("a shorter path found during a request that %s counts", async (_, answer) => {
	// /hub is requested from 800 to 1300 ms, and /a answers at 1000 ms.
	await using crawl = crawlSite({
		aTakes: 800,
		hub: async (request) => {
			await Bun.sleep(500);
			return answer(request);
		},
	});
	await crawl.advanceTo(1100);
	const savedMeanwhile = crawl.pending();
	const parents: unknown[] = [];
	crawl.eventStream.subscribe(crawl.id, ({ type, payload }) => {
		if (type === "crawl.progress" && payload.result?.url === `${SITE}/hub`)
			parents.push(payload.result.parentUrl);
	});
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	// A restart during the request would go on from here.
	expect(savedMeanwhile).toEqual([hubFrom("/a", 2)]);
	expect(crawl.results()).toContainEqual(hubFrom("/a", 2));
	expect(parents).toEqual([`${SITE}/a`]);
	expect(crawl.results()).toContainEqual(crawledLeaf);
});
