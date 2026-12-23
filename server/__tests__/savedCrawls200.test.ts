import { expect, test } from "bun:test";
import { createCrawlExportResponse } from "../domain/export/CrawlExportService.js";
import type { Storage } from "../storage/db.js";
import { ended, page, startScenario } from "./crawlFixture.js";
import { copyReleaseDatabase, openReleaseDatabase } from "./releaseFixture.js";
import { createStorageFixture } from "./storageFixture.js";

// The 2.0.0 release wrote this database with its own manager and storage: one completed
// crawl, one paused crawl and one that a shutdown interrupted. It must never be regenerated
// by newer code, and neither must the one below.
const RELEASE_DATABASE = "crawls-2.0.0.db.gz";
const COMPLETED = "00000000-0000-4000-8000-000000000001";
const PAUSED = "00000000-0000-4000-8000-000000000002";
const INTERRUPTED = "00000000-0000-4000-8000-000000000003";
const urls = (...paths: string[]) => paths.map((name) => `https://saved.test${name}`);

test("a crawl saved by 2.0.0 can be recovered, read, searched and exported", async () => {
	using storage = await openReleaseDatabase(RELEASE_DATABASE);
	const { crawlRuns, crawlItems, pages, search } = storage.repos;

	expect(crawlRuns.getById(COMPLETED)).toMatchObject({
		status: "completed",
		target: "https://saved.test/",
		counters: { pagesScanned: 6, successCount: 4, failureCount: 1, skippedCount: 1 },
	});
	expect(
		crawlItems
			.listResults(COMPLETED)
			.map(({ url, outcome, redirectUrl }) => [new URL(url).pathname, outcome, redirectUrl]),
	).toEqual([
		["/", "success", null],
		["/melody", "success", null],
		["/data.json", "success", null],
		["/old", "success", "https://saved.test/new"],
		["/missing", "failure", null],
		["/noindex", "skip", null],
	]);

	const snapshot = pages.listSnapshot(COMPLETED);
	expect(snapshot.count).toBe(4);
	const melody = snapshot.pages.find((page) => page.url.endsWith("/melody"));
	expect(melody?.title).toBe("Melody 初音ミク");
	expect(pages.getContentById(COMPLETED, melody?.id ?? 0)?.content).toContain("“quotes”");
	expect(search.search(COMPLETED, "leeks", 10).results.map(({ url }) => url)).toEqual(
		urls("/melody"),
	);

	const exported = await createCrawlExportResponse(COMPLETED, "json", (options) =>
		pages.iterateForExport(COMPLETED, options),
	).json();
	expect(exported).toHaveLength(4);
	expect(exported).toContainEqual(
		expect.objectContaining({
			url: "https://saved.test/data.json?v=1",
			content: '{"id": 12345678901234567890, "singer": "Miku"}',
		}),
	);
});

/** Resumes a saved crawl on its site and returns what it asked for and which pages it has then. */
async function finish(site: ReturnType<typeof startScenario>, id: string) {
	const { manager, requested, storage } = site;
	requested.length = 0;
	expect(manager.resume(id).type).toBe("resumed");
	expect(await ended(site, id)).toMatchObject({ status: "completed" });
	return {
		requested: requested.filter((url) => !url.endsWith("/robots.txt")),
		pages: Array.from(storage.repos.pages.iterateForExport(id), ({ url }) => url).sort(),
	};
}

const startSavedSite = (storage: Storage) =>
	startScenario(
		Object.fromEntries(urls("/one", "/two", "/three").map((url) => [url, () => page(url, "text")])),
		storage,
	);

test("paused and interrupted crawls saved by 2.0.0 finish without repeating a page", async () => {
	using storage = await openReleaseDatabase(RELEASE_DATABASE);
	await using site = startSavedSite(storage);
	expect(
		storage.repos.crawlRuns
			.listResumable(10)
			.map(({ id, status }) => [id, status])
			.sort(),
	).toEqual([
		[PAUSED, "paused"],
		[INTERRUPTED, "interrupted"],
	]);

	const pages = urls("/long", "/one", "/three", "/two");
	expect(await finish(site, PAUSED)).toEqual({ requested: urls("/two", "/three"), pages });
	expect(await finish(site, INTERRUPTED)).toEqual({
		requested: urls("/one", "/two", "/three"),
		pages,
	});
});

// SIGKILL ended the 2.0.0 server that wrote this database, while its crawl waited for /two. All of
// the crawl is still in the log of the database.
test("a crawl that ran when 2.0.0 was killed comes back as interrupted and finishes", async () => {
	using storage = await openReleaseDatabase("killed-2.0.0.db.gz", "killed-2.0.0-log.gz");
	await using site = startSavedSite(storage);
	const id = "00000000-0000-4000-8000-000000000005";
	expect(site.manager.get(id)?.status).toBe("running");
	site.manager.recoverOrphanedActiveCrawls();
	expect(site.manager.get(id)).toMatchObject({
		status: "interrupted",
		resumable: true,
		counters: { pagesScanned: 2, successCount: 2 },
	});
	expect(await finish(site, id)).toEqual({
		requested: urls("/two", "/three"),
		pages: urls("/long", "/one", "/three", "/two"),
	});
});

test("deleting a crawl saved by 2.0.0 removes all of it for good and nothing else", async () => {
	using file = await copyReleaseDatabase(RELEASE_DATABASE);
	const read = ({ repos }: Storage, id: string) => ({
		run: repos.crawlRuns.getById(id),
		results: repos.crawlItems.listResults(id),
		pages: repos.pages.listSnapshot(id),
		queue: repos.crawlQueue.listPending(id),
		hosts: repos.crawlDomainState.listByCrawlId(id),
		found: repos.search.search(id, "saved", 10),
	});
	const nothing = {
		run: null,
		results: [],
		pages: { pages: [], count: 0 },
		queue: [],
		hosts: [],
		found: { count: 0, results: [] },
	};
	let interrupted: ReturnType<typeof read>;
	{
		const storage = createStorageFixture(file.path);
		await using site = startSavedSite(storage);
		interrupted = read(storage, INTERRUPTED);
		expect(interrupted.found.count).toBeGreaterThan(0);
		for (const id of [COMPLETED, PAUSED]) {
			expect(site.manager.delete(id)).toEqual({ type: "deleted" });
			expect(read(storage, id)).toEqual(nothing);
		}
	}
	using reopened = createStorageFixture(file.path);
	for (const id of [COMPLETED, PAUSED]) expect(read(reopened, id)).toEqual(nothing);
	expect(read(reopened, INTERRUPTED)).toEqual(interrupted);
});
