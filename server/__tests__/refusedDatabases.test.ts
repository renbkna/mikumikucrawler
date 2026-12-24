import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { copyReleaseDatabase } from "./releaseFixture.js";
import { createCrawlOptionsFixture } from "./runtimeFixture.js";
import { createDatabaseFile, createStorageFixture } from "./storageFixture.js";

setDefaultTimeout(20_000);

/** Starts the real server on a database it must refuse and returns how it ended. */
async function startServer(databasePath: string, mode = "production") {
	const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	const port = String(probe.port);
	await probe.stop(true);
	await using server = Bun.spawn([process.execPath, path.join(import.meta.dir, "../server.ts")], {
		cwd: path.dirname(databasePath),
		env: {
			PATH: process.env.PATH,
			NODE_ENV: mode,
			FRONTEND_URL: "https://miku.test",
			PORT: port,
			DB_PATH: databasePath,
		},
		stdout: "pipe",
		stderr: "inherit",
		timeout: 10_000,
	});
	const log = await new Response(server.stdout).text();
	return { exitCode: await server.exited, log };
}

test("a server does not touch a database that another server uses, and says so", async () => {
	using file = createDatabaseFile();
	using owner = createStorageFixture(file.path);
	const { crawlRuns } = owner.repos;
	crawlRuns.createRun("before", createCrawlOptionsFixture());

	const second = await startServer(file.path);
	expect(second.exitCode).toBe(1);
	expect(second.log).toContain(
		`Database is already owned by another crawler process: ${file.path}`,
	);
	crawlRuns.createRun("after", createCrawlOptionsFixture());
	owner.close();
	using reopened = createStorageFixture(file.path);
	expect(reopened.repos.crawlRuns.listActive()).toHaveLength(2);
});

test("a server refuses the database of a later version, says what to do and leaves it", async () => {
	using file = await copyReleaseDatabase("crawls-2.0.0.db.gz");
	const later = new Database(file.path);
	later.exec("ALTER TABLE pages ADD COLUMN summary TEXT");
	later.close();
	const bytes = readFileSync(file.path);
	const { exitCode, log } = await startServer(file.path);
	expect(exitCode).toBe(1);
	expect(log).toContain(`Incompatible database at ${file.path}. Set DB_PATH to a new file`);
	expect(readFileSync(file.path)).toEqual(bytes);
});

test("a server in development says why it did not start, every time", async () => {
	using file = createDatabaseFile();
	writeFileSync(file.path, "This is no database.");
	const starts = await Promise.all(
		Array.from({ length: 6 }, () => startServer(file.path, "development")),
	);
	for (const { exitCode, log } of starts) {
		expect(exitCode).toBe(1);
		expect(log).toContain(file.path);
	}
});
