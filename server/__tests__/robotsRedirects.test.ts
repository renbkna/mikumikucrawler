import { expect, test } from "bun:test";
import { link, page, redirect, SITE } from "./crawlFixture.js";
import { startCrawl, startQueuedCrawl } from "./virtualCrawl.js";

const OTHER = "https://other.test";
const PRIVATE = "http://10.0.0.1/robots.txt";

// README, "Respect robots.txt": if rules are unavailable, the crawler logs why and continues.
test.serial.each([
	["a private address", PRIVATE, "Private or reserved IP address: 10.0.0.1"],
	["another protocol", "ftp://site.test/robots.txt", "Only HTTP and HTTPS URLs are supported"],
	["a URL that is too long", `/${"r".repeat(2100)}`, "URL exceeds maximum length"],
])("a site whose robots.txt redirects to %s is crawled without rules", async (_, target, why) => {
	await using crawl = startCrawl(
		{
			"/robots.txt": () => redirect(target),
			"/": () => page("Home", `${link(`${OTHER}/`)} ${link(`${OTHER}/more`)}`),
			[`${OTHER}/robots.txt`]: () => redirect(target),
			[`${OTHER}/`]: () => page("Other", "text"),
			// A redirect asks for the rules of its destination by another way than a link.
			[`${OTHER}/more`]: () => redirect(`${SITE}/moved`),
			"/moved": () => page("Moved", "text"),
		},
		{ followExternalLinks: true },
	);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 3, failureCount: 0, skippedCount: 0 },
	});
	const told = crawl.messages.filter((message) => message.startsWith("[Robots] Continuing"));
	expect(told).toHaveLength(4);
	for (const message of told) expect(message).toContain(`: ${why}`);
	// The redirect itself is refused all the same.
	const asked = new Set(crawl.requests.map(([, url]) => url));
	expect([...asked].toSorted()).toEqual([
		"/",
		"/moved",
		"/robots.txt",
		`${OTHER}/`,
		`${OTHER}/more`,
		`${OTHER}/robots.txt`,
	]);
});

test.serial(
	"a robots.txt that moved to a private address does not open what it excluded",
	async () => {
		let rules = () => new Response("User-agent: *\nDisallow: /private");
		await using crawl = startQueuedCrawl(
			{
				"/robots.txt": () => rules(),
				"/slow": () => new Response("", { status: 503, headers: { "retry-after": "7200" } }),
				"/private": () => page("Private", "text"),
			},
			[`${SITE}/slow`, `${SITE}/private`],
		);
		await crawl.advanceTo(1000);
		rules = () => redirect(PRIVATE);
		expect(await crawl.finish()).toMatchObject({ counters: { skippedCount: 1 } });
		expect(crawl.requests).toEqual([
			[0, "/robots.txt"],
			[0, "/slow"],
			[7_200_000, "/robots.txt"],
		]);
	},
);
