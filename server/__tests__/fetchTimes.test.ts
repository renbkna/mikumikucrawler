import { expect, test } from "bun:test";
import { TIMEOUT_CONSTANTS } from "../constants.js";
import { redirect, SITE, silentRoute } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

const OTHER = "https://other.test";
const after = (ms: number, answer: () => Response) => async () => {
	await Bun.sleep(ms);
	return answer();
};
const json = () => Response.json({ text: "A small document." });

// docs/usage.md: the fetch time of a page leaves out the crawler's own waits.
test.serial(
	"a redirect's fetch time leaves out the crawl delay and the rules in between",
	async () => {
		await using crawl = startQueuedCrawl(
			{
				"/robots.txt": () => new Response("User-agent: *\nCrawl-delay: 30"),
				"/a": after(40, () => redirect("/b")),
				"/b": after(50, () => redirect(`${OTHER}/c`)),
				[`${OTHER}/robots.txt`]: after(3000, () => new Response("", { status: 404 })),
				[`${OTHER}/c`]: after(60, json),
			},
			[`${SITE}/a`],
		);
		await crawl.finish();
		expect(crawl.requests).toEqual([
			[0, "/robots.txt"],
			[0, "/a"],
			[30_000, "/b"],
			[30_050, `${OTHER}/robots.txt`],
			[33_050, `${OTHER}/c`],
		]);
		expect(crawl.results()).toMatchObject([{ outcome: "success", responseMs: 40 + 50 + 60 }]);
	},
);

test.serial("the fetch time of a skipped page leaves out how long its rules took", async () => {
	await using crawl = startQueuedCrawl(
		{
			"/robots.txt": () => new Response("", { status: 404 }),
			"/a": after(40, () => redirect(`${OTHER}/private`)),
			[`${OTHER}/robots.txt`]: after(3000, () => new Response("User-agent: *\nDisallow: /")),
		},
		[`${SITE}/a`],
	);
	await crawl.finish();
	expect(crawl.elapsed()).toBe(3040);
	expect(crawl.results()).toMatchObject([{ outcome: "skip", responseMs: 40 }]);
});

test.serial("pages that stand in line for their site take no longer than their site", async () => {
	const paths = ["/1", "/2", "/3", "/4", "/5", "/6"];
	await using crawl = startQueuedCrawl(
		{
			"/robots.txt": after(3000, () => new Response("", { status: 404 })),
			...Object.fromEntries(paths.map((path) => [path, after(50, json)])),
		},
		[`${SITE}/1`, ...paths.slice(1).map((path) => SITE + path)],
		{ crawlDelay: 1000 },
	);
	await crawl.finish();
	expect(crawl.results().map(({ responseMs }) => responseMs)).toEqual(paths.map(() => 50));
});

test.serial(
	"the fetch time of a page without an answer is how long the crawler tried",
	async () => {
		const { route } = silentRoute();
		await using crawl = startQueuedCrawl(
			{
				"/robots.txt": () => new Response("User-agent: *\nCrawl-delay: 20"),
				"/a": () => redirect("/silent"),
				"/silent": route,
			},
			[`${SITE}/a`],
		);
		await crawl.finish();
		expect(crawl.requests.at(-1)).toEqual([20_000, "/silent"]);
		expect(crawl.results()).toMatchObject([
			{ outcome: "failure", responseMs: TIMEOUT_CONSTANTS.DOCUMENT_FETCH },
		]);
	},
);
