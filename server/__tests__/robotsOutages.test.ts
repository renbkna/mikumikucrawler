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
		expect(crawl.pending()).toMatchObject([
			{ url: `${SITE}/a`, retries: 0 },
			{ url: `${SITE}/private`, retries: 0 },
		]);
		for (const { availableAt } of crawl.pending()) {
			expect(availableAt).toBe(crawl.startedAt + 30_000);
		}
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

// README: "If rules are unavailable, the crawler logs why and continues."
test.serial("a robots.txt that always asks to come back later cannot stall the crawl", async () => {
	await using crawl = startQueuedCrawl(
		{ "/robots.txt": refuse(503, 30), "/a": json, "/b": json },
		[`${SITE}/a`, `${SITE}/b`],
		{ crawlDelay: 200 },
	);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 2 },
	});
	expect(crawl.requests).toEqual([
		[0, "/robots.txt"],
		[30_000, "/robots.txt"],
		[30_000, "/a"],
		[30_200, "/b"],
	]);
});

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
