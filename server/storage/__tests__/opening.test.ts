import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempDisposableSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import {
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
	using directory = mkdtempDisposableSync(path.join(tmpdir(), "miku-current-"));
	const file = path.join(directory.path, "crawl.db");
	const storage = createStorageFixture(file);
	const options = createCrawlOptionsFixture({ followExternalLinks: false, countMedia: true });
	let pageId: number;
	try {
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
	} finally {
		storage.close();
	}
	const reopened = createStorageFixture(file);
	try {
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
	} finally {
		reopened.close();
	}
});

test("one live process owns the database while matching-schema data survives restart", () => {
	const databasePath = path.join(mkdtempSync(path.join(tmpdir(), "miku-owned-db-")), "crawler.db");
	const owner = createStorage(databasePath);
	owner.repos.crawlRuns.createRun("preserved-run", createCrawlOptionsFixture());

	expect(() => createStorage(databasePath)).toThrow(DatabaseOwnershipError);
	const competitor = Bun.spawnSync([
		process.execPath,
		"--eval",
		`import {createStorage,DatabaseOwnershipError} from ${JSON.stringify(path.resolve(import.meta.dir, "../db.ts"))};
try {createStorage(process.argv[1]).close();process.exit(1);}
catch(error){if(!(error instanceof DatabaseOwnershipError))throw error;}`,
		databasePath,
	]);
	expect(competitor.stderr.toString()).toBe("");
	expect(competitor.exitCode).toBe(0);

	owner.close();
	const nextOwner = createStorage(databasePath);
	expect(() => owner.repos.crawlRuns.list({ limit: 25 })).toThrow();
	expect(nextOwner.repos.crawlRuns.getById("preserved-run")).not.toBeNull();
	nextOwner.close();
});

test.each(["crawl_runs", "unrelated"])(
	"rejects incompatible %s databases without rewriting data",
	(table) => {
		using directory = mkdtempDisposableSync(path.join(tmpdir(), "miku-incompatible-"));
		const file = path.join(directory.path, "crawler.db");
		const db = new Database(file);
		db.exec(`CREATE TABLE ${table}(value TEXT); INSERT INTO ${table} VALUES ('preserve me');`);
		db.close();
		const bytes = readFileSync(file);
		expect(() => createStorage(file)).toThrow("Incompatible database");
		expect(readFileSync(file)).toEqual(bytes);
	},
);

test("rejects a partial crawler schema instead of repairing it", () => {
	using directory = mkdtempDisposableSync(path.join(tmpdir(), "miku-partial-"));
	const file = path.join(directory.path, "crawler.db");
	const storage = createStorageFixture(file);
	try {
		storage.repos.crawlRuns.createRun("preserved", createCrawlOptionsFixture());
		getTestDatabase(storage).exec("ALTER TABLE crawl_queue_items DROP COLUMN redirect_url");
	} finally {
		storage.close();
	}
	expect(() => createStorage(file)).toThrow("Incompatible database");
	using db = new Database(file, { readonly: true });
	expect(db.query("SELECT id FROM crawl_runs").get()).toEqual({ id: "preserved" });
	expect(
		db
			.query("SELECT name FROM pragma_table_info('crawl_queue_items') WHERE name='redirect_url'")
			.get(),
	).toBeNull();
});

test("a failed open releases the database and never repairs a broken checkpoint silently", () => {
	using directory = mkdtempDisposableSync(path.join(tmpdir(), "crawl-open-"));
	const filename = path.join(directory.path, "nested", "db.sqlite");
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
