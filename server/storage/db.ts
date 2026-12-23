import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config/env.js";
import { DurableStorageBudget } from "./DurableStorageBudget.js";
import { forgetMalformedHosts } from "./malformedHosts.js";
import { createCrawlDomainStateRepo } from "./repos/crawlDomainStateRepo.js";
import { createCrawlItemPersistence } from "./repos/crawlItemPersistence.js";
import { createCrawlQueueRepo } from "./repos/crawlQueueRepo.js";
import { createCrawlRunRepo } from "./repos/crawlRunRepo.js";
import { createPageRepo } from "./repos/pageRepo.js";
import { createSearchRepo } from "./repos/searchRepo.js";

const schemaPath = path.join(import.meta.dir, "schema.sql");

export interface StorageRepos {
	crawlRuns: ReturnType<typeof createCrawlRunRepo>;
	crawlQueue: ReturnType<typeof createCrawlQueueRepo>;
	crawlItems: ReturnType<typeof createCrawlItemPersistence>;
	crawlDomainState: ReturnType<typeof createCrawlDomainStateRepo>;
	pages: ReturnType<typeof createPageRepo>;
	search: ReturnType<typeof createSearchRepo>;
}

export interface Storage {
	repos: StorageRepos;
	budget: DurableStorageBudget;
	close(): void;
}

export interface CreateStorageOptions {
	maxBytes?: number;
	pageReservationBytes?: number;
}

function ensureDatabaseDirectory(databasePath: string): void {
	if (databasePath === ":memory:") return;
	mkdirSync(path.dirname(databasePath), { recursive: true });
}

export class DatabaseOwnershipError extends Error {
	constructor(databasePath: string, options?: ErrorOptions) {
		super(`Database is already owned by another crawler process: ${databasePath}`, options);
		this.name = "DatabaseOwnershipError";
	}
}

function claimDatabase(db: Database, databasePath: string): void {
	db.exec(`
		PRAGMA busy_timeout = 0;
		PRAGMA locking_mode = EXCLUSIVE;
	`);
	try {
		db.exec("BEGIN EXCLUSIVE");
		db.exec("COMMIT");
	} catch (error) {
		if (db.inTransaction) db.exec("ROLLBACK");
		throw new DatabaseOwnershipError(databasePath, { cause: error });
	}
}

function describeSchema(db: Database) {
	return db
		.query(
			"SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name",
		)
		.all();
}

function openCurrentDatabase(databasePath: string): Database {
	const schemaSql = readFileSync(schemaPath, "utf8");
	const db = new Database(databasePath, { create: true, strict: true });
	try {
		claimDatabase(db, databasePath);
		const existing = describeSchema(db);
		if (existing.length) {
			using canonical = new Database(":memory:");
			canonical.exec(schemaSql);
			if (!Bun.deepEquals(existing, describeSchema(canonical), true)) {
				throw new Error(
					`Incompatible database at ${databasePath}. Set DB_PATH to a new file to start a fresh crawl database.`,
				);
			}
			if (db.query("PRAGMA foreign_key_check").get())
				throw new Error("Broken crawler database references");
		}

		db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		PRAGMA cache_size = -16000;
		PRAGMA temp_store = FILE;
		PRAGMA mmap_size = 67108864;
		PRAGMA busy_timeout = 5000;
		PRAGMA foreign_keys = ON;
	`);

		if (existing.length) forgetMalformedHosts(db);
		else db.transaction(() => db.exec(schemaSql))();
		return db;
	} catch (error) {
		db.close(true);
		throw error;
	}
}

export function createStorage(
	databasePath = config.dbPath,
	options: CreateStorageOptions = {},
): Storage {
	ensureDatabaseDirectory(databasePath);
	const db = openCurrentDatabase(databasePath);
	try {
		const crawlQueue = createCrawlQueueRepo(db);
		const pages = createPageRepo(db);
		let closed = false;
		return {
			budget: new DurableStorageBudget(db, {
				maxBytes: options.maxBytes ?? config.maxStorageBytes,
				...(options.pageReservationBytes === undefined
					? {}
					: { pageReservationBytes: options.pageReservationBytes }),
			}),
			repos: {
				crawlRuns: createCrawlRunRepo(db, crawlQueue),
				crawlQueue,
				crawlItems: createCrawlItemPersistence(db),
				crawlDomainState: createCrawlDomainStateRepo(db),
				pages,
				search: createSearchRepo(db),
			},
			close(): void {
				if (closed) return;
				// close(true) finalizes every statement the repos prepared.
				db.close(true);
				closed = true;
			},
		};
	} catch (error) {
		db.close(true);
		throw error;
	}
}
