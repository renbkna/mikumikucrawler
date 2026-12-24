import { expect, test } from "bun:test";
import type { CrawlOptions } from "../../../shared/contracts/index.js";
import { link, page, redirect, SITE, type SiteRoutes } from "../../__tests__/crawlFixture.js";
import { startCrawl, startQueuedCrawl } from "../../__tests__/virtualCrawl.js";

const hosts = (count: number) =>
	Array.from({ length: count }, (_, index) => `https://host-${index}.test/`);
const taking = (ms: number) => async () => {
	await Bun.sleep(ms);
	return page("Page", "text");
};

// README, "Parallel jobs".
test.serial.each([1, 2, 5])("%i parallel jobs open that many pages at once", async (jobs) => {
	const others = hosts(10);
	await using crawl = startCrawl(
		{
			"/": () => page("Home", others.map((url) => link(url)).join("")),
			...Object.fromEntries(others.map((url) => [url, taking(1000)])),
		},
		{ respectRobots: false, followExternalLinks: true, maxConcurrentRequests: jobs },
	);
	expect(await crawl.finish()).toMatchObject({ counters: { successCount: 11 } });
	expect(crawl.requests.slice(1)).toEqual(
		others.map((url, index) => [Math.floor(index / jobs) * 1000, url]),
	);
});

// README, "Page delay": the time between page requests, not after a page.
test.serial("a slow page does not hold up the next one of its site", async () => {
	await using crawl = startCrawl(
		{
			"/": () => page("Home", link("/slow") + link("/next")),
			"/slow": taking(5000),
			"/next": () => page("Next", "text"),
		},
		{ respectRobots: false, crawlDelay: 200, maxConcurrentRequests: 2 },
	);
	expect(await crawl.finish()).toMatchObject({ counters: { successCount: 3 } });
	expect(crawl.requests).toEqual([
		[0, "/"],
		[200, "/slow"],
		[400, "/next"],
	]);
});

// docs/configuration.md: ready pages can start while the next batch is still checking rules.
test.serial("found pages start while robots.txt of a later one is still on its way", async () => {
	const [first = "", second = "", third = ""] = hosts(3);
	const missing = () => new Response("", { status: 404 });
	await using crawl = startCrawl(
		{
			"/": () => page("Home", link(first) + link(second) + link(third)),
			[`${third}robots.txt`]: async () => {
				await Bun.sleep(3000);
				return missing();
			},
			[first]: taking(0),
			[second]: taking(0),
			[third]: taking(0),
		},
		{ followExternalLinks: true, maxConcurrentRequests: 2 },
	);
	expect(await crawl.finish()).toMatchObject({ counters: { successCount: 4 } });
	expect(crawl.requests.filter(([, url]) => !url.endsWith("robots.txt"))).toEqual([
		[0, "/"],
		[0, first],
		[0, second],
		[3000, third],
	]);
});

const OTHER = "https://other.test";
const linkedSite: SiteRoutes = {
	"/robots.txt": () => new Response("User-agent: *\nDisallow: /private"),
	"/": () => page("Home", [`${OTHER}/`, "/a", "/private", "/b"].map((url) => link(url)).join("")),
	"/a": () => page("A", link("/a/1")),
	"/a/1": () => page("A1", link("/a/2")),
	"/a/2": () => page("A2", "text"),
	"/b": () => page("B", "text"),
	[`${OTHER}/`]: () => page("Other", link(`${OTHER}/more`) + link("/a/2")),
	[`${OTHER}/more`]: () => page("More", "text"),
};

// README, "Settings".
test.serial.each<[string, Partial<CrawlOptions>, string[]]>([
	["everything", {}, ["/", "/a", "/a/1", "/a/2", "/b"]],
	["one hop", { crawlDepth: 1 }, ["/", "/a", "/b"]],
	["at most two pages", { maxPages: 2 }, ["/", "/a"]],
	[
		"other sites as well",
		{ followExternalLinks: true },
		["/", "/a", "/a/1", "/a/2", "/b", `${OTHER}/`, `${OTHER}/more`],
	],
	[
		"at most one page of each site",
		{ followExternalLinks: true, maxPagesPerDomain: 1 },
		["/", `${OTHER}/`],
	],
	[
		// The page that robots.txt excludes takes no place.
		"at most three pages of each site",
		{ followExternalLinks: true, maxPagesPerDomain: 3 },
		["/", "/a", "/b", `${OTHER}/`, `${OTHER}/more`],
	],
])("a crawl can be limited to %s", async (_, overrides, expected) => {
	await using crawl = startCrawl(linkedSite, { crawlDepth: 5, ...overrides });
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: expected.length },
	});
	const requested = crawl.requests.map(([, url]) => url);
	expect(requested.filter((url) => !url.endsWith("/robots.txt")).sort()).toEqual(expected);
});

test.serial(
	"a page that waits for its retry takes no place at the site it was sent to",
	async () => {
		await using crawl = startQueuedCrawl(
			{
				"/moved": () => redirect(`${OTHER}/busy`),
				[`${OTHER}/busy`]: () => new Response("", { status: 503 }),
				"https://third.test/": () => page("Third", link(`${OTHER}/`)),
				[`${OTHER}/`]: () => page("Other", "text"),
			},
			[`${SITE}/moved`, "https://third.test/"],
			{ respectRobots: false, maxPagesPerDomain: 1, maxConcurrentRequests: 1, retryLimit: 1 },
		);
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(
			crawl
				.results()
				.map(({ url, outcome }) => `${outcome} ${url}`)
				.sort(),
		).toEqual([`skip ${SITE}/moved`, `success ${OTHER}/`, "success https://third.test/"]);
	},
);

// docs/usage.md: a crawl stops for good after 20 failed pages in a row.
test.serial("20 failed pages in a row stop a crawl for good", async () => {
	const urls = hosts(25);
	await using crawl = startQueuedCrawl(
		{
			...Object.fromEntries(urls.map((url) => [url, () => new Response("", { status: 500 })])),
			// The sixth page works, and the count starts again.
			[urls[4] ?? ""]: taking(0),
		},
		[`${SITE}/gone`, ...urls, "https://never.test/"],
		{ respectRobots: false, maxConcurrentRequests: 1 },
	);
	expect(await crawl.finish()).toMatchObject({
		status: "stopped",
		stopReason: "Circuit breaker tripped after 20 consecutive failures",
		resumable: false,
		counters: { successCount: 1, failureCount: 25 },
	});
	expect(crawl.pending()).toEqual([]);
});
