import { expect, test } from "bun:test";
import { type CrawlEventEnvelope, isCrawlEventEnvelope } from "../../../shared/contracts/index.js";
import { link, page, SITE } from "../../__tests__/crawlFixture.js";
import { getTestDatabase } from "../../__tests__/storageFixture.js";
import { startCrawl } from "../../__tests__/virtualCrawl.js";

type Crawl = ReturnType<typeof startCrawl>;

const site = {
	"/": () => page("Home", link("/missing") + link("/music")),
	"/missing": () => new Response("gone", { status: 404 }),
	"/music": () => page("Music", link("/single")),
	"/single": () => page("Single", "text"),
};

/** What the saved crawl holds of the things that an event tells. */
function savedCounterpart({ storage, id }: Crawl, { payload, type }: CrawlEventEnvelope) {
	const { crawlRuns, crawlItems, pages } = storage.repos;
	const run = crawlRuns.getById(id);
	const results = crawlItems.listResults(id);
	const { count, pages: savedPages } = pages.listSnapshot(id);
	return {
		sequence: run?.eventSequence,
		payload: {
			...("counters" in payload && { counters: run?.counters }),
			...("result" in payload && { result: results.at(-1) }),
			...(type === "crawl.page" && {
				...savedPages.find(({ url }) => url === payload.url),
				pageCount: count,
			}),
		},
	};
}

// A client that misses a number reads the saved crawl instead. So whatever an event tells is saved
// before, and every number is given once.
test.serial.each<[string, (crawl: Crawl) => void]>([
	["completed", () => {}],
	["paused", ({ manager, id }) => void manager.stop(id, "pause")],
	["stopped", ({ manager, id }) => void manager.stop(id, "force")],
])("every event of a crawl that ends as %s is numbered and already saved", async (status, end) => {
	await using crawl = startCrawl(site, { respectRobots: false });
	const { events, id } = crawl;
	const saved: unknown[] = [];
	const statuses: unknown[] = [];
	crawl.eventStream.subscribe(id, (event) => {
		saved.push(savedCounterpart(crawl, event));
		statuses.push(crawl.manager.get(id)?.status);
	});
	await crawl.advanceTo(300);
	end(crawl);
	const run = await crawl.finish();

	expect(events.filter((event) => !isCrawlEventEnvelope(event))).toEqual([]);
	expect(saved).toHaveLength(events.length);
	for (const [index, event] of events.entries())
		expect(event).toMatchObject(saved[index] as object);
	expect(events.map(({ sequence }) => sequence)).toEqual(events.map((_, index) => index + 1));
	expect(run).toMatchObject({ status, eventSequence: events.length });
	expect(events.slice(0, 2)).toMatchObject([
		{ type: "crawl.started", payload: { target: `${SITE}/`, resume: false } },
		{ type: "crawl.progress", payload: { counters: { pagesScanned: 0 } } },
	]);
	expect(events.at(-1)?.type).toBe(`crawl.${status}` as CrawlEventEnvelope["type"]);
	expect(statuses.at(-1)).toBe(status);
	expect(events.filter(({ type }) => type === "crawl.page")).toHaveLength(
		run.counters.successCount,
	);
});

test.serial.each([
	["at once", "UPDATE OF event_sequence ON crawl_runs WHEN NEW.status = 'running'"],
	["later, because its end cannot be saved either", "UPDATE ON crawl_runs"],
])("a client can tell that the result of a page never reached it, %s", async (_, write) => {
	await using crawl = startCrawl(site, { respectRobots: false });
	const { id, events } = crawl;
	const db = getTestDatabase(crawl.storage);
	crawl.eventStream.subscribe(id, ({ type }) => {
		if (type === "crawl.page")
			db.exec(`CREATE TRIGGER fault BEFORE ${write}
				BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
	});
	await crawl.advanceTo(5000);
	db.exec("DROP TRIGGER fault");
	const run = await crawl.finish();
	expect(run).toMatchObject({
		status: "interrupted",
		stopReason: expect.stringContaining("disk I/O error"),
		counters: { successCount: 1 },
	});
	expect(events.at(-1)?.type).toBe("crawl.page");
	expect(run.eventSequence).toBe(events.length + 1);
});

test.serial("a resumed crawl counts the time since it first started", async () => {
	await using crawl = startCrawl(site, { respectRobots: false });
	const { manager, id, events } = crawl;
	await manager.stop(id, "pause");
	getTestDatabase(crawl.storage)
		.query("UPDATE crawl_runs SET started_at = '2029-12-31 23:59:00' WHERE id = ?")
		.run(id);
	events.length = 0;
	manager.resume(id);
	await crawl.finish();
	expect(events[1]).toMatchObject({
		type: "crawl.progress",
		payload: { queue: { elapsedTime: 60 } },
	});
});
