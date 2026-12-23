import { expect, test } from "bun:test";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";

test("page observations expose neither an independent writer nor same-run cache authority", () => {
	const storage = createInMemoryStorage();

	expect(storage.repos.pages).not.toHaveProperty("save");
	expect(storage.repos.pages).not.toHaveProperty("getHeaders");
	expect(storage.repos.pages).not.toHaveProperty("getLinksByPageUrl");
	expect(storage.repos.pages).not.toHaveProperty("getDiscoveredLinkCountByPageUrl");
});

test("export rows expose camelCase fields expected by the API layer", () => {
	const storage = createInMemoryStorage();
	const created = storage.repos.crawlRuns.createRun(
		"crawl-export",
		createCrawlOptionsFixture({ target: "https://export.example" }),
	);

	persistPageFixture(storage, {
		crawlId: created.id,
		url: "https://export.example/page",
		title: "Exported page",
		description: "Export description",
		content: "Export body",
	});

	const rows = Array.from(storage.repos.pages.iterateForExport(created.id));
	const [row] = rows;
	if (!row) throw new Error("Expected an exported row");
	expect(rows).toHaveLength(1);
	expect(row.contentType).toBe("text/html");
	expect(typeof row.crawledAt).toBe("string");
	expect(row.crawledAt.length).toBeGreaterThan(0);
	expect(row).not.toHaveProperty("content_type");
	expect(row).not.toHaveProperty("crawled_at");
});

test("overlapping exports keep independent membership and permit writes between pulls", () => {
	const storage = createInMemoryStorage();
	try {
		for (const crawlId of ["alpha", "beta"]) {
			storage.repos.crawlRuns.createRun(crawlId, createCrawlOptionsFixture());
			for (let index = 0; index < 3; index++) {
				persistPageFixture(storage, {
					crawlId,
					url: `https://${crawlId}.example/${index}`,
					content: "body",
				});
			}
		}
		const expected = Array.from(storage.repos.pages.iterateForExport("alpha"));
		const first = storage.repos.pages.iterateForExport("alpha");
		const second = storage.repos.pages.iterateForExport("alpha");
		const other = storage.repos.pages.iterateForExport("beta");
		const csv = storage.repos.pages.iterateForExport("alpha", { includeContent: false });
		expect(first.next().value).toEqual(expected[0]);
		expect(second.next().value).toEqual(expected[0]);
		expect(other.next().value?.url).toBe("https://beta.example/2");
		expect(csv.next().value).toEqual({ ...expected[0], content: null });
		second.return?.();
		other.return?.();
		csv.return?.();
		persistPageFixture(storage, { crawlId: "alpha", url: "https://alpha.example/later" });
		expect(Array.from(first)).toEqual(expected.slice(1));
		expect(Array.from(storage.repos.pages.iterateForExport("alpha"))).toHaveLength(4);
	} finally {
		storage.close();
	}
});

test("export fails if deletion removes an unread page instead of silently truncating", () => {
	const storage = createInMemoryStorage();
	try {
		storage.repos.crawlRuns.createRun("deleted", createCrawlOptionsFixture());
		for (let index = 0; index < 3; index++) {
			persistPageFixture(storage, { crawlId: "deleted", url: `https://example.com/${index}` });
		}
		const rows = storage.repos.pages.iterateForExport("deleted");
		expect(rows.next().done).toBe(false);
		storage.repos.crawlRuns.deleteRun("deleted");
		expect(() => rows.next()).toThrow("deleted during export");
	} finally {
		storage.close();
	}
});

test("summary projection omits absent measurements and rejects fractional word counts", () => {
	const storage = createInMemoryStorage();
	try {
		const { id, target } = storage.repos.crawlRuns.createRun(
			"metrics",
			createCrawlOptionsFixture(),
		);
		const pageId = persistPageFixture(storage, { crawlId: id, url: target });
		const db = getTestDatabase(storage);
		db.run("UPDATE pages SET word_count=NULL, reading_time=NULL, language=NULL WHERE id=?", [
			pageId,
		]);
		expect(storage.repos.pages.listSnapshot(id).pages[0]?.details).toEqual({});
		db.run("UPDATE pages SET word_count=1.5 WHERE id=?", [pageId]);
		expect(() => storage.repos.pages.listSnapshot(id)).toThrow("Stored page details");
	} finally {
		storage.close();
	}
});
