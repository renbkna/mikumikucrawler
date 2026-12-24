import { expect, setDefaultTimeout, test } from "bun:test";
import {
	crawlOptions,
	link,
	page,
	type SiteRoutes,
	settled,
	startScenario,
	storedPaths,
} from "./crawlFixture.js";

// "Max pages per domain" counts a page for the site that its saved text came from.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const FILES = "https://files.test";

/** Its text appears once the download that it starts on another site was asked for. */
function downloadPage(links: string): SiteRoutes & { "/": () => Response } {
	const asked = Promise.withResolvers<void>();
	return {
		"/": () =>
			new Response(
				`<!doctype html><title>Download</title>${links}<main></main><script>
					addEventListener("load", async () => {
						location.href = "${FILES}/setup.zip";
						await fetch("/asked");
						document.querySelector("main").textContent = "Your download starts now.";
					});
				</script>`,
				{ headers: { "content-type": "text/html" } },
			),
		"/asked": async () => {
			await asked.promise;
			return new Response();
		},
		[`${FILES}/setup.zip`]: () => {
			asked.resolve();
			return new Response("PK", { headers: { "content-type": "application/zip" } });
		},
	};
}

async function crawl(routes: SiteRoutes, maxPagesPerDomain: number) {
	await using scenario = startScenario(routes);
	const id = crypto.randomUUID();
	scenario.manager.create(
		id,
		crawlOptions({
			dynamic: true,
			respectRobots: false,
			followExternalLinks: true,
			crawlDepth: 3,
			maxPagesPerDomain,
			maxConcurrentRequests: 1,
		}),
	);
	await settled(scenario.storage, id, "completed", 25_000);
	return storedPaths(scenario.storage, id);
}

test("a page that starts a download elsewhere still counts for its own site", async () => {
	const paths = await crawl(
		{
			...downloadPage(link("/news")),
			"/news": () => page("News", link("/archive")),
			"/archive": () => page("Archive", "One page too many"),
		},
		2,
	);
	expect(paths).toEqual(["/", "/news"]);
});

test("a download uses up no page of the site that it comes from", async () => {
	const paths = await crawl(
		{
			...downloadPage(link(`${FILES}/manual`)),
			[`${FILES}/manual`]: () => page("Manual", "How to install it"),
		},
		1,
	);
	expect(paths).toEqual(["/", "/manual"]);
});
