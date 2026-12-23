import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCrawlExportResponse } from "../domain/export/CrawlExportService.js";
import { CrawlManager } from "../runtime/CrawlManager.js";
import { EventStream } from "../runtime/EventStream.js";
import { createStorage } from "../storage/db.js";
import { htmlResponse, silentLogger, waitFor } from "./runtimeFixture.js";

// The 2.0.0 release wrote this database with its own manager and storage: one completed
// crawl, one paused crawl and one that a shutdown interrupted. It must never be regenerated
// by newer code.
const RELEASE_DATABASE = path.join(import.meta.dir, "fixtures", "crawls-2.0.0.db.gz");
const COMPLETED = "00000000-0000-4000-8000-000000000001";
const PAUSED = "00000000-0000-4000-8000-000000000002";
const INTERRUPTED = "00000000-0000-4000-8000-000000000003";
const urls = (...paths: string[]) => paths.map((name) => `https://saved.test${name}`);

async function openReleaseDatabase() {
	const directory = mkdtempDisposableSync(path.join(tmpdir(), "miku-2.0.0-"));
	const file = path.join(directory.path, "crawler.db");
	await Bun.write(file, Bun.gunzipSync(await Bun.file(RELEASE_DATABASE).bytes()));
	const storage = createStorage(file);
	return {
		...storage,
		[Symbol.dispose]() {
			storage.close();
			directory[Symbol.dispose]();
		},
	};
}

test("a crawl saved by 2.0.0 can be recovered, read, searched and exported", async () => {
	using storage = await openReleaseDatabase();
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

	const exported = await createCrawlExportResponse(
		COMPLETED,
		pages.iterateForExport(COMPLETED),
		"json",
	).json();
	expect(exported).toHaveLength(4);
	expect(exported).toContainEqual(
		expect.objectContaining({
			url: "https://saved.test/data.json?v=1",
			content: '{"id": 12345678901234567890, "singer": "Miku"}',
		}),
	);
});

test("paused and interrupted crawls saved by 2.0.0 finish without repeating a page", async () => {
	using storage = await openReleaseDatabase();
	const { crawlRuns, pages } = storage.repos;
	expect(
		crawlRuns
			.listResumable(10)
			.map(({ id, status }) => [id, status])
			.sort(),
	).toEqual([
		[PAUSED, "paused"],
		[INTERRUPTED, "interrupted"],
	]);

	const requested: string[] = [];
	const manager = new CrawlManager({
		logger: silentLogger,
		repos: storage.repos,
		eventStream: new EventStream(),
		httpClient: {
			fetch: async ({ url }) => {
				if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow:\n");
				requested.push(url);
				return htmlResponse(`Resumed ${url}`);
			},
		},
		storageBudget: storage.budget,
	});
	const finish = async (id: string) => {
		requested.length = 0;
		expect(manager.resume(id).type).toBe("resumed");
		await waitFor(
			() => crawlRuns.getById(id)?.status,
			(status) => status === "completed",
		);
		return Array.from(pages.iterateForExport(id), ({ url }) => url).sort();
	};

	expect(await finish(PAUSED)).toEqual(urls("/long", "/one", "/three", "/two"));
	expect(requested).toEqual(urls("/two", "/three"));
	expect(await finish(INTERRUPTED)).toEqual(urls("/long", "/one", "/three", "/two"));
	expect(requested).toEqual(urls("/one", "/two", "/three"));
});
