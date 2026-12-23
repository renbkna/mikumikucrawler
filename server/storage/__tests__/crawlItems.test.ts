import { expect, test } from "bun:test";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage } from "../../__tests__/storageFixture.js";

const CRAWL = "crawl";
const page = {
	contentType: "text/html",
	contentLength: 1536,
	effectiveUrl: "https://item.example/final",
	title: "Item page",
	description: "Item description",
	content: "<main>Item</main>",
	mainContent: "Item",
	wordCount: 37,
	readingTime: 1,
	language: "en",
	mediaCount: 2,
	discoveredLinkCount: 3,
};
const success = {
	crawlId: CRAWL,
	url: "https://item.example/page",
	statusCode: 200,
	redirectUrl: "https://item.example/hop",
	responseMs: 50,
	outcome: "success",
	chargedDomain: "item.example",
	page,
	eventSequence: 7,
} as const;
const failure = {
	crawlId: CRAWL,
	statusCode: null,
	redirectUrl: null,
	responseMs: null,
	reason: "Fixture",
	effectiveUrl: null,
	outcome: "failure",
	chargedDomain: null,
	eventSequence: 8,
} as const;

/** A crawl of https://item.example/ with these paths in its queue. */
function createCrawl(...paths: string[]) {
	const storage = createInMemoryStorage();
	const target = "https://item.example/";
	storage.repos.crawlRuns.createRun(CRAWL, createCrawlOptionsFixture({ target, countMedia: true }));
	for (const name of paths)
		storage.repos.crawlQueue.enqueue(CRAWL, {
			url: target + name,
			parentUrl: target,
			depth: 2,
			retries: 1,
			availableAt: 0,
			domain: "item.example",
		});
	const { crawlItems, crawlQueue, crawlRuns, pages } = storage.repos;
	return {
		...storage.repos,
		saved: () => ({
			run: crawlRuns.getById(CRAWL),
			queue: crawlQueue.listPending(CRAWL),
			results: crawlItems.listResults(CRAWL),
			terminals: crawlItems.listTerminalUrls(CRAWL),
			pages: Array.from(pages.iterateForExport(CRAWL)),
		}),
		target,
		[Symbol.dispose]: () => storage.close(),
	};
}

test("a completed page moves from the queue to the results with everything known about it", () => {
	using crawl = createCrawl("page");
	const committed = crawl.crawlItems.commitCompletedItem(success);

	const counters = {
		pagesScanned: 1,
		successCount: 1,
		failureCount: 0,
		skippedCount: 0,
		linksFound: 3,
		mediaFiles: 2,
		totalDataKb: 1.5,
	};
	const result = {
		url: success.url,
		outcome: "success",
		parentUrl: crawl.target,
		depth: 2,
		retries: 1,
		effectiveUrl: page.effectiveUrl,
		redirectUrl: success.redirectUrl,
		statusCode: 200,
		responseMs: 50,
		linksFound: 3,
		reason: null,
	} as const;
	if (committed.type !== "page-persisted") throw new Error("Expected a saved page");
	expect(committed).toMatchObject({ counters, result, chargedDomain: "item.example" });

	expect(crawl.saved()).toMatchObject({
		run: { counters, eventSequence: 7 },
		queue: [{ url: crawl.target }],
		results: [result],
		terminals: [{ url: success.url, outcome: "success", chargedDomain: "item.example" }],
		pages: [{ id: committed.pageId, title: "Item page" }],
	});
	expect(crawl.pages.getContentById(CRAWL, committed.pageId)).toEqual({
		content: page.content,
		effectiveUrl: page.effectiveUrl,
	});
	expect(crawl.pages.listSnapshot(CRAWL)).toEqual({
		count: 1,
		pages: [
			{
				id: committed.pageId,
				url: success.url,
				title: page.title,
				description: page.description,
				domain: "item.example",
				contentType: page.contentType,
				details: { wordCount: 37, readingTime: 1, language: "en" },
			},
		],
	});
});

test("a page is saved only once and only from the queue", () => {
	using crawl = createCrawl("page");
	const { commitCompletedItem } = crawl.crawlItems;
	commitCompletedItem(success);
	const before = crawl.saved();

	expect(() =>
		commitCompletedItem({ ...success, page: { ...page, title: "Duplicate" }, eventSequence: 8 }),
	).toThrow(`Cannot complete non-pending crawl URL: ${success.url}`);
	const unknown = "https://item.example/never-queued";
	expect(() => commitCompletedItem({ ...failure, url: unknown })).toThrow(
		`Cannot complete non-pending crawl URL: ${unknown}`,
	);
	expect(() =>
		crawl.crawlQueue.enqueue(CRAWL, {
			url: success.url,
			depth: 0,
			retries: 0,
			availableAt: 0,
			domain: "item.example",
		}),
	).toThrow("cannot queue a terminal crawl URL");
	expect(crawl.saved()).toEqual(before);
});

test.each([
	["a page value", "CHECK constraint", { page: { ...page, wordCount: -1 } }],
	["the charged host", "Invalid charged domain", { chargedDomain: "invalid/domain" }],
	["the event number, which is written last", "CHECK constraint", { eventSequence: -1 }],
])("a page is not saved in part when %s is refused", (_, reason, refused) => {
	using crawl = createCrawl("page");
	const before = crawl.saved();
	expect(() => crawl.crawlItems.commitCompletedItem({ ...success, ...refused })).toThrow(reason);
	expect(crawl.saved()).toEqual(before);
	expect(crawl.search.search(CRAWL, "Item", 1).count).toBe(0);
	expect(crawl.crawlItems.commitCompletedItem(success).type).toBe("page-persisted");
});

test("outcomes come back in the order they were saved, each with the host it is charged to", () => {
	using crawl = createCrawl("z-skip", "a-failure", "b-redirected");
	const outcomes = [
		{ url: `${crawl.target}z-skip`, outcome: "skip", chargedDomain: "item.example" },
		{ url: `${crawl.target}a-failure`, outcome: "failure", chargedDomain: null },
		{ url: `${crawl.target}b-redirected`, outcome: "failure", chargedDomain: "other.example" },
	] as const;
	for (const outcome of outcomes) {
		const committed = crawl.crawlItems.commitCompletedItem({ ...failure, ...outcome });
		expect(committed).toMatchObject({ type: "no-page", ...outcome });
	}
	expect(crawl.saved()).toMatchObject({
		run: { counters: { pagesScanned: 3, failureCount: 2, skippedCount: 1 } },
		terminals: outcomes,
		results: outcomes.map(({ url, outcome }) => ({ url, outcome, reason: "Fixture" })),
		pages: [],
	});
});
