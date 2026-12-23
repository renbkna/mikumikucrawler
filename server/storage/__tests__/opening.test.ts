import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import {
	createDatabaseFile,
	createInMemoryStorage,
	createStorageFixture,
	getTestDatabase,
} from "../../__tests__/storageFixture.js";
import { createStorage, DatabaseOwnershipError } from "../db.js";

test("creates the current schema without a migration ledger", () => {
	const storage = createInMemoryStorage();
	expect(
		getTestDatabase(storage)
			.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
			.get(),
	).toBeNull();
	expect(getTestDatabase(storage).query("PRAGMA foreign_key_check").all()).toEqual([]);
	const runColumns = (
		getTestDatabase(storage).query("PRAGMA table_info(crawl_runs)").all() as Array<{
			name: string;
		}>
	).map((column) => column.name);
	const pageColumns = (
		getTestDatabase(storage).query("PRAGMA table_info(pages)").all() as Array<{ name: string }>
	).map((column) => column.name);
	expect(runColumns).not.toContain("target");
	expect(runColumns).not.toContain("total_data_kb");
	for (const deadColumn of [
		"last_modified",
		"etag",
		"status_code",
		"data_length",
		"is_dynamic",
		"keywords",
		"quality_score",
		"structured_data",
		"media_count",
		"internal_links_count",
		"external_links_count",
		"discovered_links_count",
	]) {
		expect(pageColumns).not.toContain(deadColumn);
	}
	expect(
		getTestDatabase(storage)
			.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'page_links'")
			.get(),
	).toBeNull();
	expect(
		getTestDatabase(storage)
			.query(
				"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_crawl_domain_state_crawl_id'",
			)
			.get(),
	).toBeNull();
	const domainStatePlan = getTestDatabase(storage)
		.query(
			"EXPLAIN QUERY PLAN SELECT delay_key, delay_ms, next_allowed_at FROM crawl_domain_state WHERE crawl_id = ? ORDER BY delay_key",
		)
		.all("crawl-id") as Array<{ detail: string }>;
	expect(domainStatePlan.some(({ detail }) => detail.includes("(crawl_id=?)"))).toBe(true);
	expect(
		(getTestDatabase(storage).query("PRAGMA temp_store").get() as { temp_store: number })
			.temp_store,
	).toBe(1);
});

test("the current format reopens with complete results, page content, search and pending work", () => {
	using file = createDatabaseFile();
	const options = createCrawlOptionsFixture({ followExternalLinks: false, countMedia: true });
	let pageId: number;
	{
		using storage = createStorageFixture(file.path);
		const { crawlRuns } = storage.repos;
		const { target } = crawlRuns.createRun("saved", options);
		pageId = persistPageFixture(storage, {
			crawlId: "saved",
			url: target,
			effectiveUrl: "https://example.com/final",
			content: "<main>sakurarchive</main>",
			mainContent: "sakurarchive",
		});
		crawlRuns.transition("saved", "completed", { stopReason: null, eventSequence: 1 });
		crawlRuns.createRun("pending", options);
		crawlRuns.transition("pending", "paused", { stopReason: null, eventSequence: 0 });
	}
	using reopened = createStorageFixture(file.path);
	const { crawlItems, crawlRuns, crawlQueue, pages, search } = reopened.repos;
	expect(crawlRuns.listResumable(1)[0]?.options).toEqual(options);
	expect(crawlQueue.listPending("pending")).toHaveLength(1);
	expect(search.search("saved", "sakurarchive", 10).count).toBe(1);
	expect(pages.getContentById("saved", pageId)).toEqual({
		content: "<main>sakurarchive</main>",
		effectiveUrl: "https://example.com/final",
	});
	expect(crawlItems.listResults("saved")).toEqual([
		{
			url: options.target,
			effectiveUrl: "https://example.com/final",
			outcome: "success",
			parentUrl: null,
			depth: 0,
			retries: 0,
			statusCode: 200,
			responseMs: 50,
			redirectUrl: null,
			linksFound: 0,
			reason: null,
		},
	]);
	expect(getTestDatabase(reopened).query("PRAGMA foreign_key_check").all()).toEqual([]);
	expect(getTestDatabase(reopened).query("PRAGMA foreign_keys").get()).toEqual({
		foreign_keys: 1,
	});
});

test("one live process owns the database while matching-schema data survives restart", () => {
	using file = createDatabaseFile();
	using owner = createStorageFixture(file.path);
	owner.repos.crawlRuns.createRun("preserved-run", createCrawlOptionsFixture());

	expect(() => createStorage(file.path)).toThrow(DatabaseOwnershipError);
	const competitor = Bun.spawnSync([
		process.execPath,
		"--eval",
		`import {createStorage,DatabaseOwnershipError} from ${JSON.stringify(path.resolve(import.meta.dir, "../db.ts"))};
try {createStorage(process.argv[1]).close();process.exit(1);}
catch(error){if(!(error instanceof DatabaseOwnershipError))throw error;}`,
		file.path,
	]);
	expect(competitor.stderr.toString()).toBe("");
	expect(competitor.exitCode).toBe(0);

	owner.close();
	using nextOwner = createStorageFixture(file.path);
	expect(() => owner.repos.crawlRuns.list({ limit: 25 })).toThrow();
	expect(nextOwner.repos.crawlRuns.getById("preserved-run")).not.toBeNull();
});

test.each(["crawl_runs", "unrelated"])(
	"rejects incompatible %s databases without rewriting data",
	(table) => {
		using file = createDatabaseFile();
		const db = new Database(file.path);
		db.exec(`CREATE TABLE ${table}(value TEXT); INSERT INTO ${table} VALUES ('preserve me');`);
		db.close();
		const bytes = readFileSync(file.path);
		expect(() => createStorage(file.path)).toThrow("Incompatible database");
		expect(readFileSync(file.path)).toEqual(bytes);
	},
);

test("rejects a partial crawler schema instead of repairing it", () => {
	using file = createDatabaseFile();
	{
		using storage = createStorageFixture(file.path);
		storage.repos.crawlRuns.createRun("preserved", createCrawlOptionsFixture());
		getTestDatabase(storage).exec("ALTER TABLE crawl_queue_items DROP COLUMN redirect_url");
	}
	expect(() => createStorage(file.path)).toThrow("Incompatible database");
	using db = new Database(file.path, { readonly: true });
	expect(db.query("SELECT id FROM crawl_runs").get()).toEqual({ id: "preserved" });
	expect(
		db
			.query("SELECT name FROM pragma_table_info('crawl_queue_items') WHERE name='redirect_url'")
			.get(),
	).toBeNull();
});

test("a failed open releases the database and never repairs a broken checkpoint silently", () => {
	using file = createDatabaseFile();
	const filename = path.join(file.directory, "nested", "db.sqlite");
	expect(() => createStorage(filename, { pageReservationBytes: 0 })).toThrow("page reservation");
	const storage = createStorageFixture(filename, { pageReservationBytes: 40 });
	storage.budget.reserve("booked", { maxPages: 3, pagesScanned: 1 });
	expect(storage.budget.usage().reservedBytes).toBe(80);
	storage.repos.crawlRuns.createRun("missing", createCrawlOptionsFixture());
	const db = getTestDatabase(storage);
	db.exec("PRAGMA foreign_keys=OFF");
	db.exec("DELETE FROM crawl_runs");
	storage.close();
	storage.close();
	expect(() => createStorage(filename)).toThrow("Broken crawler database references");
	using check = new Database(filename);
	expect(check.query("PRAGMA foreign_key_check").all()).toHaveLength(1);
});
