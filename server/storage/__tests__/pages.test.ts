import { expect, test } from "bun:test";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";

test.each([
	["<main>Page text</main>", "Page text", "Page text"],
	[null, "Page text", "Page text"],
	['{"no": "readable text"}', "", '{"no": "readable text"}'],
])("a page saved as %j is exported with its text", (source, mainContent, content) => {
	using storage = createInMemoryStorage();
	const { id: crawlId } = storage.repos.crawlRuns.createRun("export", createCrawlOptionsFixture());
	const saved = {
		url: "https://export.example/page",
		title: "Exported page",
		description: "Export description",
		contentType: "text/plain",
	};
	const id = persistPageFixture(storage, { crawlId, ...saved, content: source, mainContent });

	expect(Array.from(storage.repos.pages.iterateForExport(crawlId))).toEqual([
		{
			id,
			...saved,
			content,
			domain: "export.example",
			crawledAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
		},
	]);
});

test("the pages of one crawl cannot be read through another", () => {
	using storage = createInMemoryStorage();
	const { crawlRuns, pages } = storage.repos;
	const [own = 0, foreign = 0] = ["own", "foreign"].map((crawlId) => {
		const { target: url } = crawlRuns.createRun(crawlId, createCrawlOptionsFixture());
		return persistPageFixture(storage, { crawlId, url, content: crawlId });
	});
	expect(pages.listSnapshot("own")).toMatchObject({ count: 1, pages: [{ id: own }] });
	expect(pages.getContentById("own", own)?.content).toBe("own");
	expect(pages.getContentById("own", foreign)).toBeNull();
});

test("overlapping exports keep independent membership and permit writes between pulls", () => {
	using storage = createInMemoryStorage();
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
});

test("export fails if deletion removes an unread page instead of silently truncating", () => {
	using storage = createInMemoryStorage();
	storage.repos.crawlRuns.createRun("deleted", createCrawlOptionsFixture());
	for (let index = 0; index < 3; index++) {
		persistPageFixture(storage, { crawlId: "deleted", url: `https://example.com/${index}` });
	}
	const rows = storage.repos.pages.iterateForExport("deleted");
	expect(rows.next().done).toBe(false);
	storage.repos.crawlRuns.deleteRun("deleted");
	expect(() => rows.next()).toThrow("deleted during export");
});

test("summary projection omits absent measurements and rejects fractional word counts", () => {
	using storage = createInMemoryStorage();
	const { id, target } = storage.repos.crawlRuns.createRun("metrics", createCrawlOptionsFixture());
	const pageId = persistPageFixture(storage, { crawlId: id, url: target });
	const db = getTestDatabase(storage);
	db.run("UPDATE pages SET word_count=NULL, reading_time=NULL, language=NULL WHERE id=?", [pageId]);
	expect(storage.repos.pages.listSnapshot(id).pages[0]?.details).toEqual({});
	db.run("UPDATE pages SET word_count=1.5 WHERE id=?", [pageId]);
	expect(() => storage.repos.pages.listSnapshot(id)).toThrow("Stored page details");
});
