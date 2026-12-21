import { describe, expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CrawlEventEnvelope, CrawlOptions } from "../../shared/contracts/index.js";
import { PinnedHttpClient, type Resolver } from "../outbound/HttpClient.js";
import { CrawlManager } from "../runtime/CrawlManager.js";
import { EventStream } from "../runtime/EventStream.js";
import { createStorage, type Storage } from "../storage/db.js";
import { createCrawlOptionsFixture, silentLogger, waitFor } from "./runtimeFixture.js";
import { createInMemoryStorage } from "./storageFixture.js";

/**
 * End-to-end crawl scenarios: the real manager, runtime, pipeline, robots policy, pinned
 * HTTP client (redirects, headers), and SQLite storage, against an in-process site. Only
 * DNS and sockets are replaced, by a public-address resolver and a routing fetch.
 */

const SITE = "https://site.test";
const PUBLIC_ADDRESS = "93.184.216.34";

type Route = () => Response | Promise<Response>;

const page = (title: string, body: string, head = "") =>
	new Response(
		`<html><head><title>${title}</title>${head}</head><body><main><h1>${title}</h1><p>${body}</p><p>${"Readable crawler fixture text. ".repeat(20)}</p></main></body></html>`,
		{ headers: { "content-type": "text/html; charset=utf-8" } },
	);

const link = (path: string, rel = "") =>
	`<a href="${path}"${rel ? ` rel="${rel}"` : ""}>${path}</a>`;

function fixtureSite(): Record<string, Route> {
	return {
		"/robots.txt": () => new Response("User-agent: *\nDisallow: /private\n"),
		"/": () =>
			page(
				"Home",
				[
					link("/a"),
					link("/b"),
					link("/old"),
					link("/private"),
					link("/sponsored", "nofollow"),
					link("/noindex"),
					link("/missing"),
					link("/app.js"),
				].join(" "),
			),
		"/a": () => page("Page A", link("/")),
		"/b": () => page("Page B", link("/a")),
		"/old": () => new Response(null, { status: 301, headers: { location: "/c" } }),
		"/c": () => page("Page C", "redirect destination"),
		"/private": () => page("Private", "must not be fetched"),
		"/sponsored": () => page("Sponsored", "must not be followed"),
		"/noindex": () => page("Hidden", link("/d"), '<meta name="robots" content="noindex">'),
		"/d": () => page("Page D", "reached through a noindex page"),
		"/missing": () => new Response("gone", { status: 404 }),
	};
}

function createSiteClient(routes: Record<string, Route>, requested: string[]) {
	const resolver: Resolver = {
		resolveHost: async () => [PUBLIC_ADDRESS],
		assertPublicHostname: async () => {},
	};
	const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const host = new Headers(init?.headers).get("host");
		expect(url.hostname).toBe(PUBLIC_ADDRESS);
		expect(host).toBe("site.test");
		requested.push(url.pathname);
		const route = routes[url.pathname];
		return route ? route() : new Response("not found", { status: 404 });
	}) as typeof fetch;
	return new PinnedHttpClient(resolver, fetchFn);
}

function crawlOptions(overrides: Partial<CrawlOptions> = {}) {
	return createCrawlOptionsFixture({
		target: `${SITE}/`,
		crawlDepth: 2,
		maxPages: 50,
		maxConcurrentRequests: 2,
		respectRobots: true,
		...overrides,
	});
}

function startScenario(
	routes = fixtureSite(),
	storage: Storage = createInMemoryStorage(),
): {
	manager: CrawlManager;
	storage: Storage;
	eventStream: EventStream;
	requested: string[];
} {
	const requested: string[] = [];
	const eventStream = new EventStream();
	const manager = new CrawlManager({
		logger: silentLogger,
		repos: storage.repos,
		eventStream,
		httpClient: createSiteClient(routes, requested),
		storageBudget: storage.budget,
	});
	return { manager, storage, eventStream, requested };
}

function storedPaths(storage: Storage, crawlId: string): string[] {
	return Array.from(
		storage.repos.pages.iterateForExport(crawlId),
		(row) => new URL(row.url).pathname,
	).sort();
}

async function settled(storage: Storage, crawlId: string, status: string) {
	return waitFor(
		() => storage.repos.crawlRuns.getById(crawlId),
		(crawl) => crawl?.status === status,
	);
}

describe("crawl scenarios", () => {
	test("only the live document controls discovery, indexing, media and searchable word boundaries", async () => {
		const html = `<head><template><title>Wrong</title><meta name="robots" content="none"><meta name="description" content="Wrong"><base href="https://unused.example/"></template><title>Fruit</title></head>
 <body><template><img src="/dummy"><a href="/unused">Ignored</a></template><img src="/real">
 <main><h1>Introduction</h1><p>Or<em>anges</em> are delicious</p><p>Pears are sweet<br>Today</p></main><a href="/next">Next</a></body>`;
		const { manager, storage, requested } = startScenario({
			"/": () =>
				new Response(html, {
					headers: {
						"content-type": "text/html",
						"x-robots-tag": "max-image-preview:none, googlebot: noindex, nofollow",
					},
				}),
			"/next": () => page("Next", "Child"),
		});
		const id = crypto.randomUUID();
		manager.create(id, crawlOptions({ respectRobots: false, countMedia: true, contentOnly: true }));
		const result = await settled(storage, id, "completed");
		expect(requested).toEqual(["/", "/next"]);
		expect(result?.counters).toMatchObject({ successCount: 2, mediaFiles: 1, linksFound: 1 });
		const { pages, search } = storage.repos;
		expect([...pages.iterateForExport(id)].find((row) => row.url === `${SITE}/`)).toMatchObject({
			title: "Fruit",
			description: "",
			content: "Introduction Oranges are delicious Pears are sweet Today",
		});
		expect(
			pages.listSnapshot(id).pages.find((row) => row.title === "Fruit")?.details.wordCount,
		).toBe(8);
		expect(search.search(id, "oranges pears", 10).count).toBe(1);
	});
	test.each([60, 120])(
		"Retry-After %i survives pause for the URL and host without shortening",
		async (seconds) => {
			const { manager, storage } = startScenario({
				"/": () =>
					new Response("wait", { status: 429, headers: { "retry-after": String(seconds) } }),
			});
			const id = crypto.randomUUID();
			const before = Date.now();
			manager.create(id, crawlOptions({ respectRobots: false, retryLimit: 1 }));
			await waitFor(
				() => storage.repos.crawlQueue.listPending(id)[0]?.retries,
				(n) => n === 1,
			);
			await manager.stop(id, "pause");
			expect(manager.get(id)?.status).toBe("paused");
			const deadline = before + seconds * 1000;
			expect(storage.repos.crawlQueue.listPending(id)[0]?.availableAt).toBeGreaterThanOrEqual(
				deadline,
			);
			expect(
				storage.repos.crawlDomainState.listByCrawlId(id)[0]?.nextAllowedAt,
			).toBeGreaterThanOrEqual(deadline);
		},
	);

	test.each([429, 404, 200])(
		"Chromium consumes a JSON %i once and preserves its status and numeric text",
		async (status) => {
			const source = '{"id":9007199254740993,"other":4041,"message":"not found"}';
			const { manager, storage, requested } = startScenario({
				"/": () =>
					new Response(source, {
						status,
						headers: { "content-type": "application/json", "retry-after": "60" },
					}),
			});
			const id = crypto.randomUUID();
			manager.create(id, crawlOptions({ dynamic: true, respectRobots: false, contentOnly: true }));
			await settled(storage, id, "completed");
			expect(requested).toEqual(["/"]);
			expect(storage.repos.crawlItems.listResults(id)).toMatchObject([
				{ statusCode: status, outcome: status === 200 ? "success" : "failure", retries: 0 },
			]);
			if (status === 200)
				expect(Array.from(storage.repos.pages.iterateForExport(id), (row) => row.content)).toEqual([
					source,
				]);
		},
		15000,
	);

	test("an excessive robots delay never cancels a valid disallow rule", async () => {
		const { manager, storage, requested } = startScenario({
			"/robots.txt": () => new Response("User-agent: *\nDisallow: /private\nCrawl-delay: 61"),
			"/private": () => page("Private", "must never be fetched"),
		});
		const id = crypto.randomUUID();
		manager.create(id, crawlOptions({ target: `${SITE}/private` }));
		const result = await settled(storage, id, "completed");
		expect(requested).toEqual(["/robots.txt"]);
		expect(result?.counters).toMatchObject({ skippedCount: 1, successCount: 0 });
	});

	test("overlapping crawls isolate browser storage and closing one leaves the other usable", async () => {
		const release = Promise.withResolvers<void>();
		const opened = Promise.withResolvers<void>();
		const { manager, storage } = startScenario({
			"/first": async () => {
				await opened.promise;
				return page(
					"First",
					'<script>localStorage.setItem("crawl","first");document.querySelector("main").textContent="renderedfirst"</script>',
				);
			},
			"/second": async () => {
				opened.resolve();
				await release.promise;
				return page(
					"Second",
					'<script>document.querySelector("main").textContent=localStorage.getItem("crawl")||"isolatedsecond"</script>',
				);
			},
		});
		const start = (id: string) =>
			manager.create(
				id,
				crawlOptions({ target: `${SITE}/${id}`, respectRobots: false, dynamic: true, maxPages: 1 }),
			);
		try {
			start("first");
			start("second");
			await waitFor(
				() => manager.hasLiveRuntime("first"),
				(live) => !live,
				15000,
			);
			expect(storage.repos.search.search("first", "renderedfirst", 1).count).toBe(1);
			expect(manager.hasLiveRuntime("second")).toBe(true);
			release.resolve();
			await settled(storage, "second", "completed");
			expect(storage.repos.search.search("second", "isolatedsecond", 1).count).toBe(1);
		} finally {
			release.resolve();
			await manager.shutdownAll();
			storage.close();
		}
	}, 30000);

	test("Chromium discovers a script-created link and indexes the rendered page", async () => {
		const { manager, storage, requested, eventStream } = startScenario({
			"/robots.txt": () => new Response("User-agent: *\nAllow: /"),
			"/": () => page("Home", '<script src="/app.js"></script>'),
			"/app.js": () =>
				new Response(
					`
				const anchor = document.createElement("a");
				anchor.href = "/rendered";
				anchor.textContent = "Visit";
				document.querySelector("main").append(anchor);
			`,
					{ headers: { "content-type": "application/javascript" } },
				),
			"/rendered": () =>
				page(
					"Child",
					'<script>document.querySelector("main").textContent = "chromium" + "result";</script>',
				),
		});
		const id = crypto.randomUUID();
		const events: CrawlEventEnvelope[] = [];
		eventStream.subscribe(id, (event) => events.push(event));
		try {
			manager.create(id, crawlOptions({ dynamic: true, maxPages: 2 }));
			await waitFor(
				() => manager.hasLiveRuntime(id),
				(live) => !live,
				25_000,
			);
			expect(events.find((event) => event.type === "crawl.started")?.payload.dynamicRendering).toBe(
				true,
			);
			expect(requested).toContain("/app.js");
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "crawl.log",
					payload: { level: "info", message: `[Browser] ${SITE}/rendered` },
				}),
			);
			expect(storedPaths(storage, id)).toEqual(["/", "/rendered"]);
			expect(
				storage.repos.search.search(id, "chromiumresult", 10).results.map((row) => row.url),
			).toEqual([`${SITE}/rendered`]);
			expect(events.at(-1)?.type).toBe("crawl.completed");
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	}, 30_000);

	test("Chromium waits for readable content after consent and on a delayed app route", async () => {
		const html = (body: string) =>
			new Response(`<html><body>${body}</body></html>`, {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		const { manager, storage, requested } = startScenario({
			"/robots.txt": () => new Response("User-agent: *\nAllow: /"),
			"/": () =>
				html(`
				<div>Before you continue<button>Accept all</button></div>
				<script>
					document.querySelector("button").onclick = () => {
						document.body.replaceChildren();
						setTimeout(() => { document.body.textContent = "Back"; }, 180);
						setTimeout(() => {
							document.body.innerHTML = '<main><a href="/app">Open article</a></main>';
						}, 350);
					};
				</script>
			`),
			"/app": () =>
				html(`
				<nav>Home</nav><div aria-busy="true">Fetching</div><main><span>Load</span><span>ing</span><span>.</span><span>.</span><span>.</span></main>
				<script>
					setTimeout(() => {
						const main = document.querySelector("main");
						main.textContent = "delayed" + "article";
						document.querySelector("[aria-busy]").remove();
					}, 350);
				</script>
			`),
		});
		const id = crypto.randomUUID();
		try {
			manager.create(id, crawlOptions({ dynamic: true, maxPages: 2 }));
			await waitFor(
				() => manager.hasLiveRuntime(id),
				(live) => !live,
				15_000,
			);
			expect(requested.filter((path) => path === "/" || path === "/app")).toEqual(["/", "/app"]);
			expect(storedPaths(storage, id)).toEqual(["/", "/app"]);
			expect(
				storage.repos.search.search(id, "delayedarticle", 10).results.map((row) => row.url),
			).toEqual([`${SITE}/app`]);
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	}, 20_000);

	test.each([
		"",
		"<main>Loading...</main>",
		'<div role="status">Loading...</div><noscript>Enable javascript</noscript><main aria-busy="true">Fetching</main><span hidden>Inactive draft</span><template>Skeleton</template>',
	])(
		"an app stuck at %j settles as one failure without refetching",
		async (placeholder) => {
			const { manager, storage, requested, eventStream } = startScenario({
				"/robots.txt": () => new Response("User-agent: *\nAllow: /"),
				"/": () =>
					new Response(`<body>${placeholder}<script>window.ready = false</script></body>`, {
						headers: { "content-type": "text/html" },
					}),
			});
			const id = crypto.randomUUID();
			const errors: string[] = [];
			eventStream.subscribe(id, (event) => {
				if (event.type === "crawl.log" && event.payload.level === "error")
					errors.push(event.payload.message);
			});
			try {
				manager.create(id, crawlOptions({ dynamic: true }));
				await waitFor(
					() => manager.hasLiveRuntime(id),
					(live) => !live,
					10_000,
				);
				expect(requested.filter((path) => path === "/")).toHaveLength(1);
				expect(errors).toEqual([`[Crawler] No usable page content: ${SITE}/`]);
				expect(storage.repos.crawlRuns.getById(id)?.counters).toMatchObject({
					failureCount: 1,
					successCount: 0,
				});
			} finally {
				await manager.shutdownAll();
				storage.close();
			}
		},
		15_000,
	);

	test("a browser history change updates link resolution without creating a redirect", async () => {
		const { manager, storage, requested } = startScenario({
			"/": () =>
				page(
					"Article",
					'<script>history.replaceState(null,"","/folder/")</script><a href="child">Child</a>',
				),
			"/folder/child": () => new Response(null, { status: 302, headers: { location: "/article" } }),
			"/article": () => page("Child", "Hello"),
		});
		const id = crypto.randomUUID();
		try {
			manager.create(id, crawlOptions({ dynamic: true, respectRobots: false, maxPages: 2 }));
			await waitFor(
				() => manager.hasLiveRuntime(id),
				(live) => !live,
				15_000,
			);
			expect(requested).toContain("/folder/child");
			expect(storage.repos.crawlItems.listResults(id)[1]).toMatchObject({
				url: `${SITE}/folder/child`,
				redirectUrl: `${SITE}/article`,
				statusCode: 200,
			});
			expect(storage.repos.crawlItems.listResults(id)[0]).toMatchObject({
				url: `${SITE}/`,
				effectiveUrl: `${SITE}/folder/`,
				redirectUrl: null,
				statusCode: 200,
			});
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	}, 20_000);

	test("the last HTTP redirect survives a transport failure in live and recovered results", async () => {
		const redirect = (location: string) =>
			new Response(null, { status: 302, headers: { location } });
		const { manager, storage, eventStream } = startScenario({
			"/": () => redirect("/hop"),
			"/hop": () => redirect("/offline"),
			"/offline": () => {
				throw new Error("offline");
			},
		});
		const id = crypto.randomUUID();
		const events: CrawlEventEnvelope[] = [];
		eventStream.subscribe(id, (e) => events.push(e));
		try {
			manager.create(id, crawlOptions({ respectRobots: false }));
			await settled(storage, id, "completed");
			const results = storage.repos.crawlItems.listResults(id);
			expect(results).toEqual([
				expect.objectContaining({
					outcome: "failure",
					redirectUrl: `${SITE}/offline`,
					statusCode: null,
					effectiveUrl: null,
				}),
			]);
			expect(
				events.flatMap((e) =>
					e.type === "crawl.progress" && e.payload.result ? [e.payload.result] : [],
				),
			).toEqual(results);
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	});

	test("a tiny navigation hub discovers eligible destinations without indexing the menu", async () => {
		const { manager, storage, requested } = startScenario({
			"/robots.txt": () => new Response("User-agent: *\nDisallow: /private"),
			"/": () =>
				new Response(
					`<nav>${link("/docs#top")}${link("/docs")}${link("/old")}${link("/private")}${link("/ads", "nofollow")}${link("https://other.example/")}</nav>`,
					{ headers: { "content-type": "text/html" } },
				),
			"/docs": () => page("Docs", link("/")),
			"/old": () => new Response(null, { status: 301, headers: { location: "/new/" } }),
			"/new/": () => page("New", link("child")),
			"/new/child": () => page("Child", "Hello"),
		});
		const id = crypto.randomUUID();
		try {
			manager.create(id, crawlOptions());
			const run = await settled(storage, id, "completed");
			expect(requested).toEqual(["/robots.txt", "/", "/docs", "/old", "/new/", "/new/child"]);
			expect(run?.counters).toMatchObject({
				successCount: 3,
				skippedCount: 1,
				failureCount: 0,
				linksFound: 7,
			});
			expect(storedPaths(storage, id)).toEqual(["/docs", "/new/child", "/old"]);
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	});

	test("a full crawl applies link, robots, redirect, and indexing policy", async () => {
		const { manager, storage, eventStream, requested } = startScenario();
		const crawlId = crypto.randomUUID();
		const events: CrawlEventEnvelope[] = [];
		manager.create(crawlId, crawlOptions());
		eventStream.subscribe(crawlId, (event) => events.push(event));

		const completed = await settled(storage, crawlId, "completed");

		// Stored: indexable HTML pages. Not stored: robots-disallowed, nofollow, noindex,
		// resource extensions, and failures. The noindex page's links are still followed.
		// A redirected page is stored under the URL that was queued, fetched at its destination.
		expect(storedPaths(storage, crawlId)).toEqual(["/", "/a", "/b", "/d", "/old"]);
		expect(requested).not.toContain("/private");
		expect(requested).not.toContain("/sponsored");
		expect(requested).not.toContain("/app.js");
		expect(requested).toContain("/old");
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "crawl.log",
				payload: { level: "info", message: `[HTTP] ${SITE}/old` },
			}),
		);
		expect(requested).toContain("/c");
		expect(requested).toContain("/noindex");
		expect(completed?.counters).toMatchObject({
			pagesScanned: 7,
			successCount: 5,
			failureCount: 1,
			skippedCount: 1,
		});

		const results = storage.repos.crawlItems.listResults(crawlId);
		expect(results).toHaveLength(7);
		expect(
			events.flatMap((e) =>
				e.type === "crawl.progress" && e.payload.result ? [e.payload.result] : [],
			),
		).toEqual(results);
		expect(results).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					url: `${SITE}/missing`,
					outcome: "failure",
					statusCode: 404,
					reason: expect.stringContaining("404"),
					parentUrl: `${SITE}/`,
					depth: 1,
				}),
				expect.objectContaining({
					url: `${SITE}/old`,
					effectiveUrl: `${SITE}/c`,
					redirectUrl: `${SITE}/c`,
					statusCode: 200,
					responseMs: expect.any(Number),
				}),
				expect.objectContaining({
					url: `${SITE}/noindex`,
					outcome: "skip",
					reason: expect.stringContaining("noindex"),
				}),
				expect.objectContaining({ url: `${SITE}/d`, depth: 2, parentUrl: `${SITE}/noindex` }),
			]),
		);
		const sequences = events.map((event) => event.sequence);
		expect(sequences).toEqual(sequences.map((_, index) => (sequences[0] ?? 0) + index));
		expect(events.at(-1)?.type).toBe("crawl.completed");
		expect(completed?.eventSequence).toBe(events.at(-1)?.sequence);
		expect(storage.repos.crawlQueue.listPending(crawlId)).toEqual([]);
	}, 30_000);

	test("pause then resume finishes the remaining work without refetching stored pages", async () => {
		const { manager, storage, requested } = startScenario();
		const crawlId = crypto.randomUUID();
		manager.create(crawlId, crawlOptions({ maxConcurrentRequests: 1 }));
		await waitFor(
			() => storage.repos.crawlRuns.getById(crawlId)?.counters.pagesScanned ?? 0,
			(scanned) => scanned >= 2,
		);

		await manager.stop(crawlId, "pause");
		const paused = storage.repos.crawlRuns.getById(crawlId);
		expect(paused?.status).toBe("paused");
		const storedBeforeResume = storedPaths(storage, crawlId);
		const fetchesBeforeResume = requested.filter((path) => path !== "/robots.txt").length;

		expect(manager.resume(crawlId).type).toBe("resumed");
		await settled(storage, crawlId, "completed");

		expect(storedPaths(storage, crawlId)).toEqual(["/", "/a", "/b", "/d", "/old"]);
		const resumedFetches = requested
			.filter((path) => path !== "/robots.txt")
			.slice(fetchesBeforeResume);
		for (const path of storedBeforeResume) expect(resumedFetches).not.toContain(path);
	}, 30_000);

	test("shutdown and database reopen preserve pending work without refetching settled pages", async () => {
		using directory = mkdtempDisposableSync(join(tmpdir(), "miku-crawl-reopen-"));
		const database = join(directory.path, "crawler.db");
		const crawlId = crypto.randomUUID();
		const first = startScenario(fixtureSite(), createStorage(database));
		try {
			first.manager.create(crawlId, crawlOptions({ maxConcurrentRequests: 1 }));
			await waitFor(
				() => first.manager.get(crawlId)?.counters.pagesScanned ?? 0,
				(scanned) => scanned >= 2,
			);
		} finally {
			await first.manager.shutdownAll();
			first.storage.close();
		}

		const second = startScenario(fixtureSite(), createStorage(database));
		try {
			second.manager.recoverOrphanedActiveCrawls();
			expect(second.manager.get(crawlId)?.status).toBe("interrupted");
			const finished = storedPaths(second.storage, crawlId);
			expect(finished.length).toBeGreaterThanOrEqual(2);
			expect(second.storage.repos.crawlQueue.listPending(crawlId).length).toBeGreaterThan(0);
			expect(second.manager.resume(crawlId).type).toBe("resumed");
			const completed = await settled(second.storage, crawlId, "completed");
			for (const path of finished) expect(second.requested).not.toContain(path);
			expect(storedPaths(second.storage, crawlId)).toEqual(["/", "/a", "/b", "/d", "/old"]);
			expect(completed?.counters.pagesScanned).toBe(7);
		} finally {
			await second.manager.shutdownAll();
			second.storage.close();
		}
	}, 30_000);

	test("force stop discards pending work and ends the crawl as stopped", async () => {
		const { manager, storage } = startScenario();
		const crawlId = crypto.randomUUID();
		manager.create(crawlId, crawlOptions({ maxConcurrentRequests: 1 }));
		await waitFor(
			() => storage.repos.crawlRuns.getById(crawlId)?.counters.pagesScanned ?? 0,
			(scanned) => scanned >= 1,
		);

		await manager.stop(crawlId, "force");

		const stopped = storage.repos.crawlRuns.getById(crawlId);
		expect(stopped?.status).toBe("stopped");
		expect(stopped?.resumable).toBe(false);
		expect(storage.repos.crawlQueue.listPending(crawlId)).toEqual([]);
		expect(manager.resume(crawlId).type).toBe("not-resumable");
	}, 30_000);

	test("retrying a create with the same identity starts exactly one crawl", async () => {
		const { manager, storage } = startScenario();
		const crawlId = crypto.randomUUID();
		const options = crawlOptions({ maxPages: 1 });

		const first = manager.create(crawlId, options);
		const retried = manager.create(crawlId, { ...options });
		await settled(storage, crawlId, "completed");

		expect(retried.id).toBe(first.id);
		expect(storage.repos.crawlRuns.list({ limit: 25 })).toHaveLength(1);
	}, 30_000);
});

test("visible navigation settles without a full blank-page wait and indexes only rendered article text", async () => {
	const { manager, storage, requested } = startScenario({
		"/": () =>
			new Response('<main><nav><a href="/article">Article</a></nav></main>', {
				headers: { "content-type": "text/html" },
			}),
		"/article": () =>
			page(
				"Updates",
				'<style>.gone{display:none}</style><span class="gone">csssecret</span><span hidden>hiddensecret</span><span>publictext</span>',
			),
	});
	const id = crypto.randomUUID();
	try {
		manager.create(id, crawlOptions({ dynamic: true, respectRobots: false }));
		await waitFor(
			() => manager.hasLiveRuntime(id),
			(live) => !live,
			15000,
		);
		expect(requested).toContain("/article");
		const [hub, article] = storage.repos.crawlItems.listResults(id);
		expect(hub).toMatchObject({ outcome: "skip", linksFound: 1 });
		expect(hub?.responseMs).toBeLessThan(3000);
		expect(article?.outcome).toBe("success");
		const pages = Array.from(storage.repos.pages.iterateForExport(id));
		expect(pages).toHaveLength(1);
		expect(pages[0]?.content).toContain("publictext");
		expect(pages[0]?.content).not.toContain("secret");
		expect(storage.repos.pages.getContentById(id, pages[0]?.id ?? 0)?.content).toContain(
			"csssecret",
		);
	} finally {
		await manager.shutdownAll();
		storage.close();
	}
}, 20_000);

const interruptedRoutes = {
	"/": () => new Response(null, { status: 302, headers: { location: "/partial" } }),
	"/partial": () =>
		new Response(
			new ReadableStream({
				pull(controller) {
					controller.error(new Error("body disconnected"));
				},
			}),
			{ status: 200, headers: { "content-type": "text/html" } },
		),
};
test.each([false, true])(
	"HTTP status survives broken body reads (rendering %p)",
	async (dynamic) => {
		const { manager, storage } = startScenario(interruptedRoutes);
		const id = crypto.randomUUID();
		try {
			manager.create(id, crawlOptions({ dynamic, respectRobots: false }));
			await waitFor(
				() => manager.hasLiveRuntime(id),
				(live) => !live,
				15000,
			);
			expect(storage.repos.crawlItems.listResults(id)).toEqual([
				expect.objectContaining({
					outcome: "failure",
					statusCode: 200,
					redirectUrl: `${SITE}/partial`,
					effectiveUrl: `${SITE}/partial`,
				}),
			]);
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	},
	20000,
);

test("a broken body retries and retains its redirect after pause and reopen", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "miku-retry-"));
	const file = join(dir.path, "run.db");
	const first = startScenario(interruptedRoutes, createStorage(file));
	const id = crypto.randomUUID();
	try {
		first.manager.create(id, crawlOptions({ retryLimit: 1, respectRobots: false }));
		await waitFor(
			() => first.storage.repos.crawlQueue.listPending(id)[0],
			(item) => item?.retries === 1,
		);
		await first.manager.stop(id, "pause");
	} finally {
		await first.manager.shutdownAll();
		first.storage.close();
	}
	const next = startScenario({ "/": () => page("Recovered", "OK") }, createStorage(file));
	try {
		next.manager.resume(id);
		await settled(next.storage, id, "completed");
		expect(next.requested).toEqual(["/"]);
		expect(next.storage.repos.crawlItems.listResults(id)).toEqual([
			expect.objectContaining({
				outcome: "success",
				redirectUrl: `${SITE}/partial`,
				effectiveUrl: `${SITE}/`,
				statusCode: 200,
				retries: 1,
			}),
		]);
	} finally {
		await next.manager.shutdownAll();
		next.storage.close();
	}
}, 15_000);
