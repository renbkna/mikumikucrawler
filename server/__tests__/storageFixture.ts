import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CreateStorageOptions, createStorage, type Storage } from "../storage/db.js";

/** The path of a database file that does not exist yet. Its directory goes when the test ends. */
export function createDatabaseFile() {
	const directory = mkdtempDisposableSync(path.join(tmpdir(), "miku-storage-"));
	return {
		directory: directory.path,
		path: path.join(directory.path, "crawler.db"),
		[Symbol.dispose]: () => directory[Symbol.dispose](),
	};
}

// SQL fault injection and schema inspection belong to tests, not the application Storage API.
// Capture the platform connection during synchronous construction, then immediately restore SQLite.
const testDatabases = new WeakMap<Storage, Database>();

export function createStorageFixture(
	databasePath: string,
	options: CreateStorageOptions = {},
): Storage & Disposable {
	let database: Database | undefined;
	const exec = Database.prototype.exec;
	using _capture = spyOn(Database.prototype, "exec").mockImplementation(function (
		this: Database,
		...args: Parameters<Database["exec"]>
	) {
		database ??= this;
		return exec.apply(this, args);
	});
	const storage = createStorage(databasePath, options);
	if (!database) {
		storage.close();
		throw new Error("Storage fixture did not observe SQLite initialization");
	}
	testDatabases.set(storage, database);
	return Object.assign(storage, { [Symbol.dispose]: () => storage.close() });
}

export function getTestDatabase(storage: Storage): Database {
	const database = testDatabases.get(storage);
	if (!database) throw new Error("Storage was not created by the SQL test fixture");
	return database;
}

export function createInMemoryStorage(options: CreateStorageOptions = {}): Storage & Disposable {
	return createStorageFixture(":memory:", options);
}

/**
 * Leaves no space on the disk for a larger database, whatever page limit the application sets.
 * SQLite then fails as it does when the operating system refuses a write.
 */
export function fillDisk(storage: Storage): Disposable {
	const db = getTestDatabase(storage);
	const run = db.run.bind(db);
	const limit = /^PRAGMA max_page_count = \d+$/;
	const refusal = spyOn(db, "run").mockImplementation((sql, ...bindings) =>
		run(limit.test(sql) ? "PRAGMA max_page_count = 1" : sql, ...bindings),
	);
	run("PRAGMA max_page_count = 1");
	return refusal;
}
