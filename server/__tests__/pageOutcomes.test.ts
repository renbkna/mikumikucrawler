import { expect, test } from "bun:test";
import { link, page, SITE, type SiteRoutes } from "./crawlFixture.js";
import { startCrawl } from "./virtualCrawl.js";

const html = (source: string, headers: Record<string, string> = {}) =>
	new Response(source, { headers: { "content-type": "text/html", ...headers } });
const status = (code: number) => new Response("", { status: code });
const brokenBody = () =>
	new Response(new ReadableStream({ pull: (body) => body.error(new Error("disconnected")) }), {
		headers: { "content-type": "text/html" },
	});
const EXCLUDED = "User-agent: *\nDisallow: /";
const CRASH = "Application error: a client-side exception has occurred";

// docs/usage.md: Issues shows failures and skips, with the status and the time of the request.
test.serial.each<
	[string, () => Response | Promise<Response>, number | null, string, string | null]
>([
	["a page", () => page("Miku", "text"), 200, "success", null],
	["HTTP 404", () => status(404), 404, "failure", "Page not found (HTTP 404)"],
	["HTTP 410", () => status(410), 410, "failure", "Server returned HTTP 410"],
	["HTTP 403", () => status(403), 403, "failure", `Access blocked for ${SITE}/`],
	["HTTP 429", () => status(429), 429, "failure", "Rate limited (HTTP 429)"],
	["HTTP 500", () => status(500), 500, "failure", "Transient failure (HTTP 500)"],
	["a body that breaks off", brokenBody, 200, "failure", "Response interrupted (HTTP 200)"],
	[
		"no answer",
		() => Promise.reject(new Error("offline")),
		null,
		"failure",
		"Document request failed",
	],
	[
		"a program",
		() => new Response("MZ", { headers: { "content-type": "application/x-msdownload" } }),
		200,
		"skip",
		"Unsupported content type application/x-msdownload",
	],
	[
		"a file of no type",
		() => new Response(Buffer.from("?")),
		200,
		"skip",
		"Unsupported content type (missing)",
	],
	[
		"a page of more elements than are read",
		() => html("<br>".repeat(100_001)),
		200,
		"failure",
		"Content processing failed",
	],
	["an empty page", () => html("<main></main>"), 200, "failure", "No usable page content"],
	[
		"a page that only says that it loads",
		() => html("<main>Loading...</main>"),
		200,
		"failure",
		"No usable page content",
	],
	[
		"a crash screen",
		() => html(`<main>${CRASH}</main>`),
		200,
		"failure",
		"Client error shell detected",
	],
	[
		// The scripts that crashed are still in the source.
		"a crash screen of a large app",
		() =>
			html(
				`<title>Shop</title><main>${CRASH} while loading ${"long-name.".repeat(24)}test (see the browser console for more information).</main><script>${"x();".repeat(5000)}</script>`,
			),
		200,
		"failure",
		"Client error shell detected",
	],
	[
		"an article about crash screens",
		() =>
			html(
				`<title>${CRASH}</title><main>“${CRASH}” is all it says. ${"Useful advice. ".repeat(40)}</main>`,
			),
		200,
		"success",
		null,
	],
	["an error page", () => html("<main>404</main>"), 200, "skip", "Soft 404 skipped"],
	[
		"a hidden error page",
		() => html('<meta name="robots" content="noindex"><main>404</main>'),
		200,
		"skip",
		"Page requested noindex",
	],
	[
		"an article about error pages",
		() =>
			html(`<title>404 Error Handling Guide</title><main>${"Useful advice. ".repeat(300)}</main>`),
		200,
		"success",
		null,
	],
	[
		"a menu",
		() => html(`<nav>${link("/more")}</nav>`),
		200,
		"skip",
		"Links only, no readable text",
	],
	// Data says what it says. Only a page can be an error page.
	["the number 404 as data", () => Response.json(404), 200, "success", null],
	["the word Loading as data", () => Response.json("Loading"), 200, "success", null],
	["an error message as data", () => Response.json({ log: CRASH }), 200, "success", null],
	["empty data", () => Response.json(""), 200, "success", null],
])("%s is recorded for what it is", async (_, answer, statusCode, outcome, reason) => {
	await using crawl = startCrawl(
		{
			"/": async () => {
				await Bun.sleep(17);
				return answer();
			},
		},
		{ respectRobots: false, crawlDepth: 1, maxPages: 1 },
	);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.results()).toMatchObject([
		{
			url: `${SITE}/`,
			outcome,
			reason,
			statusCode,
			effectiveUrl: statusCode && `${SITE}/`,
			responseMs: 17,
			redirectUrl: null,
		},
	]);
	const { pages, crawlItems } = crawl.storage.repos;
	expect([...pages.iterateForExport(crawl.id)]).toHaveLength(outcome === "success" ? 1 : 0);
	// It was asked for, so it uses up a page of its site, saved or not.
	expect(crawlItems.listTerminalUrls(crawl.id)).toMatchObject([{ chargedDomain: "site.test" }]);
	// The activity log says the same and names the page.
	const logged = crawl.events.flatMap(({ type, payload }) =>
		type === "crawl.log" ? [payload] : [],
	);
	expect(logged.at(-1)).toEqual(
		reason === null
			? { level: "success", message: `[Crawler] Crawled ${SITE}/` }
			: {
					level: outcome === "skip" ? "info" : "error",
					message: `[Crawler] ${reason}${reason.endsWith(`${SITE}/`) ? "" : `: ${SITE}/`}`,
				},
	);
});

// A page that the crawl never asked for uses up no page of its site.
test.serial.each<[string, string, SiteRoutes, "skip" | "failure", string]>([
	[
		"that robots.txt excludes",
		`${SITE}/`,
		{ "/robots.txt": () => new Response(EXCLUDED) },
		"skip",
		`[Robots] Disallowed: ${SITE}/`,
	],
	[
		"that robots.txt excludes while it asks for an impossible delay",
		`${SITE}/`,
		{ "/robots.txt": () => new Response(`${EXCLUDED}\nCrawl-delay: -1`) },
		"skip",
		`[Robots] Disallowed: ${SITE}/`,
	],
	[
		"at a private address",
		"http://10.0.0.1/",
		{},
		"failure",
		"[Policy] Outbound request denied for http://10.0.0.1/: Private or reserved IP address: 10.0.0.1",
	],
])("a page %s is not requested", async (_, target, robots, outcome, reason) => {
	await using crawl = startCrawl({ ...robots, "/": () => page("Home", "text") }, { target });
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests.map(([, path]) => path)).toEqual(Object.keys(robots));
	expect(crawl.results()).toMatchObject([
		{ outcome, reason, statusCode: null, responseMs: null, effectiveUrl: null },
	]);
	expect(crawl.storage.repos.crawlItems.listTerminalUrls(crawl.id)).toMatchObject([
		{ chargedDomain: null },
	]);
	expect(crawl.messages).toEqual([reason]);
});

// README, "Retry limit".
test.serial.each([
	["HTTP 429", 429, {}, "Rate limited", [1, 2, 4]],
	["HTTP 500", 500, {}, "Transient failure", [1, 2, 4]],
	["HTTP 503 with Retry-After: 5", 503, { "retry-after": "5" }, "Rate limited", [5, 5, 5]],
])(
	"a page that answers %s is tried again after longer and longer waits",
	async (_, code, headers, label, waits) => {
		await using crawl = startCrawl(
			{ "/": () => new Response("", { status: code, headers }) },
			{ respectRobots: false, retryLimit: 3 },
		);
		expect(await crawl.finish()).toMatchObject({ counters: { pagesScanned: 1, failureCount: 1 } });
		const [first = 0, second = 0, third = 0] = waits;
		expect(crawl.requests.map(([at]) => at / 1000)).toEqual([
			0,
			first,
			first + second,
			first + second + third,
		]);
		expect(crawl.messages.filter((message) => message.includes("retrying"))).toEqual(
			waits.map((wait) => `[Crawler] ${label}: ${SITE}/ — retrying in ${wait}s`),
		);
		// The monitor shows the page as waiting again after each try but the last.
		expect(
			crawl.events.flatMap(({ type, payload }) =>
				type === "crawl.progress" ? [payload.queue.queueLength] : [],
			),
		).toEqual([1, 1, 1, 1, 0]);
		expect(crawl.results()).toMatchObject([{ retries: 3, reason: `${label} (HTTP ${code})` }]);
	},
);

// docs/configuration.md: page-level robots rules apply to generic directives.
test.serial.each<[string, string, string, { saved: boolean; followed: boolean }]>([
	["nothing", "", "", { saved: true, followed: true }],
	["noindex", '<meta name="robots" content="noindex">', "", { saved: false, followed: true }],
	["noindex in its header", "", "noindex", { saved: false, followed: true }],
	["nofollow in its header", "", "nofollow", { saved: true, followed: false }],
	[
		"noindex and nofollow in tags of their own",
		'<meta name="RoBoTs" content="NoIndex"><meta name="rObOtS" content="NoFoLlOw">',
		"",
		{ saved: false, followed: false },
	],
	[
		"noindex in a tag and nofollow in its header",
		'<meta name="robots" content="noindex">',
		"nofollow",
		{ saved: false, followed: false },
	],
])("a page that asks for %s gets it", async (_, head, header, { saved, followed }) => {
	await using crawl = startCrawl(
		{
			"/": () => html(`${head}<main>An article</main>${link("/next")}`, { "x-robots-tag": header }),
			"/next": () => page("Next", "text"),
		},
		{ respectRobots: false },
	);
	await crawl.finish();
	expect(crawl.results()[0]).toMatchObject({ outcome: saved ? "success" : "skip", linksFound: 1 });
	expect(crawl.requests.map(([, path]) => path)).toEqual(followed ? ["/", "/next"] : ["/"]);
});

// docs/configuration.md: external navigation and media counting are independent.
test.serial.each([
	[false, false],
	[false, true],
	[true, false],
	[true, true],
])(
	"external links %p and media counting %p are independent",
	async (followExternalLinks, countMedia) => {
		const OTHER = "https://other.test/";
		await using crawl = startCrawl(
			{
				"/": () => html(`<main>Article</main><img src="/image.png">${link(OTHER)}`),
				[OTHER]: () => page("Other", "text"),
			},
			{ respectRobots: false, followExternalLinks, countMedia },
		);
		const { counters } = await crawl.finish();
		expect(counters).toMatchObject({ mediaFiles: countMedia ? 1 : 0, linksFound: 1 });
		expect(crawl.requests.map(([, url]) => url)).toEqual(
			followExternalLinks ? ["/", OTHER] : ["/"],
		);
	},
);
