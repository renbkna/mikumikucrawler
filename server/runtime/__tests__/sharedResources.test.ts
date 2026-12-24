import { expect, test } from "bun:test";
import { link, page, SITE } from "../../__tests__/crawlFixture.js";
import { unanswered } from "../../__tests__/runtimeFixture.js";
import { openVirtualSite, startCrawl } from "../../__tests__/virtualCrawl.js";
import { CRAWL_QUEUE_CONSTANTS } from "../../constants.js";
import { CrawlRuntimeCapacityError } from "../CrawlManager.js";

test.serial("a crawl that ends makes room for another when the server is full", async () => {
	await using site = openVirtualSite({ "/": unanswered });
	const { manager, ...server } = site.startServer();
	const start = () => server.start({ maxPages: 1 });
	const paused = start();
	await manager.stop(paused.id);
	const running = Array.from({ length: CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES }, () => start());

	expect(() => manager.resume(paused.id)).toThrow(CrawlRuntimeCapacityError);
	expect(manager.get(paused.id)?.status).toBe("paused");
	expect(() => start()).toThrow(CrawlRuntimeCapacityError);

	await manager.stop(running[0]?.id ?? "", "force");
	expect(manager.resume(paused.id).type).toBe("resumed");
	expect(manager.activeRuntimeCount).toBe(running.length);
});

// docs/configuration.md: active and paused runs are protected from the storage limit.
test.serial("a crawl keeps storage free only for the pages that it may still save", async () => {
	await using crawl = startCrawl(
		{ "/": () => page("Home", link("/slow") + link("/last")), "/slow": unanswered },
		{ respectRobots: false, maxPages: 4, maxConcurrentRequests: 1 },
	);
	const { manager, id } = crawl;
	const reserved = () => crawl.storage.budget.usage().reservedBytes;
	const perPage = reserved() / 4;
	expect(perPage).toBeGreaterThan(0);
	await crawl.advanceTo(1000);
	expect(crawl.results()).toHaveLength(1);
	expect(reserved()).toBe(3 * perPage);

	void manager.stop(id);
	await crawl.finish();
	expect(crawl.results()).toHaveLength(2);
	expect(reserved()).toBe(0);
	manager.resume(id);
	expect(reserved()).toBe(2 * perPage);
	await manager.stop(id, "force");
	expect(reserved()).toBe(0);
});

// docs/configuration.md: the server remembers the rules of a site.
test.serial("crawls of one site ask for its robots.txt once", async () => {
	await using site = openVirtualSite({
		"/robots.txt": async () => {
			await Bun.sleep(1000);
			return new Response("User-agent: *\nDisallow: /private");
		},
		"/": () => page("Home", link("/private")),
		"/private": () => page("Private", "text"),
	});
	const { start } = site.startServer();
	const crawls = [start(), start()];
	for (const crawl of crawls) expect((await crawl.finish()).status).toBe("completed");
	expect(site.requests).toEqual([
		[0, "/robots.txt"],
		[1000, "/"],
		[1000, "/"],
	]);
});

test.serial("crawls load one PDF at a time, because each can take 50 MB", async () => {
	const loaded: Array<[at: number, key: string]> = [];
	/** Its headers arrive at once, and its content never does. */
	const pdf = (key: string) => () =>
		new Response(
			new ReadableStream(
				{ pull: () => void loaded.push([site.elapsed(), key]) },
				{ highWaterMark: 0 },
			),
			{ headers: { "content-type": "application/pdf" } },
		);
	await using site = openVirtualSite({ "/a": pdf("/a"), "/b": pdf("/b") });
	const { start } = site.startServer();
	const crawls = ["/a", "/b"].map((path) => start({ target: SITE + path, respectRobots: false }));
	for (const crawl of crawls) await crawl.finish();
	// Each gets the 10 seconds that a document may take, beginning when it is its turn.
	expect(loaded).toEqual([
		[0, "/a"],
		[10_000, "/b"],
	]);
	for (const crawl of crawls)
		expect(crawl.results()).toMatchObject([{ reason: "Response interrupted (HTTP 200)" }]);
});
