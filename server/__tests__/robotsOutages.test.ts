import { expect, test } from "bun:test";
import { redirect, SITE } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

const OTHER = "https://other.test";
const json = () => Response.json({ text: "A small document." });
const refuse = (status: number, retryAfter?: number) => () =>
	new Response("", {
		status,
		headers: retryAfter === undefined ? {} : { "retry-after": String(retryAfter) },
	});

// docs/configuration.md: 429 and 503 with a valid Retry-After delay further requests to the host.
test.serial.each([429, 503])(
	"Retry-After on a robots.txt answer with HTTP %i holds the pages back too",
	async (status) => {
		let answer = refuse(status, 30);
		await using crawl = startQueuedCrawl(
			{ "/robots.txt": () => answer(), "/a": json, "/private": json },
			[`${SITE}/a`, `${SITE}/private`],
			{ crawlDelay: 200 },
		);
		await crawl.advanceTo(29_999);
		expect(crawl.requests).toEqual([[0, "/robots.txt"]]);
		// Both wait for the same moment, so neither has to come first.
		const waiting = { retries: 0, availableAt: crawl.startedAt + 30_000 };
		const pending = crawl.pending().sort((a, b) => a.url.localeCompare(b.url));
		expect(pending).toMatchObject([
			{ url: `${SITE}/a`, ...waiting },
			{ url: `${SITE}/private`, ...waiting },
		]);
		answer = () => new Response("User-agent: *\nDisallow: /private");
		expect(await crawl.finish()).toMatchObject({
			status: "completed",
			counters: { successCount: 1, skippedCount: 1 },
		});
		expect(crawl.requests.slice(1)).toEqual([
			[30_000, "/robots.txt"],
			[30_000, "/a"],
		]);
	},
);

// docs/configuration.md: if robots.txt still fails after that delay, the crawl continues.
test.serial.each([2, 30, 3600])(
	"a robots.txt that always asks to come back in %i s delays the crawl once",
	async (retryAfter) => {
		const paths = Array.from({ length: 60 }, (_, n) => `/${n}`);
		await using crawl = startQueuedCrawl(
			{
				"/robots.txt": refuse(503, retryAfter),
				...Object.fromEntries(paths.map((path) => [path, json])),
			},
			[`${SITE}/0`, ...paths.slice(1).map((path) => `${SITE}${path}`)],
			{ crawlDelay: 1000, maxPages: 60 },
		);
		expect(await crawl.finish()).toMatchObject({
			status: "completed",
			counters: { successCount: 60 },
		});
		const lookups = crawl.requests.filter(([, path]) => path === "/robots.txt");
		expect(lookups.slice(0, 2).map(([at]) => at)).toEqual([0, retryAfter * 1000]);
		expect(crawl.requests.filter(([, path]) => path !== "/robots.txt")).toEqual(
			paths.map((path, n) => [(retryAfter + n) * 1000, path]),
		);
	},
);

test.serial("an outage of robots.txt does not open pages that its rules exclude", async () => {
	let rules = () => new Response("User-agent: *\nDisallow: /private");
	let busy: () => Response = refuse(503, 2400);
	await using crawl = startQueuedCrawl(
		{ "/robots.txt": () => rules(), "/busy": () => busy(), "/private": json },
		[`${SITE}/busy`, `${SITE}/private`],
		{ crawlDelay: 200, retryLimit: 1 },
	);
	await crawl.advanceTo(1000);
	rules = refuse(503, 60);
	busy = json;
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 1, skippedCount: 1 },
	});
	// Known rules decide what is excluded, and the deadline of the failed answer still counts.
	expect(crawl.requests).toEqual([
		[0, "/robots.txt"],
		[0, "/busy"],
		[2_400_000, "/robots.txt"],
		[2_460_000, "/robots.txt"],
		[2_460_000, "/busy"],
	]);
});

test.serial("a host closed by Retry-After is not asked for its robots.txt either", async () => {
	await using crawl = startQueuedCrawl(
		{
			"/robots.txt": refuse(500),
			"/busy": refuse(503, 60),
			"/new": json,
			[`${OTHER}/robots.txt`]: refuse(404),
			[`${OTHER}/moved`]: async () => {
				// By now the crawler has forgotten that the first robots.txt lookup failed.
				await Bun.sleep(8000);
				return redirect(`${SITE}/new`);
			},
		},
		[`${SITE}/busy`, `${OTHER}/moved`],
		{ crawlDelay: 200 },
	);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests.filter(([, url]) => !url.startsWith(OTHER))).toEqual([
		[0, "/robots.txt"],
		[0, "/busy"],
		[60_000, "/robots.txt"],
		[60_000, "/new"],
	]);
});

test.serial("a redirect follows the rules that a robots.txt has after its deadline", async () => {
	let answer = refuse(503, 30);
	await using crawl = startQueuedCrawl(
		{
			"/start": () => redirect(`${OTHER}/private`),
			[`${OTHER}/robots.txt`]: () => answer(),
			[`${OTHER}/private`]: json,
		},
		[`${SITE}/start`],
	);
	await crawl.advanceTo(1000);
	answer = () => new Response("User-agent: *\nDisallow: /private");
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 0, skippedCount: 1 },
	});
	expect(crawl.requests).toEqual([
		[0, "/start"],
		[0, `${OTHER}/robots.txt`],
		[30_000, `${OTHER}/robots.txt`],
	]);
});
