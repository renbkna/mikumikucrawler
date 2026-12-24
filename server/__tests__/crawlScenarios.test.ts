import { expect, test } from "bun:test";
import { link, page, redirect, SITE, storedPaths } from "./crawlFixture.js";
import { startCrawl } from "./virtualCrawl.js";

const requestedPaths = ({ requests }: Pick<ReturnType<typeof startCrawl>, "requests">) =>
	requests.map(([, path]) => path);

test.serial(
	"only the live document controls discovery, indexing, media and searchable word boundaries",
	async () => {
		const html = `<head><template><title>Wrong</title><meta name="robots" content="none"><meta name="description" content="Wrong"><base href="https://unused.example/"></template><title>Fruit</title></head>
 <body><template><img src="/dummy"><a href="/unused">Ignored</a></template><img src="/real">
 <main><h1>Introduction</h1><p>Or<em>anges</em> are delicious</p><p>Pears are sweet<br>Today</p></main><a href="/next">Next</a></body>`;
		const childHtml = "<title>Next</title><p>Child of the first page</p>";
		await using crawl = startCrawl(
			{
				"/": () =>
					new Response(html, {
						headers: {
							"content-type": "text/html",
							"x-robots-tag": "max-image-preview:none, googlebot: noindex, nofollow",
						},
					}),
				"/next": () => new Response(childHtml, { headers: { "content-type": "text/html" } }),
			},
			{ respectRobots: false, countMedia: true, contentOnly: true },
		);
		expect(await crawl.finish()).toMatchObject({
			status: "completed",
			counters: {
				successCount: 2,
				mediaFiles: 1,
				linksFound: 1,
				totalDataKb: (html.length + childHtml.length) / 1024,
			},
		});
		expect(requestedPaths(crawl)).toEqual(["/", "/next"]);
		const { pages, search } = crawl.storage.repos;
		const exported = [...pages.iterateForExport(crawl.id)];
		expect(exported.find(({ url }) => url === `${SITE}/`)).toMatchObject({
			title: "Fruit",
			description: "",
			content: "Introduction Oranges are delicious Pears are sweet Today",
		});
		const { pages: saved } = pages.listSnapshot(crawl.id);
		expect(saved.find(({ title }) => title === "Fruit")?.details.wordCount).toBe(8);
		expect(search.search(crawl.id, "oranges pears", 10).count).toBe(1);
	},
);

test.serial("a tiny navigation hub leads to eligible destinations and is not saved", async () => {
	const hub = [
		link("/docs#top"),
		link("/docs"),
		link("/old"),
		link("/private"),
		link("/ads", "nofollow"),
		link("https://other.example/"),
	];
	await using crawl = startCrawl({
		"/robots.txt": () => new Response("User-agent: *\nDisallow: /private"),
		"/": () =>
			new Response(`<nav>${hub.join("")}</nav>`, { headers: { "content-type": "text/html" } }),
		"/docs": () => page("Docs", link("/")),
		"/old": () => redirect("/new/", 301),
		"/new/": () => page("New", link("child")),
		"/new/child": () => page("Child", "Hello"),
	});
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 3, skippedCount: 1, failureCount: 0, linksFound: 7 },
	});
	expect(requestedPaths(crawl)).toEqual([
		"/robots.txt",
		"/",
		"/docs",
		"/old",
		"/new/",
		"/new/child",
	]);
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(["/docs", "/new/child", "/old"]);
});

test.serial("a full crawl applies link, robots, redirect, and indexing policy", async () => {
	const paths = ["/a", "/b", "/old", "/private", "/noindex", "/missing", "/app.js"];
	await using crawl = startCrawl({
		"/robots.txt": () => new Response("User-agent: *\nDisallow: /private\n"),
		"/": () =>
			page("Home", [link("/sponsored", "nofollow"), ...paths.map((path) => link(path))].join(" ")),
		"/a": () => page("Page A", link("/")),
		"/b": () => page("Page B", link("/a")),
		"/old": () => redirect("/c", 301),
		"/c": () => page("Page C", "redirect destination"),
		"/private": () => page("Private", "must not be fetched"),
		"/sponsored": () => page("Sponsored", "must not be followed"),
		"/noindex": () => page("Hidden", link("/d"), '<meta name="robots" content="noindex">'),
		"/d": () => page("Page D", "reached through a noindex page"),
		"/missing": () => new Response("gone", { status: 404 }),
	});
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { pagesScanned: 7, successCount: 5, failureCount: 1, skippedCount: 1 },
	});

	// A redirected page is saved under the URL that was queued, and read at its destination. The
	// links of a page that must not be indexed are still followed.
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(["/", "/a", "/b", "/d", "/old"]);
	expect(requestedPaths(crawl)).toEqual([
		"/robots.txt",
		"/",
		"/a",
		"/b",
		"/old",
		"/c",
		"/noindex",
		"/missing",
		"/d",
	]);
	expect(crawl.messages.filter((message) => message.startsWith("[HTTP]"))).toEqual(
		["/", "/a", "/b", "/old", "/noindex", "/missing", "/d"].map((path) => `[HTTP] ${SITE}${path}`),
	);
	const results = crawl.results();
	expect(results).toHaveLength(7);
	for (const expected of [
		{
			url: `${SITE}/missing`,
			outcome: "failure",
			statusCode: 404,
			parentUrl: `${SITE}/`,
			depth: 1,
		},
		{ url: `${SITE}/old`, effectiveUrl: `${SITE}/c`, redirectUrl: `${SITE}/c`, statusCode: 200 },
		{ url: `${SITE}/noindex`, outcome: "skip", reason: "Page requested noindex" },
		{ url: `${SITE}/d`, outcome: "success", depth: 2, parentUrl: `${SITE}/noindex` },
	])
		expect(results.find(({ url }) => url === expected.url)).toMatchObject(expected);
	expect(crawl.pending()).toEqual([]);
});
