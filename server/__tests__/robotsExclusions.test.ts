import { expect, test } from "bun:test";
import { link, page, SITE, type SiteRoutes } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

/** Crawls a home page that links to `paths` and returns the requests besides those two. */
async function requestedLinks(rules: string[], paths: string[]) {
	const routes: SiteRoutes = {
		"/robots.txt": () => new Response(["User-agent: *", ...rules].join("\n")),
		"/": () => page("Home", paths.map((path) => link(path)).join(" ")),
	};
	for (const path of paths) {
		// The fixture finds a route by URL.search, which hides an empty query.
		routes[path.replace(/\?$/, "")] = () => page(path, "");
	}
	await using crawl = startQueuedCrawl(routes, [`${SITE}/`]);
	expect((await crawl.finish())?.status).toBe("completed");
	const requested = crawl.requests.map(([, key]) => key);
	return requested.filter((key) => key !== "/robots.txt" && key !== "/").sort();
}

// README: Respect robots.txt checks exclusions. RFC 9309 says what one covers.
test.serial("a link with an empty query is a link with a query to robots.txt", async () => {
	expect(await requestedLinks(["Disallow: /*?"], ["/list?", "/list?a=1", "/open"])).toEqual([
		"/open",
	]);
});

test.serial.each([
	["/path/file-with-a-%2A.html", "/path/file-with-a-*.html", "/path/file-with-a-b.html"],
	["/path/foo-%24", "/path/foo-$", "/path/foo-b"],
	["/go?to=https://foo.bar", "/go?to=https%3A%2F%2Ffoo.bar", "/go?to=/home"],
])("a rule for %s excludes %s", async (rule, path, other) => {
	expect(await requestedLinks([`Disallow: ${rule}`], [path, other])).toEqual([other]);
});

// RFC 9309, 2.5: a crawler may stop reading after 500 KiB, but has to apply what it read.
test.serial("a robots.txt of 600 KB is not a licence to visit everything", async () => {
	const comment = `# ${"-".repeat(600_000)}`;
	expect(await requestedLinks(["Disallow: /private", comment], ["/private", "/open"])).toEqual([
		"/open",
	]);
});
