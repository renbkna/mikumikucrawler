import { expect, test } from "bun:test";
import { link, page, redirect, SITE, type SiteRoutes } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

const BUSY = "https://busy.test";
const DAY = 86_400_000;

/** Answers with a Retry-After of a day, but only the first time. */
function closedForADay(): () => Response {
	let asked = false;
	return () => {
		if (asked) return new Response("", { status: 404 });
		asked = true;
		return new Response("", { status: 503, headers: { "retry-after": "86400" } });
	};
}

// docs/configuration.md: 429 and 503 with a valid Retry-After delay further requests to that
// hostname, also when robots.txt gets such a response. Nothing else explains the long wait.
test.serial.each<[string, SiteRoutes, readonly [string, ...string[]]]>([
	[
		"the robots.txt of a linked site",
		{
			"/": () => page("Home", `${link(`${BUSY}/1`)} ${link(`${BUSY}/2`)}`),
			[`${BUSY}/robots.txt`]: closedForADay(),
		},
		[`${SITE}/`],
	],
	[
		"the robots.txt of the page's own site",
		{ [`${BUSY}/robots.txt`]: closedForADay() },
		[`${BUSY}/1`, `${BUSY}/2`],
	],
	[
		"the robots.txt of a site that pages redirect to",
		{
			"/1": () => redirect(`${BUSY}/1`),
			"/2": () => redirect(`${BUSY}/2`),
			[`${BUSY}/robots.txt`]: closedForADay(),
		},
		[`${SITE}/1`, `${SITE}/2`],
	],
	["a page", { [`${BUSY}/busy`]: closedForADay() }, [`${BUSY}/busy`, `${BUSY}/1`, `${BUSY}/2`]],
])("a site that asks to wait is told once when %s says so", async (_, routes, urls) => {
	await using crawl = startQueuedCrawl(
		{ ...routes, [`${BUSY}/1`]: () => page("1", "text"), [`${BUSY}/2`]: () => page("2", "text") },
		urls,
	);
	const told = () => crawl.messages.filter((message) => message.includes("asked to wait"));
	await crawl.advanceTo(5000);
	expect(told()).toEqual(["[Crawler] Postponed: busy.test asked to wait 86400s"]);

	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(told()).toHaveLength(1);
	const pages = crawl.requests.filter(([, url]) => /busy\.test\/[12]$/.test(url));
	expect(pages.map(([at]) => at >= DAY)).toEqual([true, true]);
});

// docs/configuration.md: this delay also holds after a pause.
test.serial("a closed site stays closed after a pause, and Resume says how long", async () => {
	await using crawl = startQueuedCrawl(
		{ [`${BUSY}/busy`]: closedForADay(), [`${BUSY}/1`]: () => page("1", "text") },
		[`${BUSY}/busy`, `${BUSY}/1`],
		{ respectRobots: false },
	);
	await crawl.advanceTo(1000);
	await crawl.manager.stop(crawl.id);
	expect(crawl.manager.get(crawl.id)?.status).toBe("paused");
	crawl.manager.resume(crawl.id);
	await crawl.advanceTo(2000);
	expect(crawl.messages.filter((message) => message.includes("asked to wait"))).toEqual([
		"[Crawler] Postponed: busy.test asked to wait 86400s",
		"[Crawler] Postponed: busy.test asked to wait 86399s",
	]);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests).toEqual([
		[0, `${BUSY}/busy`],
		[DAY, `${BUSY}/1`],
	]);
});
