import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { CrawlOptions } from "../../shared/contracts/index.js";
import {
	crawlOptions,
	ended,
	link,
	page,
	redirect,
	type SiteRoutes,
	startScenario,
} from "./crawlFixture.js";

// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

async function crawl(routes: SiteRoutes, overrides: Partial<CrawlOptions>) {
	await using scenario = startScenario(routes);
	const id = crypto.randomUUID();
	const options = { respectRobots: false, retryLimit: 3, ...overrides };
	scenario.manager.create(id, crawlOptions(options));
	const run = await ended(scenario, id);
	expect(run).toMatchObject({ status: "completed" });
	const results = scenario.storage.repos.crawlItems.listResults(id);
	return { results, requested: scenario.requested };
}

/** The home page and as many redirects, each to a site of its own, whose turn comes at once. */
function redirectsAcrossSites(count: number) {
	const sites = Array.from({ length: count }, (_, index) => `https://site${index + 1}.test/`);
	const routes: SiteRoutes = { "/": () => redirect(sites[0] ?? "") };
	for (const [index, site] of sites.entries()) {
		const next = sites[index + 1];
		routes[site] = () => (next ? redirect(next) : page("Arrived", "At last"));
	}
	return { sites, routes };
}

// Whether a page is rendered or not, what its site answers with is the same.
describe.each([
	["without rendering", false],
	["with rendering", true],
])("%s", (_, dynamic) => {
	const failure = {
		outcome: "failure",
		reason: "Too many redirects",
		statusCode: null,
		effectiveUrl: null,
	};

	test("a page that redirects in a circle fails at once", async () => {
		const { results, requested } = await crawl(
			{ "/": () => redirect("/b"), "/b": () => redirect("/") },
			{ dynamic },
		);
		expect(requested).toEqual(["/", "/b"]);
		expect(results).toMatchObject([{ ...failure, redirectUrl: "https://site.test/" }]);
	});

	test("a page is read after ten redirects and fails after more", async () => {
		const options = { dynamic, followExternalLinks: true, crawlDepth: 1 };

		const ten = redirectsAcrossSites(10);
		const read = await crawl(ten.routes, options);
		expect(read.requested).toEqual(["/", ...ten.sites]);
		expect(read.results).toMatchObject([{ outcome: "success", effectiveUrl: ten.sites.at(-1) }]);

		const eleven = redirectsAcrossSites(11);
		const refused = await crawl(eleven.routes, options);
		expect(refused.requested).toEqual(["/", ...eleven.sites.slice(0, 10)]);
		expect(refused.results).toMatchObject([{ ...failure, redirectUrl: eleven.sites.at(-1) }]);
	});

	test("a page that redirects in a circle holds up no other page of its site", async () => {
		const healthy = ["/a", "/b", "/c"];
		const { results, requested } = await crawl(
			{
				"/": () => page("Home", ["/loop", ...healthy].map((path) => link(path)).join(" ")),
				"/loop": () => redirect("/again"),
				"/again": () => redirect("/loop"),
				...Object.fromEntries(healthy.map((path) => [path, () => page(path, "text")])),
			},
			{ dynamic, maxConcurrentRequests: 5 },
		);
		expect(requested.toSorted()).toEqual(["/", "/a", "/again", "/b", "/c", "/loop"]);
		expect(results.filter(({ outcome }) => outcome === "success")).toHaveLength(4);
		expect(results).toContainEqual(expect.objectContaining(failure));
	});
});

// docs/configuration.md: a page that is open and tries to go where the crawl may not is saved as it
// was.
test("a page that is open and then goes in circles is saved", async () => {
	const wentOn = Promise.withResolvers<void>();
	const { results, requested } = await crawl(
		{
			// Its text appears once the site has answered with both redirects.
			"/": () =>
				new Response(
					`<!doctype html><title>Open</title><main></main><script>
						addEventListener("load", async () => {
							location.href = "/loop";
							await fetch("/went-on");
							document.querySelector("main").textContent = "Still here.";
						});
					</script>`,
					{ headers: { "content-type": "text/html" } },
				),
			"/loop": () => redirect("/again"),
			"/again": () => {
				wentOn.resolve();
				return redirect("/loop");
			},
			"/went-on": async () => {
				await wentOn.promise;
				return new Response();
			},
		},
		{ dynamic: true, maxPages: 1 },
	);
	expect(requested.toSorted()).toEqual(["/", "/again", "/loop", "/went-on"]);
	expect(results).toMatchObject([
		{ outcome: "success", statusCode: 200, effectiveUrl: "https://site.test/" },
	]);
});
