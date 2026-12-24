import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, statSync } from "node:fs";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import {
	createDatabaseFile,
	createInMemoryStorage,
	createStorageFixture,
	fillDisk,
	getTestDatabase,
} from "../../__tests__/storageFixture.js";
import { DurableStorageBudget, DurableStorageCapacityError } from "../DurableStorageBudget.js";
import type { CreateStorageOptions, Storage } from "../db.js";

const PAGE_BYTES = 4096;
let storage: Storage;
let db: Database;
let word = 0;

beforeEach(() => {
	storage = createInMemoryStorage();
	db = getTestDatabase(storage);
});
afterEach(() => storage.close());

const toWord = (n: number) => n.toString(36).padStart(9, "word");
/** Words that occur nowhere else, in alphabetical order. */
const orderedText = (words: number) =>
	Array.from({ length: words }, () => toWord(word++)).join(" ");
/** Words that occur nowhere else, spread over the alphabet as in a real text. */
const mixedText = (words: number) =>
	Array.from({ length: words }, () => toWord((word++ * 2654435761) % 2 ** 32)).join(" ");

/** Saves one page. Its search index is as large as its text if no word occurs twice. */
function saveRun(
	id: string,
	status: "completed" | "paused",
	{
		completedAt,
		words = 16_000,
		text = orderedText(words),
	}: { completedAt?: string; words?: number; text?: string } = {},
) {
	const { target } = storage.repos.crawlRuns.createRun(id, createCrawlOptionsFixture());
	persistPageFixture(storage, { crawlId: id, url: target, mainContent: `${id} ${text}` });
	storage.repos.crawlRuns.transition(id, status, { stopReason: null, eventSequence: 1 });
	if (completedAt) db.run("UPDATE crawl_runs SET completed_at = ? WHERE id = ?", [completedAt, id]);
}

/** A budget of which the saved runs use the given share. */
function filledBudget(used = 2 / 3) {
	const maxBytes = Math.ceil(storage.budget.usage().usedBytes / used);
	const budget = new DurableStorageBudget(db, { maxBytes, pageReservationBytes: PAGE_BYTES });
	return {
		budget,
		reserve: (share: number) =>
			budget.reserve("next", {
				maxPages: Math.floor((maxBytes * share) / PAGE_BYTES),
				pagesScanned: 0,
			}),
	};
}

/** Saves more pages than fit in any limit used here. */
function fillUp() {
	const { target } = storage.repos.crawlRuns.createRun("filling", createCrawlOptionsFixture());
	for (let n = 0; n < 500; n++)
		persistPageFixture(storage, {
			crawlId: "filling",
			url: `${target}${n}`,
			mainContent: "x".repeat(PAGE_BYTES),
		});
}

const finds = (id: string) => storage.repos.search.search(id, id, 1).count === 1;
const savedRuns = () =>
	storage.repos.crawlRuns
		.list({ limit: 10 })
		.map(({ id }) => id)
		.sort();

test.each(["by hand", "to make room"])(
	"the space of runs deleted %s is available again, search index included",
	(deletion) => {
		for (const id of ["first", "second", "third"]) saveRun(id, "completed");
		const { reserve } = filledBudget();
		if (deletion === "by hand")
			for (const id of ["first", "second", "third"]) storage.repos.crawlRuns.deleteRun(id);

		reserve(0.9);
		expect(savedRuns()).toEqual([]);
	},
);

test("a saved run is not removed while the space of runs deleted earlier is enough", () => {
	saveRun("keep", "completed");
	for (const id of ["first", "second", "third"]) saveRun(id, "completed");
	const { reserve } = filledBudget();
	for (const id of ["first", "second", "third"]) storage.repos.crawlRuns.deleteRun(id);

	reserve(0.7);
	expect(savedRuns()).toEqual(["keep"]);
	expect(finds("keep")).toBe(true);
});

test.each(["completed", "paused"] as const)(
	"a full database keeps a %s run whose search index only has to be rewritten to make room",
	(status) => {
		saveRun("large", status, { words: 64_000 });
		saveRun("small", "completed");
		const { budget, reserve } = filledBudget(1);
		budget.deleteRun("small");

		reserve(0.1);
		expect(savedRuns()).toEqual(["large"]);
		expect(finds("large")).toBe(true);
	},
);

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
	expect(savedRuns()).toEqual(["paused"]);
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

test("the run that finished first makes room, and no more runs than needed", () => {
	saveRun("z-older", "completed", { completedAt: "2026-01-01 00:00:00" });
	saveRun("a-newer", "completed", { completedAt: "2026-02-01 00:00:00" });
	saveRun("paused", "paused");
	const { budget, reserve } = filledBudget();

	reserve(0.4);
	expect(savedRuns()).toEqual(["a-newer", "paused"]);
	expect(budget.usage().reservedBytes).toBeGreaterThan(0);
});

test("a run stays when the search index still holds enough space of the one deleted before it", () => {
	const ids = ["first", "second", "third", "fourth"];
	for (const [index, id] of ids.entries())
		saveRun(id, "completed", { completedAt: `2026-01-0${index + 1} 00:00:00` });
	const { reserve } = filledBudget(1);

	// Each run takes a quarter of the database.
	reserve(0.24);
	expect(savedRuns()).toEqual(["fourth", "second", "third"]);
	expect(ids.filter(finds)).toEqual(["second", "third", "fourth"]);
});

test("a page has its reserved space after a launch that needed only a little more room", () => {
	const saveNext = (n: number) =>
		saveRun(`run-${n}`, "completed", {
			completedAt: `2026-01-${String(n).padStart(2, "0")} 00:00:00`,
			text: mixedText(16_000),
		});
	const empty = storage.budget.usage().usedBytes;
	for (let n = 1; n <= 8; n++) saveNext(n);
	const { usedBytes: maxBytes } = storage.budget.usage();
	const pageReservationBytes = Math.ceil((1.5 * (maxBytes - empty)) / 8);
	const page = { maxPages: 1, pagesScanned: 0 };
	// After each launch that made room, FTS5 merges more of the search index at once.
	const full = new DurableStorageBudget(db, { maxBytes, pageReservationBytes });
	for (let n = 9; n <= 18; n++) {
		full.reserve("next", page);
		saveNext(n);
		full.release("next");
	}
	full.deleteRun("run-14");

	const budget = new DurableStorageBudget(db, {
		maxBytes: full.usage().usedBytes + pageReservationBytes - 4 * PAGE_BYTES,
		pageReservationBytes,
	});
	budget.reserve("next", page);
	saveNext(19);
	expect(finds("run-19")).toBe(true);
});

test("a full disk without room for a new search index still gives up the oldest run for a crawl", () => {
	saveRun("older", "completed", { completedAt: "2026-01-01 00:00:00" });
	saveRun("newer", "completed", { completedAt: "2026-02-01 00:00:00" });
	const { reserve } = filledBudget(1);
	using _disk = fillDisk(storage);

	reserve(0.1);
	expect(savedRuns()).toEqual(["newer"]);
	expect(finds("newer")).toBe(true);
});

test("a full disk refuses a crawl as storage without room and keeps every run", () => {
	for (const id of ["first", "second"]) saveRun(id, "completed");
	const { budget, reserve } = filledBudget(1);
	using _disk = fillDisk(storage);

	const establish = () => void db.run("CREATE TABLE larger AS SELECT zeroblob(1000000) AS bytes");
	expect(() => budget.reserve("next", { maxPages: 1, pagesScanned: 1 }, establish)).toThrow(
		new DurableStorageCapacityError("the disk is full"),
	);
	expect(savedRuns()).toEqual(["first", "second"]);
	expect(budget.usage().reservedBytes).toBe(0);
	reserve(0.1);
});

/** Moves the test to a database on the disk. */
function useDatabaseFile() {
	const file = createDatabaseFile();
	storage.close();
	storage = createStorageFixture(file.path);
	db = getTestDatabase(storage);
	const databaseBytes = () => statSync(file.path).size;
	const logBytes = () => statSync(`${file.path}-wal`).size;
	return Object.assign(file, { databaseBytes, logBytes });
}

test("a refused crawl gives the disk back what the search for room took", () => {
	using file = useDatabaseFile();
	saveRun("removed", "completed", { words: 100_000 });
	saveRun("large", "paused", { words: 200_000 });
	storage.repos.crawlRuns.deleteRun("removed");
	const { budget, reserve } = filledBudget();
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	const { usedBytes } = budget.usage();
	const databaseBytes = file.databaseBytes();

	expect(() => reserve(0.9)).toThrow(DurableStorageCapacityError);
	expect(budget.usage().usedBytes).toBeLessThan(usedBytes);
	expect(finds("large")).toBe(true);
	expect(file.logBytes()).toBe(0);
	expect(file.databaseBytes()).toBe(databaseBytes);
});

test("a launch that the disk stops while it rewrites the search index makes no deletion larger", () => {
	using file = useDatabaseFile();
	// Two steps of the rewrite fit in the free pages. The next one has to write the whole list of
	// places of the last word, which does not.
	for (const [index, id] of ["first", "second", "third"].entries())
		saveRun(id, "completed", {
			completedAt: `2026-01-0${index + 1} 00:00:00`,
			text: `${mixedText(16_000)}${" zz".repeat(150_000)}`,
		});
	db.run(`CREATE TABLE spare AS SELECT zeroblob(${90 * PAGE_BYTES}) AS bytes`);
	db.run("DROP TABLE spare");
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	const copyPath = `${file.path}-copy`;
	copyFileSync(file.path, copyPath);
	using copy = createStorageFixture(copyPath);
	const logOfDeletion = (from: Storage, path: string, id: string) => {
		getTestDatabase(from).run("PRAGMA wal_checkpoint(TRUNCATE)");
		from.repos.crawlRuns.deleteRun(id);
		return statSync(`${path}-wal`).size;
	};
	const byHand = ["first", "second"].map((id) => logOfDeletion(copy, copyPath, id));

	const { reserve } = filledBudget(1);
	let logOfLaunch = 0;
	const run = db.run.bind(db);
	db.run = (...statement) => {
		logOfLaunch = Math.max(logOfLaunch, file.logBytes());
		return run(...statement);
	};
	{
		using _disk = fillDisk(storage);
		reserve(0.05);
	}
	expect(savedRuns()).toEqual(["second", "third"]);
	expect([logOfLaunch, logOfDeletion(storage, file.path, "second")]).toEqual(byHand);
});

// The deletion of 60000 words leaves enough free pages to rewrite the index in place, that of 5000
// does not.
test.each([60_000, 5000])(
	"a saved run is only deleted once the disk has every byte of the search for space back (%d words)",
	(words) => {
		using file = useDatabaseFile();
		saveRun("removed", "completed", { words });
		const { usedBytes } = storage.budget.usage();
		saveRun("finished", "completed", { words: 30_000 });
		const runBytes = storage.budget.usage().usedBytes - usedBytes;
		saveRun("paused", "paused", { words: 30_000 });
		storage.repos.crawlRuns.deleteRun("removed");
		const { budget } = filledBudget();
		db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		const sizes = () => ({ database: file.databaseBytes(), log: file.logBytes() });
		const before = sizes();

		let whileDeleted: unknown;
		// Room for one and a half of the two runs that are left.
		const maxPages = Math.floor((budget.usage().maxBytes - 1.5 * runBytes) / PAGE_BYTES);
		budget.reserve("next", { maxPages, pagesScanned: 0 }, () => {
			whileDeleted = { runs: savedRuns(), ...sizes() };
		});
		expect(whileDeleted).toEqual({ runs: ["paused"], ...before });
		expect(file.logBytes()).toBe(0);
	},
);

test("making room skips a run whose runtime still settles and undoes a failed admission", () => {
	saveRun("settling", "completed", { completedAt: "2026-01-01 00:00:00" });
	saveRun("finished", "completed", { completedAt: "2026-02-01 00:00:00" });
	const { usedBytes } = storage.budget.usage();
	const budget = new DurableStorageBudget(db, {
		maxBytes: usedBytes + PAGE_BYTES - 1,
		pageReservationBytes: PAGE_BYTES,
	});
	budget.reserve("settling", { maxPages: 1, pagesScanned: 1 });

	expect(() =>
		budget.reserve("next", { maxPages: 1, pagesScanned: 0 }, () => {
			throw new Error("admission failed");
		}),
	).toThrow("admission failed");
	expect(savedRuns()).toEqual(["finished", "settling"]);
	expect(budget.usage().reservedBytes).toBe(0);

	budget.reserve("next", { maxPages: 1, pagesScanned: 0 });
	expect(savedRuns()).toEqual(["settling"]);
});

test("a database above a lowered limit can be emptied by hand, and then the limit holds", () => {
	using file = createDatabaseFile();
	const restart = (options: CreateStorageOptions) => {
		storage.close();
		storage = createStorageFixture(file.path, options);
	};
	restart({});
	const ids = ["first", "second", "third"];
	for (const id of ids) saveRun(id, "completed");
	restart({ maxBytes: Math.ceil(storage.budget.usage().usedBytes / 2) });

	for (const [index, id] of ids.entries()) {
		storage.repos.crawlRuns.deleteRun(id);
		expect(ids.filter(finds)).toEqual(ids.slice(index + 1));
	}
	expect(fillUp).toThrow("database or disk is full");
});

test("a database above a lowered limit makes room for the next crawl", () => {
	for (const id of ["first", "second", "third"]) saveRun(id, "completed");
	const { budget, reserve } = filledBudget(2);
	reserve(0.7);
	const { maxBytes, reservedBytes, usedBytes } = budget.usage();
	expect(usedBytes + reservedBytes).toBeLessThanOrEqual(maxBytes);
});

test("a refused crawl does not leave a full database with a higher limit", () => {
	saveRun("paused", "paused");
	for (const id of ["first", "second"]) saveRun(id, "completed");
	const { budget, reserve } = filledBudget(1);
	expect(() => reserve(0.9)).toThrow(DurableStorageCapacityError);
	expect(savedRuns()).toEqual(["first", "paused", "second"]);

	expect(fillUp).toThrow("database or disk is full");
	expect(budget.usage().usedBytes).toBeLessThanOrEqual(budget.usage().maxBytes);
});

test("concurrent reservations replace their own allowance and keep prior capacity on rollback", () => {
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
});

test("a crawl reserves 8 MiB for each page unless told otherwise", () => {
	const { usedBytes } = storage.budget.usage();
	const budget = new DurableStorageBudget(db, { maxBytes: usedBytes + 9 * 1024 * 1024 });
	budget.reserve("a", { maxPages: 1, pagesScanned: 0 });
	expect(budget.usage().reservedBytes).toBe(8 * 1024 * 1024);
	expect(() => budget.reserve("b", { maxPages: 1, pagesScanned: 0 })).toThrow(
		`${1024 * 1024} bytes available`,
	);
	budget.release("a");
	budget.reserve("b", { maxPages: 1, pagesScanned: 0 });
});

test("a page that would take the database past its limit is refused as a whole", () => {
	const { crawlRuns, pages } = storage.repos;
	const { id: crawlId, target: url } = crawlRuns.createRun("large", createCrawlOptionsFixture());
	const { usedBytes } = storage.budget.usage();
	const maxBytes = usedBytes + 10.5 * PAGE_BYTES;
	new DurableStorageBudget(db, { maxBytes });
	expect(db.query("PRAGMA max_page_count").get()).toEqual({
		max_page_count: usedBytes / PAGE_BYTES + 10,
	});

	const save = (bytes: number) =>
		persistPageFixture(storage, { crawlId, url, mainContent: "x".repeat(bytes) });
	expect(() => save(11 * PAGE_BYTES)).toThrow("database or disk is full");
	expect(pages.listSnapshot(crawlId).count).toBe(0);
	save(5 * PAGE_BYTES);
	expect(storage.budget.usage().usedBytes).toBeLessThanOrEqual(maxBytes);
});

test("storage rejects invalid byte budgets before changing SQLite limits", () => {
	for (const invalid of [-1, 0, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => new DurableStorageBudget(db, { maxBytes: invalid })).toThrow("maxBytes");
		expect(
			() => new DurableStorageBudget(db, { maxBytes: 1024, pageReservationBytes: invalid }),
		).toThrow("page reservation");
	}
	const budget = new DurableStorageBudget(db, { maxBytes: 1, pageReservationBytes: 1 });
	expect(budget.usage().maxBytes).toBe(1);
});

test("a rejected reservation reports available bytes after subtracting live owners and allocated pages", () => {
	const used = storage.budget.usage().usedBytes;
	const budget = new DurableStorageBudget(db, { maxBytes: used + 100, pageReservationBytes: 1 });
	budget.reserve("a", { maxPages: 70, pagesScanned: 0 });
	for (const requested of [31, used + 101]) {
		expect(() => budget.reserve("b", { maxPages: requested, pagesScanned: 0 })).toThrow(
			"30 bytes available",
		);
		expect(budget.usage().reservedBytes).toBe(70);
	}
});
