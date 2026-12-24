import { expect, test } from "bun:test";
import { link, page, redirect, SITE, type SiteRoutes } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

const BUSY = "https://busy.test";
const DAY = 86_400_000;

const closed = (seconds: number) =>
	new Response("", { status: 503, headers: { "retry-after": `${seconds}` } });

/** Asks for time once, and answers with "not found" from then on. */
function closedOnce(seconds: number): () => Response {
	let asked = false;
	return () => {
		if (asked) return new Response("", { status: 404 });
		asked = true;
		return closed(seconds);
	};
}

const closedForADay = () => closedOnce(86_400);

const toldToWait = ({ messages }: { messages: string[] }) =>
	messages.filter((message) => message.includes("asked to wait"));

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
	await crawl.advanceTo(5000);
	expect(toldToWait(crawl)).toEqual(["[Crawler] Postponed: busy.test asked to wait 86400s"]);

	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(toldToWait(crawl)).toHaveLength(1);
	const pages = crawl.requests.filter(([, url]) => /busy\.test\/[12]$/.test(url));
	expect(pages.map(([at]) => at >= DAY)).toEqual([true, true]);
});

test.serial.each([
	["the same two minutes", 120],
	["a second, one after the other", 1],
])("pages in flight that are all asked to wait %s are one message", async (_, seconds) => {
	const pages = Array.from({ length: 5 }, (_, n) => `${BUSY}/${n}`);
	const answers = pages.map((url): [string, SiteRoutes[string]] => {
		const answer = closedOnce(seconds);
		// All pages are on their way before the first answer comes.
		return [url, () => Bun.sleep(2000).then(answer)];
	});
	await using crawl = startQueuedCrawl(
		Object.fromEntries(answers),
		pages as [string, ...string[]],
		{ respectRobots: false, retryLimit: 1, crawlDelay: 200 },
	);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests).toHaveLength(10);
	expect(toldToWait(crawl)).toEqual([`[Crawler] Postponed: busy.test asked to wait ${seconds}s`]);
});

test.serial("a wait that is over before a page needs the site is no message", async () => {
	const SLOW = "https://slow.test";
	await using crawl = startQueuedCrawl(
		{
			"/": () => page("Home", `${link(`${BUSY}/1`)} ${link(`${SLOW}/1`)}`),
			[`${BUSY}/robots.txt`]: closedOnce(1),
			// The rules for both links are looked up together, so this one holds up the other.
			[`${SLOW}/robots.txt`]: () => Bun.sleep(4500).then(() => new Response("", { status: 404 })),
			[`${BUSY}/1`]: () => page("1", "text"),
		},
		[`${SITE}/`],
	);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests).toContainEqual([4500, `${BUSY}/1`]);
	expect(toldToWait(crawl)).toEqual([]);
});

test.serial("a page that redirects to a closed site and waits there says so at once", async () => {
	await using crawl = startQueuedCrawl(
		{
			"/": () => redirect(`${BUSY}/1`),
			[`${BUSY}/robots.txt`]: closedOnce(30),
			[`${BUSY}/1`]: () => page("1", "text"),
		},
		[`${SITE}/`],
	);
	await crawl.advanceTo(1000);
	expect(toldToWait(crawl)).toEqual(["[Crawler] Postponed: busy.test asked to wait 30s"]);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	// The redirect was not asked for again.
	expect(crawl.requests.filter(([, url]) => !url.endsWith("/robots.txt"))).toEqual([
		[0, "/"],
		[30_000, `${BUSY}/1`],
	]);
	expect(toldToWait(crawl)).toHaveLength(1);
});

test.serial("a site that no page waits for is no message, not even after Resume", async () => {
	const lastTry = () => Bun.sleep(6000).then(() => closed(86_400));
	await using crawl = startQueuedCrawl(
		{
			// The second page is still on its way when the answer to the first closes the site.
			[`${BUSY}/1`]: lastTry,
			[`${BUSY}/2`]: lastTry,
			...Object.fromEntries(
				["/1", "/2", "/3", "/4"].map((path) => [path, () => page(path, "text")]),
			),
		},
		[`${BUSY}/1`, `${BUSY}/2`, ...["/1", "/2", "/3", "/4"].map((path) => SITE + path)],
		{ respectRobots: false, retryLimit: 0, crawlDelay: 5000 },
	);
	await crawl.advanceTo(12_000);
	await crawl.manager.stop(crawl.id);
	expect(crawl.manager.get(crawl.id)?.status).toBe("paused");
	expect(crawl.pending().map(({ url }) => url)).toEqual([`${SITE}/4`]);
	crawl.manager.resume(crawl.id);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.elapsed()).toBeLessThan(DAY);
	expect(toldToWait(crawl)).toEqual([]);
});

// docs/configuration.md: this delay also holds after a pause.
test.serial.each<[string, SiteRoutes, readonly [string, ...string[]]]>([
	[
		"another page of the site waits",
		{ [`${BUSY}/busy`]: closedForADay() },
		[`${BUSY}/busy`, `${BUSY}/1`],
	],
	["only the refused page waits", { [`${BUSY}/1`]: closedForADay() }, [`${BUSY}/1`]],
	[
		"only a page waits that redirects there",
		{ "/moved": () => redirect(`${BUSY}/1`), [`${BUSY}/1`]: closedForADay() },
		[`${SITE}/moved`],
	],
])(
	"a closed site stays closed after a pause, and Resume says how long when %s",
	async (_, routes, urls) => {
		await using crawl = startQueuedCrawl(
			{ [`${BUSY}/1`]: () => page("1", "text"), ...routes },
			urls,
			{ respectRobots: false, retryLimit: 1 },
		);
		await crawl.advanceTo(1000);
		await crawl.manager.stop(crawl.id);
		expect(crawl.manager.get(crawl.id)?.status).toBe("paused");
		crawl.manager.resume(crawl.id);
		await crawl.advanceTo(2000);
		expect(toldToWait(crawl)).toEqual([
			"[Crawler] Postponed: busy.test asked to wait 86400s",
			"[Crawler] Postponed: busy.test asked to wait 86399s",
		]);
		const requestsBefore = crawl.requests.length;
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.requests[requestsBefore]?.[0]).toBe(DAY);
		expect(crawl.requests.at(-1)?.[1]).toStartWith(BUSY);
	},
);
