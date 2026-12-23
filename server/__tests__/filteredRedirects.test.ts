import { expect, test } from "bun:test";
import { redirect, SITE } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

const json = () => Response.json({ text: "A small document." });
// More pages in a row than the crawl accepts as failures before it gives the site up.
const entries = Array.from({ length: 21 }, (_, n) => `/wish/${n}`);

/** 21 pages that redirect to `target`, and behind them one that has something to say. */
function leadingTo(target: string) {
	return {
		routes: {
			...Object.fromEntries(entries.map((path) => [path, () => redirect(target)])),
			[target]: json,
			"/article": json,
		},
		queued: [
			`${SITE}${entries[0]}`,
			...entries.slice(1).map((path) => `${SITE}${path}`),
			`${SITE}/article`,
		] as [string, ...string[]],
	};
}

// README: robots.txt and external links are filters the user chose, as for a direct link.
test.serial.each([
	["a page that robots.txt excludes", "/login", {}, "disallowed by robots.txt"],
	[
		"another site while external links are off",
		"https://shop.test/",
		{ followExternalLinks: false },
		"requires external links enabled",
	],
] as const)(
	"many redirects to %s are skipped, and the crawl goes on",
	async (_, target, overrides, reason) => {
		const { routes, queued } = leadingTo(target);
		await using crawl = startQueuedCrawl(
			{ ...routes, "/robots.txt": () => new Response("User-agent: *\nDisallow: /login") },
			queued,
			{ crawlDelay: 200, ...overrides },
		);
		expect(await crawl.finish()).toMatchObject({
			status: "completed",
			stopReason: null,
			counters: { successCount: 1, failureCount: 0, skippedCount: entries.length },
		});
		const requested = crawl.requests.map(([, key]) => key);
		expect(requested).toContain("/article");
		expect(requested).not.toContain(target);
		const wish = crawl.results().find(({ url }) => url === `${SITE}/wish/0`);
		expect(wish).toMatchObject({
			outcome: "skip",
			reason: expect.stringContaining(reason),
			redirectUrl: new URL(target, SITE).href,
		});
	},
);
