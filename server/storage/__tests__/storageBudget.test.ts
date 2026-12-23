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

test("durable capacity reclaims the oldest terminal run and protects resumable state", () => {
	const storage = createInMemoryStorage();
	const options = createCrawlOptionsFixture({
		target: "https://placeholder.example/",
		maxPages: 1,
	});
	for (const [crawlId, target] of [
		["a-old-terminal", "https://old.example/"],
		["z-new-terminal", "https://new.example/"],
	] as const) {
		storage.repos.crawlRuns.createRun(crawlId, { ...options, target });
		persistPageFixture(storage, {
			crawlId,
			url: target,
			contentLength: 128 * 1024,
			title: crawlId,
			content: `<main>${"x".repeat(128 * 1024)}</main>`,
			mainContent: "x".repeat(128 * 1024),
		});
		storage.repos.crawlRuns.transition(crawlId, "completed", {
			stopReason: null,
			eventSequence: 1,
		});
	}
	getTestDatabase(storage)
		.query("UPDATE crawl_runs SET completed_at = '2026-01-01 00:00:00' WHERE id = ?")
		.run("a-old-terminal");
	getTestDatabase(storage)
		.query("UPDATE crawl_runs SET completed_at = '2026-02-01 00:00:00' WHERE id = ?")
		.run("z-new-terminal");
	storage.repos.crawlRuns.createRun("paused-checkpoint", {
		...options,
		target: "https://paused.example/",
	});
	storage.repos.crawlRuns.transition("paused-checkpoint", "paused", {
		stopReason: "Pause requested",
		eventSequence: 0,
	});

	const pageSize = (
		getTestDatabase(storage).query("PRAGMA page_size").get() as { page_size: number }
	).page_size;
	const usedBefore = storage.budget.usage().usedBytes;
	const constrainedBudget = new DurableStorageBudget(getTestDatabase(storage), {
		maxBytes: usedBefore + pageSize - 1,
		pageReservationBytes: pageSize,
	});
	constrainedBudget.reserve("next-crawl", { maxPages: 1, pagesScanned: 0 });

	expect(constrainedBudget.usage().reservedBytes).toBe(pageSize);
	expect(storage.repos.crawlRuns.getById("a-old-terminal")).toBeNull();
	expect(storage.repos.crawlRuns.getById("z-new-terminal")?.status).toBe("completed");
	expect(storage.repos.crawlRuns.getById("paused-checkpoint")?.status).toBe("paused");
});

test("reclamation rolls back failed admission and excludes settling runtime owners", () => {
	const storage = createInMemoryStorage();
	const options = createCrawlOptionsFixture({ maxPages: 1 });
	for (const [crawlId, target] of [
		["owned-terminal", "https://owned.example/"],
		["reclaimable-terminal", "https://reclaimable.example/"],
	] as const) {
		storage.repos.crawlRuns.createRun(crawlId, { ...options, target });
		persistPageFixture(storage, {
			crawlId,
			url: target,
			contentLength: 128 * 1024,
			content: `<main>${"x".repeat(128 * 1024)}</main>`,
			mainContent: "x".repeat(128 * 1024),
		});
		storage.repos.crawlRuns.transition(crawlId, "completed", {
			stopReason: null,
			eventSequence: 1,
		});
	}
	getTestDatabase(storage)
		.query("UPDATE crawl_runs SET completed_at = '2026-01-01 00:00:00' WHERE id = ?")
		.run("owned-terminal");
	getTestDatabase(storage)
		.query("UPDATE crawl_runs SET completed_at = '2026-02-01 00:00:00' WHERE id = ?")
		.run("reclaimable-terminal");

	const pageSize = (
		getTestDatabase(storage).query("PRAGMA page_size").get() as { page_size: number }
	).page_size;
	const budget = new DurableStorageBudget(getTestDatabase(storage), {
		maxBytes: storage.budget.usage().usedBytes + pageSize - 1,
		pageReservationBytes: pageSize,
	});
	budget.reserve("owned-terminal", { maxPages: 1, pagesScanned: 1 });

	expect(() =>
		budget.reserve("failed-admission", { maxPages: 1, pagesScanned: 0 }, () => {
			throw new Error("admission failed");
		}),
	).toThrow("admission failed");
	expect(storage.repos.crawlRuns.getById("owned-terminal")).not.toBeNull();
	expect(storage.repos.crawlRuns.getById("reclaimable-terminal")).not.toBeNull();

	budget.reserve("accepted-admission", { maxPages: 1, pagesScanned: 0 });
	expect(storage.repos.crawlRuns.getById("owned-terminal")).not.toBeNull();
	expect(storage.repos.crawlRuns.getById("reclaimable-terminal")).toBeNull();
});

test("concurrent reservations replace their own allowance and keep prior capacity on rollback", () => {
	const storage = createInMemoryStorage();
	try {
		const db = getTestDatabase(storage);
		const used = storage.budget.usage().usedBytes;
		const unit = 8192;
		const budget = new DurableStorageBudget(db, {
			maxBytes: used + 5 * unit,
			pageReservationBytes: unit,
		});
		const reserve = (id: string, maxPages: number, pagesScanned = 0) =>
			budget.reserve(id, { maxPages, pagesScanned });
		reserve("a", 4);
		reserve("b", 1);
		expect(budget.usage()).toEqual({
			maxBytes: used + 5 * unit,
			usedBytes: used,
			reservedBytes: 5 * unit,
		});
		expect(() => reserve("b", 2)).toThrow("Insufficient durable storage capacity");
		expect(budget.usage().reservedBytes).toBe(5 * unit);
		reserve("a", 4, 2);
		reserve("b", 3);
		budget.release("a");
		budget.release("a");
		expect(budget.usage().reservedBytes).toBe(3 * unit);
		expect(() => reserve("c", Number.MAX_SAFE_INTEGER)).toThrow("safe integer range");
		for (const n of [-1, 0.5, NaN]) {
			expect(() => reserve("c", n)).toThrow("valid page counters");
			expect(() => reserve("c", 4, n)).toThrow("valid page counters");
		}
	} finally {
		storage.close();
	}
});

test("the storage ceiling rounds down to whole SQLite pages and holds concurrent page reservations", () => {
	const storage = createInMemoryStorage();
	try {
		const db = getTestDatabase(storage);
		const { usedBytes } = storage.budget.usage();
		const { page_size: size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get() ?? {
			page_size: 0,
		};
		expect(size).toBeGreaterThan(0);
		const maxBytes = usedBytes + 8 * 1024 * 1024 + size - 1;
		const budget = new DurableStorageBudget(db, { maxBytes });
		expect(db.query("PRAGMA max_page_count").get()).toEqual({
			max_page_count: Math.floor(maxBytes / size),
		});
		budget.reserve("a", { maxPages: 1, pagesScanned: 0 });
		expect(budget.usage().reservedBytes).toBe(8 * 1024 * 1024);
		expect(() => budget.reserve("b", { maxPages: 1, pagesScanned: 0 })).toThrow(
			`${size - 1} bytes available`,
		);
		budget.release("a");
		budget.reserve("b", { maxPages: 1, pagesScanned: 0 });
	} finally {
		storage.close();
	}
});

test("storage rejects invalid byte budgets before changing SQLite limits", () => {
	const storage = createInMemoryStorage();
	try {
		const db = getTestDatabase(storage);
		for (const invalid of [-1, 0, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => new DurableStorageBudget(db, { maxBytes: invalid })).toThrow("maxBytes");
			expect(
				() => new DurableStorageBudget(db, { maxBytes: 1024, pageReservationBytes: invalid }),
			).toThrow("page reservation");
		}
		const budget = new DurableStorageBudget(db, { maxBytes: 1, pageReservationBytes: 1 });
		expect(budget.usage().maxBytes).toBe(1);
	} finally {
		storage.close();
	}
});

test("a rejected reservation reports available bytes after subtracting live owners and allocated pages", () => {
	const storage = createInMemoryStorage();
	try {
		const used = storage.budget.usage().usedBytes;
		const budget = new DurableStorageBudget(getTestDatabase(storage), {
			maxBytes: used + 100,
			pageReservationBytes: 1,
		});
		budget.reserve("a", { maxPages: 70, pagesScanned: 0 });
		for (const requested of [31, used + 101]) {
			expect(() => budget.reserve("b", { maxPages: requested, pagesScanned: 0 })).toThrow(
				"30 bytes available",
			);
			expect(budget.usage().reservedBytes).toBe(70);
		}
	} finally {
		storage.close();
	}
});
