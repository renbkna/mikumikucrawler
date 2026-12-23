import { expect, test } from "bun:test";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";

test("item completion owns exact typed aggregates and terminal cleanup owns resume replicas", () => {
	const storage = createInMemoryStorage();
	storage.repos.crawlRuns.createRun(
		"crawl-typed",
		createCrawlOptionsFixture({ target: "https://typed.example" }),
	);
	storage.repos.crawlDomainState.upsert("crawl-typed", {
		delayKey: "https://typed.example",
		delayMs: 250,
		nextAllowedAt: 1_000,
	});
	const committed = storage.repos.crawlItems.commitCompletedItem({
		crawlId: "crawl-typed",
		url: "https://typed.example/",
		statusCode: 200,
		redirectUrl: null,
		responseMs: 50,
		outcome: "success",
		chargedDomain: "typed.example",
		page: {
			contentType: "text/html",
			contentLength: 1_536,
			effectiveUrl: "https://typed.example/",
			title: "Typed aggregate",
			description: "",
			content: "<main>Typed aggregate</main>",
			mainContent: "Typed aggregate",
			wordCount: 0,
			readingTime: 0,
			language: "unknown",
			mediaCount: 0,
			discoveredLinkCount: 0,
		},
		eventSequence: 4,
	});

	expect(committed.counters.totalDataKb).toBe(1.5);
	storage.repos.crawlRuns.transition("crawl-typed", "completed", {
		stopReason: null,
		eventSequence: 5,
	});

	const loaded = storage.repos.crawlRuns.getById("crawl-typed");
	expect(loaded?.counters).toEqual({
		pagesScanned: 1,
		successCount: 1,
		failureCount: 0,
		skippedCount: 0,
		linksFound: 0,
		mediaFiles: 0,
		totalDataKb: 1.5,
	});
	expect(storage.repos.crawlQueue.listPending("crawl-typed")).toEqual([]);
	expect(storage.repos.crawlItems.listResults("crawl-typed")).toEqual([committed.result]);
	expect(committed.result).toMatchObject({
		outcome: "success",
		depth: 0,
		redirectUrl: null,
		responseMs: 50,
		statusCode: 200,
	});
	expect(storage.repos.crawlDomainState.listByCrawlId("crawl-typed")).toEqual([]);
});

test("item completion commits once and rejects duplicate page rewrites transactionally", () => {
	const storage = createInMemoryStorage();
	storage.repos.crawlRuns.createRun(
		"crawl-item",
		createCrawlOptionsFixture({ target: "https://item.example/page" }),
	);
	expect(storage.repos.crawlQueue.listPending("crawl-item")).toEqual([
		expect.objectContaining({ url: "https://item.example/page" }),
	]);
	const page = {
		contentType: "text/html",
		contentLength: 2048,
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
	const result = storage.repos.crawlItems.commitCompletedItem({
		crawlId: "crawl-item",
		url: "https://item.example/page",
		statusCode: 200,
		redirectUrl: "https://item.example/hop",
		responseMs: 50,
		outcome: "success",
		chargedDomain: "item.example",
		page,
		eventSequence: 7,
	});

	expect(result.type).toBe("page-persisted");
	if (result.type !== "page-persisted") {
		throw new Error("Expected the page-persisted completion variant");
	}
	expect(result.pageId).toBeGreaterThan(0);
	expect(storage.repos.pages.listSnapshot("crawl-item").count).toBe(result.counters.successCount);
	expect(result.counters).toEqual({
		pagesScanned: 1,
		successCount: 1,
		failureCount: 0,
		skippedCount: 0,
		linksFound: 3,
		mediaFiles: 2,
		totalDataKb: 2,
	});
	expect(Array.from(storage.repos.pages.iterateForExport("crawl-item"))).toHaveLength(1);
	expect(storage.repos.pages.listSnapshot("crawl-item").pages[0]?.details).toEqual({
		wordCount: 37,
		readingTime: 1,
		language: "en",
	});
	expect(storage.repos.pages.getContentById("crawl-item", result.pageId)).toEqual({
		content: page.content,
		effectiveUrl: page.effectiveUrl,
	});
	expect(storage.repos.pages.listSnapshot("crawl-item").pages[0]).toMatchObject({
		title: page.title,
		description: page.description,
		domain: "item.example",
		url: "https://item.example/page",
		contentType: page.contentType,
	});
	expect(storage.repos.crawlItems.listResults("crawl-item")).toEqual([
		{
			url: "https://item.example/page",
			outcome: "success",
			parentUrl: null,
			depth: 0,
			retries: 0,
			effectiveUrl: page.effectiveUrl,
			redirectUrl: "https://item.example/hop",
			statusCode: 200,
			responseMs: 50,
			linksFound: 3,
			reason: null,
		},
	]);
	expect(storage.repos.crawlItems.listTerminalUrls("crawl-item")).toEqual([
		{
			url: "https://item.example/page",
			outcome: "success",
			chargedDomain: "item.example",
		},
	]);
	expect(storage.repos.crawlQueue.listPending("crawl-item")).toEqual([]);
	expect(storage.repos.crawlRuns.getById("crawl-item")?.eventSequence).toBe(7);

	expect(() =>
		storage.repos.crawlQueue.enqueue("crawl-item", {
			url: "https://item.example/page",
			depth: 0,
			retries: 0,
			availableAt: 0,
			domain: "item.example",
		}),
	).toThrow("cannot queue a terminal crawl URL");
	expect(() =>
		storage.repos.crawlItems.commitCompletedItem({
			crawlId: "crawl-item",
			url: "https://item.example/page",
			statusCode: 200,
			redirectUrl: null,
			responseMs: 50,
			outcome: "success",
			chargedDomain: "item.example",
			page: { ...page, title: "Duplicate item page" },
			eventSequence: 8,
		}),
	).toThrow();
	expect(() =>
		storage.repos.crawlItems.commitCompletedItem({
			crawlId: "crawl-item",
			url: "https://item.example/never-queued",
			statusCode: null,
			redirectUrl: null,
			responseMs: null,
			reason: "Fixture",
			effectiveUrl: null,
			outcome: "failure",
			chargedDomain: "item.example",
			eventSequence: 8,
		}),
	).toThrow("Cannot complete non-pending crawl URL: https://item.example/never-queued");

	expect(storage.repos.crawlQueue.listPending("crawl-item")).toEqual([]);
	expect(storage.repos.crawlRuns.getById("crawl-item")?.eventSequence).toBe(7);
	expect(Array.from(storage.repos.pages.iterateForExport("crawl-item"))).toEqual([
		expect.objectContaining({ id: result.pageId, title: "Item page" }),
	]);
	expect(storage.repos.crawlItems.listTerminalUrls("crawl-item")).toEqual([
		{
			url: "https://item.example/page",
			outcome: "success",
			chargedDomain: "item.example",
		},
	]);
});

test("one charged hostname represents a domain charge and null represents no charge", () => {
	const storage = createInMemoryStorage();
	try {
		const id = "charge-contract";
		const { crawlItems, crawlRuns } = storage.repos;
		const { target } = crawlRuns.createRun(id, createCrawlOptionsFixture());
		expect(() =>
			crawlItems.commitCompletedItem({
				crawlId: id,
				url: target,
				statusCode: null,
				redirectUrl: null,
				responseMs: null,
				reason: "Fixture",
				effectiveUrl: null,
				outcome: "failure",
				chargedDomain: "invalid/domain",
				eventSequence: 0,
			}),
		).toThrow("Invalid charged domain");
		const commit = crawlItems.commitCompletedItem({
			crawlId: id,
			url: target,
			statusCode: null,
			redirectUrl: null,
			responseMs: null,
			reason: "Fixture",
			effectiveUrl: null,
			outcome: "failure",
			chargedDomain: "redirect.example",
			eventSequence: 0,
		});
		expect(commit).toMatchObject({
			url: target,
			outcome: "failure",
			chargedDomain: "redirect.example",
		});
		expect(crawlItems.listTerminalUrls(id)).toEqual([
			{ url: target, outcome: "failure", chargedDomain: "redirect.example" },
		]);
		const db = getTestDatabase(storage);
		expect(() => db.exec("UPDATE crawl_terminal_urls SET charged_domain=''")).toThrow(
			"CHECK constraint",
		);
		db.exec("UPDATE crawl_terminal_urls SET charged_domain=NULL");
		expect(crawlItems.listTerminalUrls(id)).toEqual([
			{ url: target, outcome: "failure", chargedDomain: null },
		]);
	} finally {
		storage.close();
	}
});

test("terminal URL restore order follows insertion sequence inside one timestamp", () => {
	const storage = createInMemoryStorage();
	storage.repos.crawlRuns.createRun(
		"crawl-terminal-order",
		createCrawlOptionsFixture({ target: "https://order.example" }),
	);

	for (const path of ["z-skip", "a-failure"]) {
		storage.repos.crawlQueue.enqueue("crawl-terminal-order", {
			url: `https://order.example/${path}`,
			depth: 0,
			retries: 0,
			availableAt: 0,
			domain: "order.example",
		});
	}
	storage.repos.crawlItems.commitCompletedItem({
		crawlId: "crawl-terminal-order",
		url: "https://order.example/z-skip",
		statusCode: null,
		redirectUrl: null,
		responseMs: null,
		reason: "Fixture",
		effectiveUrl: null,
		outcome: "skip",
		chargedDomain: "order.example",
		eventSequence: 1,
	});
	storage.repos.crawlItems.commitCompletedItem({
		crawlId: "crawl-terminal-order",
		url: "https://order.example/a-failure",
		statusCode: null,
		redirectUrl: null,
		responseMs: null,
		reason: "Fixture",
		effectiveUrl: null,
		outcome: "failure",
		chargedDomain: null,
		eventSequence: 2,
	});

	expect(storage.repos.crawlItems.listTerminalUrls("crawl-terminal-order")).toEqual([
		{
			url: "https://order.example/z-skip",
			outcome: "skip",
			chargedDomain: "order.example",
		},
		{
			url: "https://order.example/a-failure",
			outcome: "failure",
			chargedDomain: null,
		},
	]);
});

test("item completion rolls back terminal and page inserts when a later projection fails", () => {
	const storage = createInMemoryStorage();
	storage.repos.crawlRuns.createRun(
		"crawl-item-rollback",
		createCrawlOptionsFixture({ target: "https://rollback.example" }),
	);
	storage.repos.crawlQueue.enqueue("crawl-item-rollback", {
		url: "https://rollback.example/page",
		depth: 0,
		retries: 0,
		availableAt: 0,
		domain: "rollback.example",
	});

	expect(() =>
		storage.repos.crawlItems.commitCompletedItem({
			crawlId: "crawl-item-rollback",
			url: "https://rollback.example/page",
			statusCode: 200,
			redirectUrl: null,
			responseMs: 50,
			outcome: "success",
			chargedDomain: "rollback.example",
			page: {
				contentType: "text/html",
				contentLength: 100,
				effectiveUrl: "https://rollback.example/page",
				title: "Rollback page",
				description: "",
				content: "<main>Rollback</main>",
				mainContent: "Rollback",
				wordCount: 0,
				readingTime: 0,
				language: "unknown",
				mediaCount: 0,
				discoveredLinkCount: 0,
			},
			eventSequence: -1,
		}),
	).toThrow();

	expect(Array.from(storage.repos.pages.iterateForExport("crawl-item-rollback"))).toEqual([]);
	expect(storage.repos.crawlItems.listTerminalUrls("crawl-item-rollback")).toEqual([]);
	expect(
		storage.repos.crawlQueue.listPending("crawl-item-rollback").map((item) => item.url),
	).toEqual(["https://rollback.example/", "https://rollback.example/page"]);
	expect(storage.repos.crawlRuns.getById("crawl-item-rollback")?.eventSequence).toBe(0);
});
