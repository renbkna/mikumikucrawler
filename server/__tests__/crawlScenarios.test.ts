import { describe, expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CrawlEventEnvelope } from "../../shared/contracts/index.js";
import { createStorage } from "../storage/db.js";
import {
	crawlOptions,
	interruptedRoutes,
	link,
	page,
	redirect,
	SITE,
	type SiteRoutes,
	settled,
	startScenario,
	storedPaths,
} from "./crawlFixture.js";
import { waitFor } from "./runtimeFixture.js";

function fixtureSite(): SiteRoutes {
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
		"/old": () => redirect("/c", 301),
		"/c": () => page("Page C", "redirect destination"),
		"/private": () => page("Private", "must not be fetched"),
		"/sponsored": () => page("Sponsored", "must not be followed"),
		"/noindex": () => page("Hidden", link("/d"), '<meta name="robots" content="noindex">'),
		"/d": () => page("Page D", "reached through a noindex page"),
		"/missing": () => new Response("gone", { status: 404 }),
	};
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

	test("the last HTTP redirect survives a transport failure in live and recovered results", async () => {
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
			"/old": () => redirect("/new/", 301),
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
		const { manager, storage, eventStream, requested } = startScenario(fixtureSite());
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
		const { manager, storage, requested } = startScenario(fixtureSite());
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
		const { manager, storage } = startScenario(fixtureSite());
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
		const { manager, storage } = startScenario(fixtureSite());
		const crawlId = crypto.randomUUID();
		const options = crawlOptions({ maxPages: 1 });

		const first = manager.create(crawlId, options);
		const retried = manager.create(crawlId, { ...options });
		await settled(storage, crawlId, "completed");

		expect(retried.id).toBe(first.id);
		expect(storage.repos.crawlRuns.list({ limit: 25 })).toHaveLength(1);
	}, 30_000);
});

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
