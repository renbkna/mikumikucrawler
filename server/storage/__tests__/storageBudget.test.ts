import { afterEach, beforeEach, expect, test } from "bun:test";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";
import { DurableStorageBudget, DurableStorageCapacityError } from "../DurableStorageBudget.js";
import type { Storage } from "../db.js";

const PAGE_BYTES = 64 * 1024;
let storage: Storage;
let word = 0;

beforeEach(() => {
	storage = createInMemoryStorage();
});
afterEach(() => storage.close());

/** Saves one page whose words occur nowhere else, so that its search index is as large as its text. */
function saveRun(id: string, status: "completed" | "paused") {
	const { target } = storage.repos.crawlRuns.createRun(id, createCrawlOptionsFixture());
	const words = Array.from({ length: 50_000 }, () => (word++).toString(36).padStart(9, "word"));
	persistPageFixture(storage, {
		crawlId: id,
		url: target,
		mainContent: `${id} ${words.join(" ")}`,
	});
	storage.repos.crawlRuns.transition(id, status, { stopReason: null, eventSequence: 1 });
}

/** A budget of which the saved runs use the given share. */
function filledBudget(used = 2 / 3) {
	const maxBytes = Math.ceil(storage.budget.usage().usedBytes / used);
	const budget = new DurableStorageBudget(getTestDatabase(storage), {
		maxBytes,
		pageReservationBytes: PAGE_BYTES,
	});
	return {
		budget,
		reserve: (share: number) =>
			budget.reserve("next", {
				maxPages: Math.floor((maxBytes * share) / PAGE_BYTES),
				pagesScanned: 0,
			}),
	};
}

const finds = (id: string) => storage.repos.search.search(id, id, 1).count === 1;

test.each(["by hand", "to make room"])(
	"the space of runs deleted %s is available again, search index included",
	(deletion) => {
		for (const id of ["first", "second", "third"]) saveRun(id, "completed");
		const { reserve } = filledBudget();
		if (deletion === "by hand")
			for (const id of ["first", "second", "third"]) storage.repos.crawlRuns.deleteRun(id);

		reserve(0.95);
		expect(storage.repos.crawlRuns.list({ limit: 10 })).toEqual([]);
	},
);

test("a saved run is not removed while the space of runs deleted earlier is enough", () => {
	saveRun("keep", "completed");
	for (const id of ["first", "second", "third"]) saveRun(id, "completed");
	const { reserve } = filledBudget();
	for (const id of ["first", "second", "third"]) storage.repos.crawlRuns.deleteRun(id);

	reserve(0.7);
	expect(storage.repos.crawlRuns.list({ limit: 10 }).map(({ id }) => id)).toEqual(["keep"]);
	expect(finds("keep")).toBe(true);
});

test("a refused crawl leaves the space it reclaimed to the next one", () => {
	saveRun("paused", "paused");
	for (const id of ["first", "second", "third"]) saveRun(id, "completed");
	const { budget, reserve } = filledBudget();
	for (const id of ["first", "second", "third"]) storage.repos.crawlRuns.deleteRun(id);
	const { usedBytes } = budget.usage();

	expect(() => reserve(0.9)).toThrow(DurableStorageCapacityError);
	expect(budget.usage().usedBytes).toBeLessThan(usedBytes / 2);
});

test("making room keeps protected runs searchable", () => {
	saveRun("paused", "paused");
	for (const id of ["first", "second"]) saveRun(id, "completed");
	const { reserve } = filledBudget();

	reserve(0.7);
	expect(storage.repos.crawlRuns.getById("paused")?.status).toBe("paused");
	expect(finds("paused")).toBe(true);
});

test.each([2 / 3, 1])(
	"a budget filled to %d by protected runs refuses a crawl and keeps everything",
	(used) => {
		for (const id of ["first", "second"]) saveRun(id, "paused");
		const { budget, reserve } = filledBudget(used);

		expect(() => reserve(0.5)).toThrow(DurableStorageCapacityError);
		expect(budget.usage().reservedBytes).toBe(0);
		expect([finds("first"), finds("second")]).toEqual([true, true]);
	},
);
