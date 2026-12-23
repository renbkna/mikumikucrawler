import { expect, setDefaultTimeout, test } from "bun:test";
import type { CrawlOptions, CrawlResult } from "../../shared/contracts/index.js";
import { config } from "../config/env.js";
import {
	crawlOptions,
	page,
	redirect,
	type SiteRoutes,
	settled,
	startScenario,
} from "./crawlFixture.js";

// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const OTHER = "https://other.test";

/** A page whose text exists only once its script ran, so a static fetch cannot pass for it. */
const scripted = (text: string) =>
	page(
		"Scripted",
		`<script>document.querySelector("h1").textContent = "${text}".toUpperCase()</script>`,
	);

async function crawlOnce(routes: SiteRoutes, overrides: Partial<CrawlOptions> = {}) {
	await using scenario = startScenario(routes);
	const { manager, storage, requested } = scenario;
	const id = crypto.randomUUID();
	manager.create(id, crawlOptions({ dynamic: true, maxPages: 1, crawlDepth: 1, ...overrides }));
	await settled(storage, id, "completed", 25_000);
	const [result] = storage.repos.crawlItems.listResults(id);
	const [saved] = storage.repos.pages.iterateForExport(id);
	return { result, text: saved?.content ?? null, requested };
}

const skipped = (reason: string): Partial<CrawlResult> => ({
	outcome: "skip",
	reason: expect.stringContaining(reason) as unknown as string,
});

test("a redirect chain is rendered at its destination, with cookies and the crawler's identity", async () => {
	const seen: Record<string, { cookie: string | null; agent: string | null }> = {};
	const note = (path: string, headers: Headers) => {
		seen[path] = { cookie: headers.get("cookie"), agent: headers.get("user-agent") };
	};
	const { result, text, requested } = await crawlOnce(
		{
			"/": () => {
				const response = redirect("/next");
				response.headers.append("set-cookie", "visitor=1; Path=/");
				response.headers.append("set-cookie", "region=eu; Path=/");
				return response;
			},
			"/next": ({ headers }) => {
				note("/next", headers);
				return redirect(`${OTHER}/home`, 301);
			},
			[`${OTHER}/home`]: ({ headers }) => {
				note("/home", headers);
				return scripted("arrived");
			},
		},
		{ respectRobots: false, followExternalLinks: true },
	);

	expect(requested).toEqual(["/", "/next", `${OTHER}/home`]);
	expect(seen).toEqual({
		"/next": { cookie: "visitor=1; region=eu", agent: config.userAgent },
		"/home": { cookie: null, agent: config.userAgent },
	});
	expect(result).toMatchObject({
		outcome: "success",
		statusCode: 200,
		redirectUrl: `${OTHER}/home`,
		effectiveUrl: `${OTHER}/home`,
	});
	expect(text).toContain("ARRIVED");
});

test("a page that sets a cookie and redirects to itself is rendered", async () => {
	const { text, requested } = await crawlOnce(
		{
			"/": ({ headers }) => {
				if (headers.get("cookie") === "seen=1") return scripted("welcome");
				const response = redirect("/");
				response.headers.append("set-cookie", "seen=1; Path=/");
				return response;
			},
		},
		{ respectRobots: false },
	);
	expect(requested).toEqual(["/", "/"]);
	expect(text).toContain("WELCOME");
});

test("the status and robots header of the destination decide, not the redirect", async () => {
	const missing = await crawlOnce(
		{
			"/": () => redirect("/gone"),
			"/gone": () =>
				new Response(`<title>Oops</title><main>${"We moved things around. ".repeat(200)}</main>`, {
					status: 404,
					headers: { "content-type": "text/html" },
				}),
		},
		{ respectRobots: false },
	);
	expect(missing.result).toMatchObject({ outcome: "failure", statusCode: 404 });

	const hidden = await crawlOnce(
		{
			"/": () => redirect("/hidden"),
			"/hidden": () => {
				const response = scripted("hidden");
				response.headers.set("x-robots-tag", "noindex");
				return response;
			},
		},
		{ respectRobots: false },
	);
	expect(hidden.result).toMatchObject({ outcome: "skip", reason: "Page requested noindex" });
});

test.each([1, 2])(
	"redirect %i of a chain cannot leave the site while external links are off",
	async (hop) => {
		const { result, requested } = await crawlOnce(
			{
				"/": () => redirect(hop === 1 ? `${OTHER}/` : "/out"),
				"/out": () => redirect(`${OTHER}/`),
				[`${OTHER}/`]: () => scripted("another site"),
			},
			{ respectRobots: false },
		);
		expect(result).toMatchObject(skipped("external links"));
		expect(requested).not.toContain(`${OTHER}/`);
	},
);

test("robots.txt holds for every redirect of a chain", async () => {
	const { result, requested } = await crawlOnce({
		"/robots.txt": () => new Response("User-agent: *\nDisallow: /private"),
		"/": () => redirect("/out"),
		"/out": () => redirect("/private"),
		"/private": () => scripted("disallowed"),
	});
	expect(result).toMatchObject(skipped("robots.txt"));
	expect(requested).not.toContain("/private");
});

test("a page script that navigates to a redirect obeys the same rules", async () => {
	const { result, requested } = await crawlOnce(
		{
			"/": () =>
				new Response('<body><script>location.href = "/out"</script></body>', {
					headers: { "content-type": "text/html" },
				}),
			"/out": () => redirect("/next"),
			"/next": () => redirect(`${OTHER}/`),
			[`${OTHER}/`]: () => scripted("another site"),
		},
		{ respectRobots: false },
	);
	expect(result).toMatchObject(skipped("external links"));
	expect(requested).not.toContain(`${OTHER}/`);
});
