import { expect, test } from "bun:test";
import { link, page, redirect, SITE, type SiteRoutes } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

const OTHER = "https://other.test";
const json = () => Response.json({ text: "A small document." });
const pages = (...paths: string[]): SiteRoutes => Object.fromEntries(paths.map((p) => [p, json]));
const robots = (rules: string, delayMs = 0) => ({
	"/robots.txt": async () => {
		if (delayMs > 0) await Bun.sleep(delayMs);
		return new Response(`User-agent: *\n${rules}`);
	},
});
const slashRedirects = (...paths: string[]): SiteRoutes =>
	Object.fromEntries(
		paths.flatMap((path) => [
			[path, () => redirect(`${path}/`, 301)],
			[`${path}/`, json],
		]),
	);
const noRetries = (count: number) =>
	Array.from({ length: count }, () => expect.objectContaining({ outcome: "success", retries: 0 }));

// README, "Page delay": the time between page requests to the same hostname.
test.serial(
	"pages that waited for robots.txt together still leave one page delay apart",
	async () => {
		await using crawl = startQueuedCrawl(
			{ ...pages("/a", "/b", "/c", "/d", "/e", "/f"), ...robots("Disallow: /private", 1000) },
			[`${SITE}/a`, `${SITE}/b`, `${SITE}/c`, `${SITE}/d`, `${SITE}/e`, `${SITE}/f`],
			{ crawlDelay: 200 },
		);
		expect(await crawl.finish()).toMatchObject({
			status: "completed",
			counters: { successCount: 6 },
		});
		expect(crawl.requests).toEqual([
			[0, "/robots.txt"],
			[1000, "/a"],
			[1200, "/b"],
			[1400, "/c"],
			[1600, "/d"],
			[1800, "/e"],
			[2000, "/f"],
		]);
	},
);

test.serial(
	"a redirect goes before pages that have not started, so none runs out of time",
	async () => {
		await using crawl = startQueuedCrawl(
			{ ...slashRedirects("/a", "/b", "/c", "/d", "/e"), ...robots("Crawl-delay: 60") },
			[`${SITE}/a`, `${SITE}/b`, `${SITE}/c`, `${SITE}/d`, `${SITE}/e`],
		);
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.requests.map(([at, path]) => [at / 60_000, path])).toEqual([
			[0, "/robots.txt"],
			...["/a", "/a/", "/b", "/b/", "/c", "/c/", "/d", "/d/", "/e", "/e/"].map((path, i) => [
				i,
				path,
			]),
		]);
		expect(crawl.results()).toEqual(noRetries(5));
	},
);

test.serial("a page starts early enough to be ready when its turn comes", async () => {
	const after = (ms: number, answer: () => Response) => async () => {
		await Bun.sleep(ms);
		return answer();
	};
	const noRules = () => new Response("", { status: 404 });
	// Every port has its own robots.txt but is the same hostname.
	const [first, second, third] = [1, 2, 3].map((port) => `http://site.test:808${port}`);
	await using crawl = startQueuedCrawl(
		{
			[`${first}/robots.txt`]: after(1000, noRules),
			[`${second}/robots.txt`]: after(500, noRules),
			[`${third}/robots.txt`]: after(500, noRules),
			[`${first}/`]: json,
			[`${second}/`]: after(60_000, json),
			[`${third}/`]: json,
			[`${OTHER}/robots.txt`]: noRules,
			// The crawl looks for work as this ends, while the second page stands in line.
			[`${OTHER}/`]: after(5700, json),
		},
		[`${first}/`, `${OTHER}/`, `${second}/`, `${third}/`],
		{ crawlDelay: 5000 },
	);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests.filter(([, url]) => url.startsWith("http://site.test"))).toEqual([
		[0, `${first}/robots.txt`],
		[1000, `${first}/`],
		[5000, `${second}/robots.txt`],
		[6000, `${second}/`],
		[10_500, `${third}/robots.txt`],
		[11_000, `${third}/`],
	]);
});

test.serial("a crawl delay above a minute counts as a minute, not as none", async () => {
	await using crawl = startQueuedCrawl(
		{ ...pages("/a", "/b", "/c"), ...robots("Crawl-delay: 120") },
		[`${SITE}/a`, `${SITE}/b`, `${SITE}/c`],
	);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests).toEqual([
		[0, "/robots.txt"],
		[0, "/a"],
		[60_000, "/b"],
		[120_000, "/c"],
	]);
});

test.serial("a slow host does not hold up the pages of another one", async () => {
	await using crawl = startQueuedCrawl(
		{
			...pages("/a", "/b", `${OTHER}/a`, `${OTHER}/b`),
			...robots("Crawl-delay: 60"),
			[`${OTHER}/robots.txt`]: () => new Response("", { status: 404 }),
		},
		[`${SITE}/a`, `${OTHER}/a`, `${OTHER}/b`, `${SITE}/b`],
		{ crawlDelay: 200 },
	);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(Object.fromEntries(crawl.requests.map(([at, url]) => [url, at]))).toMatchObject({
		"/a": 0,
		[`${OTHER}/a`]: 0,
		[`${OTHER}/b`]: 200,
		"/b": 60_000,
	});
});

test.serial("waiting for the site's crawl delay does not use up the time of a page", async () => {
	// Four turns of 60 s are longer than the 180 s a page may work.
	await using crawl = startQueuedCrawl(
		{
			"/1": () => redirect("/2"),
			"/2": () => redirect("/3"),
			"/3": () => redirect("/4"),
			"/4": () => redirect("/5"),
			"/5": json,
			...robots("Crawl-delay: 60"),
		},
		[`${SITE}/1`],
	);
	await crawl.finish();
	expect(crawl.requests.map(([, path]) => path)).toEqual([
		"/robots.txt",
		"/1",
		"/2",
		"/3",
		"/4",
		"/5",
	]);
	expect(crawl.results()).toEqual(noRetries(1));
});

// docs/configuration.md: a valid Retry-After delays further requests to that hostname.
test.serial(
	"a host closed by Retry-After gets no request from pages that were already started",
	async () => {
		const LIMITED = "http://site.test:8080/limited";
		await using crawl = startQueuedCrawl(
			{
				// Another port has its own robots.txt but is the same hostname.
				"http://site.test:8080/robots.txt": () => new Response("", { status: 404 }),
				[LIMITED]: () => new Response("", { status: 429, headers: { "retry-after": "120" } }),
				...pages("/a", "/b", `${OTHER}/1`, `${OTHER}/2`, `${OTHER}/3`),
				...robots("Disallow: /private", 1000),
				[`${OTHER}/robots.txt`]: () => new Response("", { status: 404 }),
			},
			[`${SITE}/a`, `${SITE}/b`, LIMITED, `${OTHER}/1`, `${OTHER}/2`, `${OTHER}/3`],
			{ crawlDelay: 200, maxConcurrentRequests: 3 },
		);
		await crawl.advanceTo(100_000);
		expect(crawl.requests.filter(([, url]) => !url.startsWith(OTHER))).toEqual([
			[0, "/robots.txt"],
			[400, "http://site.test:8080/robots.txt"],
			[400, LIMITED],
		]);
		// The pages went back to the queue as they were, and their jobs went on with the other site.
		expect(crawl.pending()).toEqual([
			expect.objectContaining({ url: `${SITE}/a`, retries: 0 }),
			expect.objectContaining({ url: `${SITE}/b`, retries: 0 }),
		]);
		expect(crawl.results()).toHaveLength(4);
		expect(crawl.messages.filter((message) => message.includes("Postponed"))).toEqual([
			"[Crawler] Postponed: site.test asked to wait 120s",
		]);

		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.requests.slice(-2)).toEqual([
			[120_400, "/a"],
			[180_400, "/b"],
		]);
	},
);

test.serial(
	"only the site that answered 429 is left alone, not the one that led there",
	async () => {
		await using crawl = startQueuedCrawl(
			{
				"/moved": () => redirect(`${OTHER}/busy`),
				[`${OTHER}/busy`]: () =>
					new Response("", { status: 429, headers: { "retry-after": "60" } }),
				...pages("/a", `${OTHER}/b`),
			},
			[`${SITE}/moved`, `${SITE}/a`, `${OTHER}/b`],
			{ respectRobots: false, crawlDelay: 200, maxConcurrentRequests: 1 },
		);
		await crawl.finish();
		expect(crawl.requests).toEqual([
			[0, "/moved"],
			[0, `${OTHER}/busy`],
			[200, "/a"],
			[60_000, `${OTHER}/b`],
		]);
	},
);

// docs/configuration.md: backoff can increase the page delay, and requests to one hostname leave
// in the order they became ready.
test.serial.each([
	["HTTP 403", 403, {}, [1400, 1800, 2200, 2600, 3000], []],
	["HTTP 503 without Retry-After", 503, {}, [2000, 3000, 4000, 5000, 6000], []],
	[
		"HTTP 429 with Retry-After: 2",
		429,
		{ "retry-after": "2" },
		[3000, 5000, 7000, 9000, 11_000],
		["[Crawler] Postponed: site.test asked to wait 2s"],
	],
])(
	"pages in line keep their place when the first one gets %s",
	async (_, status, headers, left, told) => {
		const [first, ...others] = ["/0", "/1", "/2", "/3", "/4", "/5"] as const;
		await using crawl = startQueuedCrawl(
			{
				[first]: () => new Response("", { status, headers }),
				...pages(...others),
				...robots("Disallow: /private", 1000),
			},
			[`${SITE}${first}`, ...others.map((path) => `${SITE}${path}`)],
			{ crawlDelay: 200 },
		);
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.requests).toEqual([
			[0, "/robots.txt"],
			[1000, first],
			...others.map((path, n): [number, string] => [left[n] ?? 0, path]),
		]);
		expect(crawl.messages.filter((message) => message.includes("Postponed"))).toEqual(told);
	},
);

test.serial(
	"pages far back in the line of a slow host leave their jobs to other hosts",
	async () => {
		const slow = ["/a", "/b", "/c", "/d", "/e"];
		const found = [`${OTHER}/1`, `${OTHER}/2`, `${OTHER}/3`];
		const takingASecond = (answer: () => Response) => async () => {
			await Bun.sleep(1000);
			return answer();
		};
		await using crawl = startQueuedCrawl(
			{
				...pages(...slow),
				// When the crawl hears of the delay, every job but one has a page of this host.
				...robots("Crawl-delay: 60", 900),
				[`${OTHER}/robots.txt`]: () => new Response("", { status: 404 }),
				[`${OTHER}/`]: takingASecond(() => page("Other", found.map((url) => link(url)).join(" "))),
				...Object.fromEntries(found.map((url) => [url, takingASecond(json)])),
			},
			[`${OTHER}/`, ...slow.map((path) => SITE + path)],
			{ crawlDelay: 200, maxConcurrentRequests: 5 },
		);
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.requests.filter(([, url]) => !url.endsWith("/robots.txt"))).toEqual([
			[0, `${OTHER}/`],
			[900, "/a"],
			[1000, `${OTHER}/1`],
			[1200, `${OTHER}/2`],
			[1400, `${OTHER}/3`],
			...slow.slice(1).map((path, n): [number, string] => [60_900 + n * 60_000, path]),
		]);
		expect(crawl.results()).toEqual(noRetries(9));
	},
);

test.serial(
	"pages of several sites that redirect to one site arrive there one by one",
	async () => {
		const sources = ["https://one.test/", "https://two.test/", "https://three.test/"] as const;
		await using crawl = startQueuedCrawl(
			{
				...Object.fromEntries(sources.map((url, n) => [url, () => redirect(`${SITE}/${n}`)])),
				...pages("/0", "/1", "/2"),
			},
			sources,
			{ respectRobots: false, crawlDelay: 200 },
		);
		expect(await crawl.finish()).toMatchObject({ counters: { successCount: 3 } });
		expect(crawl.requests).toEqual([
			...sources.map((url): [number, string] => [0, url]),
			[0, "/0"],
			[200, "/1"],
			[400, "/2"],
		]);
	},
);

test.serial(
	"a page that redirects to a host closed for long is tried again when it opens",
	async () => {
		await using crawl = startQueuedCrawl(
			{
				"/busy": () => new Response("", { status: 503, headers: { "retry-after": "600" } }),
				[`${OTHER}/moved`]: () => redirect(`${SITE}/new`),
				"/new": json,
			},
			[`${SITE}/busy`, `${OTHER}/moved`],
			{ respectRobots: false, crawlDelay: 200 },
		);
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.requests).toEqual([
			[0, "/busy"],
			[0, `${OTHER}/moved`],
			[600_000, `${OTHER}/moved`],
			[600_000, "/new"],
		]);
		expect(crawl.results().find(({ url }) => url === `${OTHER}/moved`)).toMatchObject({
			outcome: "success",
			retries: 0,
			effectiveUrl: `${SITE}/new`,
		});
	},
);

test.serial("a pause does not wait for a slow host and keeps the page in the queue", async () => {
	await using crawl = startQueuedCrawl({ ...slashRedirects("/a"), ...robots("Crawl-delay: 60") }, [
		`${SITE}/a`,
	]);
	await crawl.advanceTo(1000);
	expect(crawl.requests.map(([, path]) => path)).toEqual(["/robots.txt", "/a"]);
	await crawl.manager.stop(crawl.id, "pause");
	expect(crawl.elapsed()).toBe(1000);
	expect(crawl.manager.get(crawl.id)?.status).toBe("paused");
	expect(crawl.pending()).toEqual([expect.objectContaining({ url: `${SITE}/a`, retries: 0 })]);

	crawl.manager.resume(crawl.id);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 1 },
	});
	expect(crawl.requests.slice(2)).toEqual([
		[60_000, "/a"],
		[120_000, "/a/"],
	]);
});
