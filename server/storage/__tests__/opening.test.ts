import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { copyReleaseDatabase } from "../../__tests__/releaseFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import {
	createDatabaseFile,
	createStorageFixture,
	getTestDatabase,
} from "../../__tests__/storageFixture.js";
import { createStorage, DatabaseOwnershipError } from "../db.js";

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
});

test("a database has one owner until it closes, and then the next one finds the data", () => {
	using file = createDatabaseFile();
	using owner = createStorageFixture(file.path);
	owner.repos.crawlRuns.createRun("preserved-run", createCrawlOptionsFixture());

	expect(() => createStorage(file.path)).toThrow(DatabaseOwnershipError);
	owner.close();
	using nextOwner = createStorageFixture(file.path);
	expect(() => owner.repos.crawlRuns.list({ limit: 25 })).toThrow();
	expect(nextOwner.repos.crawlRuns.getById("preserved-run")).not.toBeNull();
});

const release = () => copyReleaseDatabase("crawls-2.0.0.db.gz");
test.each([
	[
		"another application",
		createDatabaseFile,
		"CREATE TABLE notes(text); INSERT INTO notes VALUES (1)",
	],
	[
		"another application with a table of the same name",
		createDatabaseFile,
		"CREATE TABLE crawl_runs(id TEXT)",
	],
	["a later version with one more column", release, "ALTER TABLE pages ADD COLUMN summary TEXT"],
	["a later version with one more table", release, "CREATE TABLE settings(name TEXT)"],
	[
		"an earlier version without a column",
		release,
		"ALTER TABLE crawl_queue_items DROP COLUMN redirect_url",
	],
])("a database of %s is refused and left as it is", async (_, create, sql) => {
	using file = await create();
	const db = new Database(file.path);
	db.exec(sql);
	db.close();
	const bytes = readFileSync(file.path);

	expect(() => createStorage(file.path)).toThrow(
		`Incompatible database at ${file.path}. Set DB_PATH to a new file to start a fresh crawl database.`,
	);
	expect(readFileSync(file.path)).toEqual(bytes);
	expect(readdirSync(file.directory)).toEqual([path.basename(file.path)]);
});

test("a file that is no database is refused for that reason and left as it is", async () => {
	using file = createDatabaseFile();
	const diary = "Not a database.\n".repeat(100);
	await Bun.write(file.path, diary);
	expect(() => createStorage(file.path)).toThrow(
		`Cannot open the database at ${file.path}: file is not a database`,
	);
	expect(await Bun.file(file.path).text()).toBe(diary);
});

// Root may write every file.
test.skipIf(process.getuid?.() === 0)(
	"a database that may not be written is refused for that reason",
	() => {
		using file = createDatabaseFile();
		createStorage(file.path).close();
		chmodSync(file.path, 0o400);
		expect(() => createStorage(file.path)).toThrow(
			`EACCES: permission denied, access '${file.path}'`,
		);
	},
);

test("a first start that was cut off before it saved anything is made up for", async () => {
	using file = createDatabaseFile();
	await Bun.write(file.path, "");
	createStorage(file.path).close();

	using cutOff = createDatabaseFile();
	const db = new Database(cutOff.path);
	db.exec("PRAGMA journal_mode = WAL");
	db.close();
	using storage = createStorageFixture(cutOff.path);
	expect(storage.repos.crawlRuns.list({ limit: 1 })).toEqual([]);
});

test("a first start that fails halfway leaves a file that the next start can use", () => {
	using file = createDatabaseFile();
	const { exec } = Database.prototype;
	{
		using _exec = spyOn(Database.prototype, "exec").mockImplementation(function (
			this: Database,
			sql,
		) {
			return exec.call(this, sql.replace("CREATE TRIGGER pages_au", "a failed write"));
		});
		expect(() => createStorage(file.path)).toThrow(`Cannot open the database at ${file.path}`);
	}
	using storage = createStorageFixture(file.path);
	expect(storage.repos.crawlRuns.list({ limit: 1 })).toEqual([]);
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
