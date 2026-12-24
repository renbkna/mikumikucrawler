import { expect, test } from "bun:test";
import type { CrawlOptions } from "../../shared/contracts/index.js";
import { link, page, redirect, type SiteRoutes, silentRoute, storedPaths } from "./crawlFixture.js";
import { getTestDatabase } from "./storageFixture.js";
import { startCrawl } from "./virtualCrawl.js";

// A failed write must cost no more than the write: the crawl keeps its queue and can resume.
const routes = {
	"/": () => page("Home", [link("/a"), link("/b")].join(" ")),
	"/a": () => page("A", "first ".repeat(50_000)),
	"/b": () => page("B", "second"),
} satisfies SiteRoutes;
const allPaths = ["/", "/a", "/b"];

const interrupted = {
	status: "interrupted",
	resumable: true,
	stopReason: "Storage failed: disk I/O error",
};

/** A crawl on a disk that can fail. Unless told otherwise it asks for one page at a time. */
function startOnFailingDisk(siteRoutes: SiteRoutes, overrides: Partial<CrawlOptions> = {}) {
	const crawl = startCrawl(siteRoutes, {
		respectRobots: false,
		crawlDelay: 200,
		maxConcurrentRequests: 1,
		...overrides,
	});
	const { id, manager } = crawl;
	const db = getTestDatabase(crawl.storage);
	/** From now on every such write fails, as on SQLITE_IOERR. */
	const fail = (write: string) =>
		db.exec(`CREATE TRIGGER fault BEFORE ${write}
			BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
	return Object.assign(crawl, {
		db,
		fail,
		failStatus: (status: string) =>
			fail(`UPDATE OF status ON crawl_runs WHEN NEW.status = '${status}'`),
		repair: () => db.exec("DROP TRIGGER fault"),
		pendingPaths: () => crawl.pending().map(({ url }) => new URL(url).pathname),
		resumeToEnd() {
			expect(manager.resume(id).type).toBe("resumed");
			return crawl.finish();
		},
	});
}

/** The site above, where /a takes a second to answer. */
async function holdPageA() {
	const crawl = startOnFailingDisk({
		...routes,
		"/a": async () => {
			await Bun.sleep(1000);
			return routes["/a"]();
		},
	});
	await crawl.advanceTo(500);
	expect(crawl.requests.map(([, path]) => path)).toEqual(["/", "/a"]);
	return crawl;
}

test.serial.each([
	["the retry of a page", "UPDATE OF retries ON crawl_queue_items"],
	["a link", "INSERT ON crawl_queue_items"],
	["a shorter path", "UPDATE OF depth ON crawl_queue_items"],
	["the delay of a host", "INSERT ON crawl_domain_state"],
	["the result of a page", "INSERT ON crawl_terminal_urls"],
	["the text of a page", "INSERT ON pages"],
	["the counters", "UPDATE OF pages_scanned ON crawl_runs"],
	["the number of an event", "UPDATE OF event_sequence ON crawl_runs WHEN NEW.status = 'running'"],
])("a crawl that cannot save %s is interrupted and loses nothing", async (_, write) => {
	let isBusy = true;
	const leaf =
		(title: string, ...links: string[]) =>
		() =>
			page(title, links.map((path) => link(path)).join(" "));
	await using crawl = startOnFailingDisk(
		{
			"/": leaf("Home", "/b", "/a"),
			"/b": leaf("B", "/c"),
			"/c": leaf("C", "/d"),
			// Its retry comes when /d waits already, on a longer path.
			"/a": () => {
				if (!isBusy) return leaf("A", "/d", "/e")();
				isBusy = false;
				crawl.fail(write);
				return new Response("", { status: 503 });
			},
			"/d": leaf("D"),
			"/e": leaf("E"),
		},
		{ retryLimit: 1, crawlDepth: 3 },
	);
	expect(await crawl.finish()).toMatchObject({ ...interrupted, counters: { failureCount: 0 } });
	const requested = crawl.requests.length;
	await crawl.advanceTo(crawl.elapsed() + 60_000);
	expect(crawl.requests).toHaveLength(requested);

	const finished = crawl.results().map(({ url }) => new URL(url).pathname);
	crawl.repair();
	crawl.requests.length = 0;
	expect(await crawl.resumeToEnd()).toMatchObject({
		status: "completed",
		counters: { successCount: 6, failureCount: 0 },
	});
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(["/", "/a", "/b", "/c", "/d", "/e"]);
	for (const [, path] of crawl.requests) expect(finished).not.toContain(path);
});

test.serial(
	"a disk that fills up while a page is saved leaves a crawl that finishes once there is room",
	async () => {
		await using crawl = await holdPageA();
		const pages = crawl.db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count;
		crawl.db.query(`PRAGMA max_page_count = ${pages}`).get();
		expect(await crawl.finish()).toMatchObject({
			...interrupted,
			stopReason: "Storage failed: database or disk is full",
			counters: { pagesScanned: 1, successCount: 1 },
		});
		expect(crawl.pendingPaths().sort()).toEqual(["/a", "/b"]);

		crawl.db.query("PRAGMA max_page_count = 100000").get();
		expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
		expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
	},
);

test.serial("a crawl that has to make room for its next pages in vain is interrupted", async () => {
	await using crawl = startOnFailingDisk(routes);
	const { budget } = crawl.storage;
	const { reserve } = budget;
	budget.reserve = () => {
		throw new Error("disk I/O error");
	};
	expect(await crawl.finish()).toMatchObject({ ...interrupted, counters: { successCount: 1 } });
	budget.reserve = reserve;
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
});

test.serial(
	"a storage failure gives up the other open requests, and their pages wait",
	async () => {
		const silent = silentRoute();
		await using crawl = startOnFailingDisk(
			{
				"/": () => page("Home", link("https://slow.test/") + link("https://quick.test/")),
				"https://slow.test/": silent.route,
				"https://quick.test/": () => {
					crawl.fail("INSERT ON crawl_terminal_urls");
					return page("Quick", "text");
				},
			},
			{ followExternalLinks: true, maxConcurrentRequests: 2 },
		);
		expect(await crawl.finish()).toMatchObject({ ...interrupted, counters: { pagesScanned: 1 } });
		expect(crawl.elapsed()).toBeLessThan(1000);
		expect(silent.connections).toBe(0);
		expect(crawl.pending()).toMatchObject([
			{ url: "https://slow.test/", retries: 0 },
			{ url: "https://quick.test/", retries: 0 },
		]);
	},
);

test.serial(
	"a crawl that storage interrupted keeps that reason when the server shuts down",
	async () => {
		await using crawl = await holdPageA();
		const shutdown = Promise.withResolvers<void>();
		crawl.storage.repos.crawlItems.commitCompletedItem = () => {
			// The shutdown arrives before the crawl has saved its end.
			queueMicrotask(() => shutdown.resolve(crawl.manager.shutdownAll()));
			throw new Error("disk I/O error");
		};
		expect(await crawl.finish()).toMatchObject(interrupted);
		await shutdown.promise;
		expect(crawl.manager.get(crawl.id)).toMatchObject(interrupted);
	},
);

test.serial(
	"a crawl that cannot save even its end is interrupted once storage works again",
	async () => {
		await using crawl = await holdPageA();
		const { manager, id } = crawl;
		// A disk without a free byte refuses every write.
		const { crawlRuns, crawlItems } = crawl.storage.repos;
		const { transition } = crawlRuns;
		const { commitCompletedItem } = crawlItems;
		const refuse = () => {
			throw new Error("disk is full");
		};
		Object.assign(crawlRuns, { transition: refuse });
		Object.assign(crawlItems, { commitCompletedItem: refuse });
		await crawl.advanceTo(60_000);
		// Until then nobody else may touch the crawl or take the storage that it needs.
		expect(manager.get(id)?.status).toBe("running");
		expect(manager.resume(id).type).toBe("already-active");
		expect(crawl.storage.budget.usage().reservedBytes).toBeGreaterThan(0);

		Object.assign(crawlRuns, { transition });
		Object.assign(crawlItems, { commitCompletedItem });
		expect(await crawl.finish()).toMatchObject({
			...interrupted,
			stopReason: "Runtime settlement failed: disk is full",
			eventSequence: crawl.events.at(-1)?.sequence,
		});
		expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
		expect(storedPaths(crawl.storage, id)).toEqual(allPaths);
	},
);

test.serial("a pause that cannot be saved keeps the queue", async () => {
	await using crawl = await holdPageA();
	crawl.failStatus("paused");
	const stopped = crawl.manager.stop(crawl.id, "pause");
	await crawl.finish();
	expect(await stopped).toMatchObject({ crawl: interrupted });
	expect(crawl.pendingPaths()).toEqual(["/b"]);
	crawl.repair();
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
});

test.serial("a saved crawl survives a resume whose first write or read fails", async () => {
	await using crawl = startOnFailingDisk(routes);
	expect(await crawl.manager.stop(crawl.id)).toMatchObject({ crawl: { status: "paused" } });
	const saved = crawl.pendingPaths();
	expect(saved).not.toEqual([]);

	crawl.failStatus("starting");
	expect(await crawl.resumeToEnd()).toMatchObject(interrupted);
	crawl.repair();

	const { crawlQueue } = crawl.storage.repos;
	const { listPending } = crawlQueue;
	crawlQueue.listPending = () => {
		throw new Error("disk I/O error");
	};
	expect(await crawl.resumeToEnd()).toMatchObject(interrupted);
	crawlQueue.listPending = listPending;

	expect(crawl.pendingPaths()).toEqual(saved);
	expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
	expect(storedPaths(crawl.storage, crawl.id)).toEqual(allPaths);
});

test.serial(
	"a crawl whose last write fails completes on resume without another request",
	async () => {
		await using crawl = startOnFailingDisk({ "/": () => page("Only", "page") });
		crawl.failStatus("completed");
		expect(await crawl.finish()).toMatchObject(interrupted);
		crawl.repair();
		expect(await crawl.resumeToEnd()).toMatchObject({ status: "completed" });
		expect(crawl.requests).toHaveLength(1);
	},
);

test.serial(
	"a failed write during a request is not recorded as a failure of the page",
	async () => {
		await using crawl = startOnFailingDisk(
			{
				"/": () => redirect("https://other.test/"),
				// The crawl logs that it goes on without these rules, inside the request for the page.
				"https://other.test/robots.txt": () => {
					crawl.fail("UPDATE OF event_sequence ON crawl_runs WHEN NEW.status = 'running'");
					return new Response("busy", { status: 503 });
				},
				"https://other.test/": () => page("Other", "reached"),
			},
			{ respectRobots: true, followExternalLinks: true },
		);
		expect(await crawl.finish()).toMatchObject({ ...interrupted, counters: { pagesScanned: 0 } });
		crawl.repair();
		expect(await crawl.resumeToEnd()).toMatchObject({
			status: "completed",
			counters: { successCount: 1, failureCount: 0 },
		});
	},
);

test.serial("a force stop still discards the queue when a write fails meanwhile", async () => {
	await using crawl = await holdPageA();
	crawl.fail(`UPDATE OF event_sequence ON crawl_runs
		WHEN NEW.status = 'stopping' AND OLD.status = 'stopping'`);
	expect(await crawl.manager.stop(crawl.id, "force")).toMatchObject({
		crawl: { status: "stopped", stopReason: "Force stop requested" },
	});
	expect(crawl.pendingPaths()).toEqual([]);
});

test.serial(
	"a force stop whose end cannot be saved is stopped once storage works again",
	async () => {
		await using crawl = await holdPageA();
		crawl.failStatus("stopped");
		await expect(crawl.manager.stop(crawl.id, "force")).rejects.toThrow("disk I/O error");
		crawl.repair();
		expect(await crawl.finish()).toMatchObject({
			status: "stopped",
			resumable: false,
			stopReason: "Force stop requested",
		});
	},
);
