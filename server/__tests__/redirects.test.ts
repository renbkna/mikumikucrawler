import { expect, test } from "bun:test";
import type { CrawlOptions } from "../../shared/contracts/index.js";
import { link, page, redirect, SITE, type SiteRoutes } from "./crawlFixture.js";
import { startCrawl, startQueuedCrawl } from "./virtualCrawl.js";

const OTHER = "https://other.test";
const PRIVATE = "http://10.0.0.1/";
const external = { followExternalLinks: true };

// docs/configuration.md: a page that redirects to where the crawl may not go is skipped. The page
// counts for the site that its last request went to, and that is where its result says it ended.
test.serial.each<
	[string, string, Partial<CrawlOptions>, SiteRoutes, [string, string, string | null, string]]
>([
	[
		"a page of its site that is gone",
		`${SITE}/gone`,
		{},
		{},
		["failure", "Page not found (HTTP 404)", `${SITE}/gone`, "site.test"],
	],
	[
		"a page of another site that is gone",
		`${OTHER}/gone`,
		external,
		{},
		["failure", "Page not found (HTTP 404)", `${OTHER}/gone`, "other.test"],
	],
	[
		"another site while external links are off",
		`${OTHER}/`,
		{},
		{},
		[
			"skip",
			`Cross-origin document navigation requires external links enabled: ${OTHER}/`,
			null,
			"site.test",
		],
	],
	[
		"a page that robots.txt of another site excludes",
		`${OTHER}/`,
		external,
		{ [`${OTHER}/robots.txt`]: () => new Response("User-agent: *\nDisallow: /") },
		["skip", `Document destination is disallowed by robots.txt: ${OTHER}/`, null, "site.test"],
	],
	[
		"a private address",
		PRIVATE,
		external,
		{},
		["failure", "Private or reserved IP address: 10.0.0.1", null, "site.test"],
	],
	[
		"a site whose robots.txt is at a private address",
		`${OTHER}/`,
		external,
		{ [`${OTHER}/robots.txt`]: () => redirect(PRIVATE) },
		["failure", "Private or reserved IP address: 10.0.0.1", null, "site.test"],
	],
	[
		// The result names the last redirect.
		"a site that does not answer",
		`${OTHER}/`,
		external,
		{
			"/": () => redirect("/hop"),
			"/hop": () => redirect(`${OTHER}/`),
			[`${OTHER}/`]: () => Promise.reject(new Error("offline")),
		},
		["failure", "Document request failed", null, "other.test"],
	],
])("a page that redirects to %s ends there", async (_, target, overrides, routes, expected) => {
	await using crawl = startCrawl({ "/": () => redirect(target), ...routes }, overrides);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	const [outcome, reason, effectiveUrl, chargedDomain] = expected;
	expect(crawl.results()).toMatchObject([
		{ url: `${SITE}/`, outcome, reason, effectiveUrl, redirectUrl: target },
	]);
	expect(crawl.storage.repos.crawlItems.listTerminalUrls(crawl.id)).toMatchObject([
		{ chargedDomain },
	]);
	const asked = crawl.requests.some(([, url]) => url === target);
	expect(asked).toBe(reason === "Document request failed");
});

test.serial("a page that redirects to another site is saved as a page of that site", async () => {
	await using crawl = startCrawl(
		{
			"/": () => redirect(`${OTHER}/`),
			// The page takes the site's only place itself, so there is none for its link.
			[`${OTHER}/`]: () => page("Other", link("/more")),
			[`${OTHER}/more`]: () => page("More", "One page too many"),
		},
		{ ...external, respectRobots: false, maxPagesPerDomain: 1 },
	);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { pagesScanned: 1, successCount: 1 },
	});
	expect(crawl.results()).toMatchObject([
		{ url: `${SITE}/`, outcome: "success", effectiveUrl: `${OTHER}/`, redirectUrl: `${OTHER}/` },
	]);
	expect(crawl.storage.repos.crawlItems.listTerminalUrls(crawl.id)).toMatchObject([
		{ chargedDomain: "other.test" },
	]);
	// The live event names the page as the queue and the results do.
	expect(
		crawl.events.flatMap(({ type, payload }) => (type === "crawl.page" ? [payload.url] : [])),
	).toEqual([`${SITE}/`]);
});

// README, "Respect robots.txt": if rules are unavailable, the crawler logs why and continues.
test.serial("a redirect to a site without a readable robots.txt goes on and is told", async () => {
	await using crawl = startCrawl(
		{
			"/": () => redirect(`${OTHER}/`),
			"/robots.txt": () => new Response("", { status: 500 }),
			[`${OTHER}/robots.txt`]: () => new Response("", { status: 500 }),
			[`${OTHER}/`]: () => page("Other", "text"),
		},
		external,
	);
	expect(await crawl.finish()).toMatchObject({ counters: { successCount: 1 } });
	expect(crawl.messages.filter((message) => message.startsWith("[Robots]"))).toEqual([
		`[Robots] Continuing because robots.txt is unavailable for ${SITE}/: robots.txt returned HTTP 500`,
		`[Robots] Continuing because document-destination robots.txt is unavailable for ${OTHER}/: robots.txt returned HTTP 500`,
	]);
});

// README, "Per domain".
test.serial("a redirect to a site that has its share of pages already is skipped", async () => {
	await using crawl = startQueuedCrawl(
		{
			[`${OTHER}/`]: () => page("Other", "text"),
			"/moved": () => redirect(`${OTHER}/new`),
			[`${OTHER}/new`]: () => page("New", "One page too many"),
		},
		[`${OTHER}/`, `${SITE}/moved`],
		{ respectRobots: false, maxPagesPerDomain: 1, maxConcurrentRequests: 1 },
	);
	await crawl.finish();
	expect(crawl.results()).toMatchObject([
		{ outcome: "success" },
		{ outcome: "skip", reason: "Document destination domain budget exhausted: other.test" },
	]);
	expect(crawl.requests).toHaveLength(2);
});
