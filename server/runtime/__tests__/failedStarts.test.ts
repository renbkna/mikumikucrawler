import { expect, test } from "bun:test";
import { crawlOptions, ended, page, startScenario } from "../../__tests__/crawlFixture.js";
import { getTestDatabase } from "../../__tests__/storageFixture.js";

const site = { "/": () => page("Home", "text") };
const options = crawlOptions({ respectRobots: false });

/** A crawl that an earlier server paused, with its database. */
function startWithPausedCrawl() {
	const server = startScenario(site);
	const { crawlRuns } = server.storage.repos;
	crawlRuns.createRun("saved", options);
	crawlRuns.transition("saved", "paused", { stopReason: "Pause requested", eventSequence: 7 });
	return Object.assign(server, { db: getTestDatabase(server.storage) });
}

test("a crawl that storage fails to start leaves nothing behind, and its ID can be used again", async () => {
	await using server = startScenario(site);
	const { manager, storage } = server;
	const { budget } = storage;
	const { reserve } = budget;
	budget.reserve = (...request) => {
		reserve.apply(budget, request);
		throw new Error("disk I/O error");
	};
	expect(() => manager.create("new", options)).toThrow("disk I/O error");
	expect(manager.get("new")).toBeNull();
	expect(manager.activeRuntimeCount).toBe(0);
	expect(budget.usage().reservedBytes).toBe(0);

	budget.reserve = reserve;
	manager.create("new", options);
	expect(await ended(server, "new")).toMatchObject({ status: "completed" });
});

test("a crawl that started goes on when its answer cannot be read, and a repeated request finds it", async () => {
	await using server = startScenario(site);
	const { manager, storage } = server;
	const { crawlRuns } = storage.repos;
	const { getById } = crawlRuns;
	crawlRuns.getById = (id) => {
		if (manager.activeRuntimeCount > 0) throw new Error("disk I/O error");
		return getById(id);
	};
	expect(() => manager.create("new", options)).toThrow("disk I/O error");
	crawlRuns.getById = getById;
	expect(manager.create("new", options).id).toBe("new");
	expect(await ended(server, "new")).toMatchObject({ status: "completed" });
	expect(server.requested).toEqual(["/"]);
});

test("a crawl whose saved host times are damaged cannot be resumed and stays as it is", async () => {
	await using server = startWithPausedCrawl();
	const { manager, storage, db } = server;
	db.exec(
		"INSERT INTO crawl_domain_state VALUES ('saved', 'Site.Test', 200, 0, CURRENT_TIMESTAMP)",
	);
	const saved = manager.get("saved");
	expect(() => manager.resume("saved")).toThrow("persisted hostname: Site.Test");
	expect(manager.get("saved")).toEqual(saved);
	expect(manager.activeRuntimeCount).toBe(0);
	expect(storage.budget.usage().reservedBytes).toBe(0);
});

test("a crawl whose saved queue is damaged fails without a request and says why", async () => {
	await using server = startWithPausedCrawl();
	const { manager, eventStream } = server;
	server.db.exec("UPDATE crawl_queue_items SET depth = 9");
	const events: unknown[] = [];
	eventStream.subscribe("saved", (event) => events.push(event));
	manager.resume("saved");
	const reason = "Cannot restore queued depth outside crawl policy: 9";
	const failed = await ended(server, "saved");
	expect(failed).toMatchObject({ status: "failed", stopReason: reason, eventSequence: 8 });
	expect(events).toMatchObject([
		{
			type: "crawl.failed",
			sequence: 8,
			payload: { error: reason, counters: failed?.counters },
		},
	]);
	expect(server.requested).toEqual([]);
});
