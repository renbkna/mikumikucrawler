import { expect, test } from "bun:test";
import {
	crawlOptions,
	ended,
	link,
	page,
	redirect,
	type SiteRoutes,
	startScenario,
	storedPaths,
} from "./crawlFixture.js";
import { waitFor } from "./runtimeFixture.js";
import { getTestDatabase } from "./storageFixture.js";

// A failed write must cost no more than the write: the crawl keeps its queue and can resume.
const routes = {
	"/": () => page("Home", [link("/a"), link("/b")].join(" ")),
	"/a": () => page("A", "first ".repeat(50_000)),
	"/b": () => page("B", "second"),
} satisfies SiteRoutes;
const allPaths = ["/", "/a", "/b"];

/** The same site, where /a answers only when told to. */
function holdPageA() {
	const requested = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const held: SiteRoutes = {
		...routes,
		"/a": async () => {
			requested.resolve();
			await answer.promise;
			return routes["/a"]();
		},
	};
	return { routes: held, requested: requested.promise, answer: answer.resolve };
}

function startCrawl(siteRoutes: SiteRoutes, overrides: Parameters<typeof crawlOptions>[0] = {}) {
	const site = startScenario(siteRoutes);
	const id = crypto.randomUUID();
	site.manager.create(
		id,
		crawlOptions({ respectRobots: false, maxConcurrentRequests: 1, ...overrides }),
	);
	const db = getTestDatabase(site.storage);
	return Object.assign(site, {
		id,
		db,
		pendingPaths: () =>
			site.storage.repos.crawlQueue.listPending(id).map(({ url }) => new URL(url).pathname),
		/** Every write that gives the run this status fails, as on SQLITE_IOERR. */
		failStatus: (status: string) =>
			db.exec(`CREATE TRIGGER fault BEFORE UPDATE OF status ON crawl_runs
				WHEN NEW.status = '${status}' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`),
		repair: () => db.exec("DROP TRIGGER fault"),
		async resumeToEnd() {
			expect(site.manager.resume(id).type).toBe("resumed");
			return ended(site, id);
		},
	});
}

test("a disk that fills up while a page is saved leaves a crawl that finishes once there is room", async () => {
	const held = holdPageA();
	await using crawl = startCrawl(held.routes);
	await held.requested;
	const pages = crawl.db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count;
	crawl.db.query(`PRAGMA max_page_count = ${pages}`).get();
	held.answer();

	expect(await ended(crawl, crawl.id)).toMatchObject({
		status: "interrupted",
		resumable: true,
		stopReason: "Storage failed: database or disk is full",
		counters: { pagesScanned: 1, successCount: 1 },
	});
	expect(crawl.pendingPaths().sort()).toEqual(["/a", "/b"]);

	crawl.db.query("PRAGMA max_page_count = 100000").get();
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
});

test("a crawl that storage interrupted keeps that reason when the server shuts down", async () => {
	const held = holdPageA();
	await using crawl = startCrawl(held.routes);
	await held.requested;
	const shutdown = Promise.withResolvers<void>();
	crawl.storage.repos.crawlItems.commitCompletedItem = () => {
		// The shutdown arrives before the crawl has saved its end.
		queueMicrotask(() => shutdown.resolve(crawl.manager.shutdownAll()));
		throw new Error("disk I/O error");
	};
	held.answer();
	await shutdown.promise;
	expect(crawl.manager.get(crawl.id)).toMatchObject({
		status: "interrupted",
		stopReason: "Storage failed: disk I/O error",
	});
});

test("a crawl that cannot save even its end is interrupted once storage works again", async () => {
	const held = holdPageA();
	await using crawl = startCrawl(held.routes);
	await held.requested;
	// A disk without a free byte refuses every write.
	const { crawlRuns, crawlItems } = crawl.storage.repos;
	const { transition } = crawlRuns;
	const { commitCompletedItem } = crawlItems;
	let refusedEnds = 0;
	crawlRuns.transition = (_id, status) => {
		if (status === "interrupted") refusedEnds++;
		throw new Error("database or disk is full");
	};
	crawlItems.commitCompletedItem = () => {
		throw new Error("database or disk is full");
	};
	held.answer();
	await waitFor(
		() => refusedEnds,
		(count) => count === 2,
	);
	Object.assign(crawlRuns, { transition });
	Object.assign(crawlItems, { commitCompletedItem });

	expect(await ended(crawl, crawl.id)).toMatchObject({ status: "interrupted", resumable: true });
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
});

test("a pause that cannot be saved keeps the queue", async () => {
	const held = holdPageA();
	await using crawl = startCrawl(held.routes);
	await held.requested;
	crawl.failStatus("paused");
	const stopped = crawl.manager.stop(crawl.id, "pause");
	held.answer();
	expect(await stopped).toMatchObject({
		crawl: { status: "interrupted", stopReason: "Storage failed: disk I/O error" },
	});
	expect(crawl.pendingPaths()).toEqual(["/b"]);
	crawl.repair();
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
});

test("a saved crawl survives a resume whose first write or read fails", async () => {
	await using crawl = startCrawl(routes);
	expect(await crawl.manager.stop(crawl.id)).toMatchObject({ crawl: { status: "paused" } });
	const saved = crawl.pendingPaths();
	expect(saved).not.toEqual([]);

	crawl.failStatus("starting");
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "interrupted" });
	crawl.repair();

	const { crawlQueue } = crawl.storage.repos;
	const { listPending } = crawlQueue;
	crawlQueue.listPending = () => {
		throw new Error("disk I/O error");
	};
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "interrupted" });
	crawlQueue.listPending = listPending;

	expect(crawl.pendingPaths()).toEqual(saved);
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
});

test("a crawl whose last write fails completes on resume without another request", async () => {
	await using crawl = startCrawl({ "/": () => page("Only", "page") });
	crawl.failStatus("completed");
	expect(await ended(crawl, crawl.id)).toMatchObject({ status: "interrupted" });
	crawl.repair();
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(crawl.requested).toEqual(["/"]);
});

test("a failed write during a request is not recorded as a failure of the page", async () => {
	await using crawl = startCrawl(
		{
			"/": () => redirect("https://other.test/"),
			// The crawl logs that it goes on without these rules, inside the request for the page.
			"https://other.test/robots.txt": () => {
				crawl.db.exec(`CREATE TRIGGER fault BEFORE UPDATE OF event_sequence ON crawl_runs
					WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
				return new Response("busy", { status: 503 });
			},
			"https://other.test/": () => page("Other", "reached"),
		},
		{ respectRobots: true, followExternalLinks: true },
	);
	expect(await ended(crawl, crawl.id)).toMatchObject({
		status: "interrupted",
		counters: { pagesScanned: 0 },
	});
	crawl.repair();
	expect(await crawl.resumeToEnd()).toMatchObject({
		status: "completed",
		counters: { successCount: 1, failureCount: 0 },
	});
});

test("a force stop still discards the queue when a write fails meanwhile", async () => {
	const held = holdPageA();
	await using crawl = startCrawl(held.routes);
	await held.requested;
	crawl.db.exec(`CREATE TRIGGER fault BEFORE UPDATE OF event_sequence ON crawl_runs
		WHEN NEW.status = 'stopping' AND OLD.status = 'stopping'
		BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
	const stopped = crawl.manager.stop(crawl.id, "force");
	held.answer();
	expect(await stopped).toMatchObject({
		crawl: { status: "stopped", stopReason: "Force stop requested" },
	});
	expect(crawl.pendingPaths()).toEqual([]);
});

test("a force stop whose end cannot be saved is stopped once storage works again", async () => {
	const held = holdPageA();
	await using crawl = startCrawl(held.routes);
	await held.requested;
	crawl.failStatus("stopped");
	const stopped = crawl.manager.stop(crawl.id, "force");
	held.answer();
	await expect(stopped).rejects.toThrow("disk I/O error");
	crawl.repair();
	expect(await ended(crawl, crawl.id)).toMatchObject({
		status: "stopped",
		resumable: false,
		stopReason: "Force stop requested",
	});
});
