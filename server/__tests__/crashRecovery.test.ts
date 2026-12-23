import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { crawlOptions, ended, link, page, type SiteRoutes, startScenario } from "./crawlFixture.js";
import { createDatabaseFile, createStorageFixture } from "./storageFixture.js";

/** The database file and the log of the writes that are not part of it yet. */
type DiskImage = [database: Uint8Array, log: Uint8Array | null];

/** Opens a new database and keeps what a crash after each of its statements would leave on disk. */
function openWithCrashes(databasePath: string) {
	const images = new Map<string, DiskImage>();
	const logPath = `${databasePath}-wal`;
	function recordCrash() {
		const database = readFileSync(databasePath);
		const log = existsSync(logPath) ? readFileSync(logPath) : null;
		images.set(`${Bun.hash(database)} ${log && Bun.hash(log)}`, [database, log]);
	}
	const { prepare } = Database.prototype;
	using _prepare = spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database,
		...args: Parameters<Database["prepare"]>
	) {
		const statement = prepare.apply(this, args);
		for (const method of ["run", "get"] as const) {
			const execute = statement[method];
			Object.assign(statement, {
				[method](...values: Parameters<typeof execute>) {
					const result = execute.apply(statement, values);
					recordCrash();
					return result;
				},
			});
		}
		return statement;
	} as Database["prepare"]);
	return { storage: createStorageFixture(databasePath), images };
}

const id = "crashed";
const target = "https://site.test/";
const leaves = ["https://one.test/", "https://two.test/"];
const missing = "https://gone.test/";
// Every page has a host of its own, so that no crawl has to wait.
const routes: SiteRoutes = {
	"/": () => page("Home", [...leaves, missing].map((url) => link(url)).join(" ")),
	"https://one.test/": () => page("One", `back to ${link(target)}`),
	"https://two.test/": () => page("Two", "second"),
};

/** Starts the crawler on what the crash left and lets the user resume the crawl. */
async function recover([database, log]: DiskImage) {
	using file = createDatabaseFile();
	writeFileSync(file.path, database);
	if (log) writeFileSync(`${file.path}-wal`, log);
	await using site = startScenario(routes, createStorageFixture(file.path));
	const { crawlItems, crawlRuns, pages } = site.storage.repos;
	const outcomes = () => crawlItems.listResults(id).map(({ url }) => url);
	const saved = outcomes();
	site.manager.recoverOrphanedActiveCrawls();
	const found = crawlRuns.getById(id);
	if (!found) return [];
	if (found.status !== "completed") {
		expect(found).toMatchObject({ status: "interrupted", resumable: true });
		expect(site.manager.resume(id).type).toBe("resumed");
	}
	return [
		{
			saved: saved.length,
			crawl: await ended(site, id),
			outcomes: outcomes().sort(),
			pages: Array.from(pages.iterateForExport(id), ({ url }) => url).sort(),
			repeated: site.requested.filter((key) => saved.includes(new URL(key, target).href)),
		},
	];
}

test("a crash after any write of a crawl leaves one that finishes without losing or repeating a page", async () => {
	using file = createDatabaseFile();
	const { storage, images } = openWithCrashes(file.path);
	{
		await using site = startScenario(routes, storage);
		site.manager.create(id, crawlOptions({ respectRobots: false, followExternalLinks: true }));
		expect(await ended(site, id)).toMatchObject({ status: "completed" });
	}

	const recovered = (await Promise.all(Array.from(images.values(), recover))).flat();
	expect([...new Set(recovered.map(({ saved }) => saved))].sort()).toEqual([0, 1, 2, 3, 4]);
	for (const crash of recovered)
		expect(crash).toMatchObject({
			crawl: {
				status: "completed",
				counters: { pagesScanned: 4, successCount: 3, failureCount: 1 },
			},
			outcomes: [target, ...leaves, missing].sort(),
			pages: [target, ...leaves].sort(),
			repeated: [],
		});
});
