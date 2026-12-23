import { Database } from "bun:sqlite";
import { describe, expect, setSystemTime, test } from "bun:test";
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
import { CrawlQueue, type QueueItem } from "../../domain/crawl/CrawlQueue.js";
import { CrawlState } from "../../domain/crawl/CrawlState.js";
import { HostSchedule } from "../../domain/crawl/HostSchedule.js";
import { DurableStorageBudget } from "../DurableStorageBudget.js";
import { createStorage, DatabaseOwnershipError } from "../db.js";

describe("storage contract", () => {
	test("rejects prior and mixed settings without converting saved options", () => {
		const storage = createInMemoryStorage();
		try {
			const options = createCrawlOptionsFixture();
			storage.repos.crawlRuns.createRun("old", options);
			const { countMedia: _, followExternalLinks: __, ...rest } = options;
			const update = getTestDatabase(storage).query(
				"UPDATE crawl_runs SET options_json=? WHERE id='old'",
			);
			for (const invalid of [
				{ ...rest, crawlMethod: "links", saveMedia: false },
				{ ...rest, crawlMethod: "media", saveMedia: true },
				{ ...rest, crawlMethod: "full", saveMedia: false },
				{ ...rest, crawlMethod: "links", saveMedia: true },
				{ ...rest, crawlMethod: "unknown", saveMedia: false },
				{ ...options, crawlMethod: "full", saveMedia: false },
			]) {
				update.run(JSON.stringify(invalid));
				expect(() => storage.repos.crawlRuns.getById("old")).toThrow(
					"outside the current contract",
				);
			}
		} finally {
			storage.close();
		}
	});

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
		const databasePath = path.join(
			mkdtempSync(path.join(tmpdir(), "miku-owned-db-")),
			"crawler.db",
		);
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

	test("page observations expose neither an independent writer nor same-run cache authority", () => {
		const storage = createInMemoryStorage();

		expect(storage.repos.pages).not.toHaveProperty("save");
		expect(storage.repos.pages).not.toHaveProperty("getHeaders");
		expect(storage.repos.pages).not.toHaveProperty("getLinksByPageUrl");
		expect(storage.repos.pages).not.toHaveProperty("getDiscoveredLinkCountByPageUrl");
	});

	test("default crawl history ordering uses its global updated-at index", () => {
		const storage = createInMemoryStorage();
		const plan = getTestDatabase(storage)
			.query("EXPLAIN QUERY PLAN SELECT * FROM crawl_runs ORDER BY updated_at DESC LIMIT 50")
			.all() as Array<{ detail: string }>;

		expect(plan.some((row) => row.detail.includes("idx_crawl_runs_updated_at"))).toBe(true);
	});

	test("crawl run persistence rejects invalid lifecycle state at the database boundary", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-constraints",
			createCrawlOptionsFixture({ target: "https://db.example" }),
		);

		expect(() =>
			getTestDatabase(storage)
				.query("UPDATE crawl_runs SET status = 'resumable-ish' WHERE id = ?")
				.run("crawl-constraints"),
		).toThrow();
		expect(() =>
			getTestDatabase(storage)
				.query("UPDATE crawl_runs SET options_json = '{bad json' WHERE id = ?")
				.run("crawl-constraints"),
		).toThrow();
		expect(() =>
			getTestDatabase(storage)
				.query(
					"UPDATE crawl_runs SET pages_scanned = 2, success_count = 1, failure_count = 0, skipped_count = 0 WHERE id = ?",
				)
				.run("crawl-constraints"),
		).toThrow();
		expect(() =>
			getTestDatabase(storage)
				.query("UPDATE crawl_runs SET pages_scanned = 1.5, success_count = 1.5 WHERE id = ?")
				.run("crawl-constraints"),
		).toThrow();
		expect(() =>
			getTestDatabase(storage)
				.query("UPDATE crawl_runs SET event_sequence = -1 WHERE id = ?")
				.run("crawl-constraints"),
		).toThrow();
		getTestDatabase(storage)
			.query("UPDATE crawl_runs SET created_at = '2026-02-30 00:00:00' WHERE id = ?")
			.run("crawl-constraints");
		expect(() => storage.repos.crawlRuns.getById("crawl-constraints")).toThrow(
			"timestamp outside the date-time contract",
		);
	});

	test("preserves fractional list bounds against second-precision storage", () => {
		const storage = createInMemoryStorage();
		const run = storage.repos.crawlRuns.createRun(
			"fractional-list-bound",
			createCrawlOptionsFixture(),
		);
		getTestDatabase(storage)
			.query("UPDATE crawl_runs SET updated_at = '2026-01-01 00:00:00' WHERE id = ?")
			.run(run.id);

		expect(
			storage.repos.crawlRuns.list({ from: "2026-01-01T01:00:00.000000001+01:00", limit: 25 }),
		).toEqual([]);
		expect(
			storage.repos.crawlRuns.list({ from: "2026-01-01T00:00:00.000000000Z", limit: 25 }),
		).toHaveLength(1);
		expect(storage.repos.crawlRuns.list({ from: "2026-01-01T00:00:00.001Z", limit: 25 })).toEqual(
			[],
		);
		expect(storage.repos.crawlRuns.list({ to: "2026-01-01T00:00:00.999Z", limit: 25 })).toEqual([
			expect.objectContaining({ id: run.id }),
		]);
	});

	test("runtime persistence tables reject impossible queue, page, and domain values", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-runtime-constraints",
			createCrawlOptionsFixture({ target: "https://db.example" }),
		);

		expect(() =>
			getTestDatabase(storage)
				.query(
					"INSERT INTO crawl_queue_items (crawl_id, url, depth, retries, domain, available_at) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run("crawl-runtime-constraints", "https://db.example/bad-depth", -1, 0, "db.example", 0),
		).toThrow();
		const id = persistPageFixture(storage, {
			crawlId: "crawl-runtime-constraints",
			url: "https://db.example/",
		});
		expect(() =>
			getTestDatabase(storage).query("UPDATE pages SET word_count=-1 WHERE id=?").run(id),
		).toThrow("CHECK constraint");
		expect(() =>
			getTestDatabase(storage).exec("UPDATE crawl_terminal_urls SET depth=NULL"),
		).toThrow("NOT NULL");
		expect(() =>
			getTestDatabase(storage).exec("UPDATE crawl_terminal_urls SET effective_url=NULL"),
		).toThrow("CHECK constraint");
		expect(() =>
			getTestDatabase(storage).exec("UPDATE crawl_terminal_urls SET charged_domain=NULL"),
		).toThrow("CHECK constraint");
		expect(() =>
			storage.repos.crawlDomainState.upsert("crawl-runtime-constraints", {
				delayKey: "https://db.example",
				delayMs: -1,
				nextAllowedAt: 0,
			}),
		).toThrow();
		expect(() =>
			getTestDatabase(storage)
				.query(
					"INSERT INTO crawl_domain_state (crawl_id, delay_key, delay_ms, next_allowed_at) VALUES (?, ?, ?, ?)",
				)
				.run("crawl-runtime-constraints", "https://db.example", 60_001, Date.now()),
		).toThrow();
	});

	test("queue items restore only for the requested crawlId", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-a",
			createCrawlOptionsFixture({ target: "https://a.example" }),
		);
		storage.repos.crawlRuns.createRun(
			"crawl-b",
			createCrawlOptionsFixture({ target: "https://b.example" }),
		);

		storage.repos.crawlQueue.enqueue("crawl-a", {
			url: "https://a.example/one",
			domain: "a.example",
			depth: 1,
			retries: 0,
			availableAt: 0,
		});
		storage.repos.crawlQueue.enqueue("crawl-b", {
			url: "https://b.example/two",
			domain: "b.example",
			depth: 1,
			retries: 0,
			availableAt: 0,
		});

		expect(storage.repos.crawlQueue.listPending("crawl-a")).toEqual([
			{
				url: "https://a.example/",
				domain: "a.example",
				depth: 0,
				retries: 0,
				availableAt: 0,
			},
			{
				url: "https://a.example/one",
				domain: "a.example",
				depth: 1,
				retries: 0,
				availableAt: 0,
			},
		]);
	});

	test("queue writes reject duplicate admission and cannot recreate missing pending work", () => {
		const storage = createInMemoryStorage();
		const crawl = storage.repos.crawlRuns.createRun(
			"queue-single-assignment",
			createCrawlOptionsFixture({ target: "https://queue-single.example" }),
		);
		const initial = storage.repos.crawlQueue.listPending(crawl.id)[0];
		if (!initial) throw new Error("Expected the initial queue item");

		expect(() => storage.repos.crawlQueue.enqueue(crawl.id, initial)).toThrow();
		getTestDatabase(storage)
			.query("DELETE FROM crawl_queue_items WHERE crawl_id = ? AND url = ?")
			.run(crawl.id, initial.url);
		expect(() => storage.repos.crawlQueue.reschedule(crawl.id, { ...initial, retries: 1 })).toThrow(
			`Cannot reschedule non-pending crawl URL: ${initial.url}`,
		);
		expect(() =>
			storage.repos.crawlQueue.shortenPath(crawl.id, { ...initial, parentUrl: initial.url }),
		).toThrow(`Cannot shorten the path of non-pending crawl URL: ${initial.url}`);
		expect(storage.repos.crawlQueue.listPending(crawl.id)).toEqual([]);
	});

	test("a shorter path changes nothing else about a saved page", () => {
		const storage = createInMemoryStorage();
		const { crawlQueue, crawlRuns } = storage.repos;
		const { id, target } = crawlRuns.createRun("shorter", createCrawlOptionsFixture());
		const item = {
			url: `${target}page`,
			domain: "example.com",
			depth: 3,
			parentUrl: `${target}detour`,
			retries: 1,
			availableAt: 7,
			redirectUrl: `${target}moved`,
		};
		crawlQueue.enqueue(id, item);
		crawlQueue.enqueue(id, { ...item, url: `${target}later` });
		const createdAt = () =>
			getTestDatabase(storage).query("SELECT created_at FROM crawl_queue_items").values();
		getTestDatabase(storage).run("UPDATE crawl_queue_items SET created_at = '2026-01-01 00:00:00'");
		const before = createdAt();
		crawlQueue.shortenPath(id, { ...item, depth: 1, parentUrl: target });
		expect(createdAt()).toEqual(before);
		expect(crawlQueue.listPending(id).slice(1)).toEqual([
			{ ...item, depth: 1, parentUrl: target },
			{ ...item, url: `${target}later` },
		]);
	});

	test("one durable hostname update protects active, pending and later admissions on restart", () => {
		const storage = createInMemoryStorage();
		// The queue makes a newly found page available on admission.
		setSystemTime(100);
		try {
			const { crawlRuns, crawlQueue, crawlDomainState } = storage.repos;
			const id = "dispatch-recovery";
			const options = createCrawlOptionsFixture({
				followExternalLinks: true,
				crawlDelay: 1000,
				retryLimit: 1,
			});
			crawlRuns.createRun(id, options);
			const hosts = new HostSchedule(options.crawlDelay, {
				onChanged: (record) => crawlDomainState.upsert(id, record),
			});
			const persistence = {
				enqueue: (item: QueueItem) => crawlQueue.enqueue(id, item),
				shortenPath: (item: QueueItem) => crawlQueue.shortenPath(id, item),
				reschedule: (item: QueueItem) => crawlQueue.reschedule(id, item),
				clear: () => crawlQueue.clear(id),
			};
			const queue = new CrawlQueue(options, new CrawlState(options), hosts, persistence);
			queue.restore(crawlQueue.listPending(id));
			const item = { domain: "example.com", depth: 1, parentUrl: options.target };
			queue.enqueueNormalized({ ...item, url: "https://example.com/b" });
			queue.enqueueNormalized({ ...item, url: "https://other.example/c", domain: "other.example" });
			crawlQueue.enqueue(id, {
				...item,
				url: "https://example.com/retry",
				retries: 1,
				availableAt: 1800,
			});
			const changes = getTestDatabase(storage).query<{ n: number }, []>(
				"SELECT total_changes() AS n",
			);
			const before = changes.get()?.n;
			if (before === undefined) throw new Error("Missing SQLite change count");
			expect(queue.nextReady(100).item?.url).toBe(options.target);
			expect(hosts.enter("example.com").tryLeave(100)).toEqual({ type: "left" });
			expect(changes.get()?.n).toBe(before + 1);
			queue.enqueueNormalized({ ...item, url: "https://example.com/d" });
			const pending = crawlQueue.listPending(id);
			expect(pending.map(({ url, availableAt }) => [url, availableAt])).toEqual([
				["https://other.example/c", 100],
				[options.target, 1100],
				["https://example.com/b", 1100],
				["https://example.com/d", 1100],
				["https://example.com/retry", 1800],
			]);
			const recovered = new CrawlQueue(
				options,
				new CrawlState(options),
				new HostSchedule(options.crawlDelay, { records: crawlDomainState.listByCrawlId(id) }),
				persistence,
			);
			recovered.restore(pending);
			expect(recovered.nextReady(100).item?.domain).toBe("other.example");
			expect(recovered.nextReady(1099)).toEqual({ item: null, waitMs: 1 });
			expect(recovered.nextReady(1100).item?.url).toBe(options.target);
		} finally {
			setSystemTime();
			storage.close();
		}
	});

	test("domain delay state restores only for the requested crawlId", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-domain-a",
			createCrawlOptionsFixture({ target: "https://a.example" }),
		);
		storage.repos.crawlRuns.createRun(
			"crawl-domain-b",
			createCrawlOptionsFixture({ target: "https://b.example" }),
		);

		storage.repos.crawlDomainState.upsert("crawl-domain-a", {
			delayKey: "https://a.example",
			delayMs: 750,
			nextAllowedAt: 1234,
		});
		storage.repos.crawlDomainState.upsert("crawl-domain-b", {
			delayKey: "https://b.example",
			delayMs: 250,
			nextAllowedAt: 5678,
		});

		expect(storage.repos.crawlDomainState.listByCrawlId("crawl-domain-a")).toEqual([
			{
				delayKey: "https://a.example",
				delayMs: 750,
				nextAllowedAt: 1234,
			},
		]);
	});

	test("item completion owns exact typed aggregates and terminal cleanup owns resume replicas", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-typed",
			createCrawlOptionsFixture({ target: "https://typed.example" }),
		);
		storage.repos.crawlDomainState.upsert("crawl-typed", {
			delayKey: "https://typed.example",
			delayMs: 250,
			nextAllowedAt: 1_000,
		});
		const committed = storage.repos.crawlItems.commitCompletedItem({
			crawlId: "crawl-typed",
			url: "https://typed.example/",
			statusCode: 200,
			redirectUrl: null,
			responseMs: 50,
			outcome: "success",
			chargedDomain: "typed.example",
			page: {
				contentType: "text/html",
				contentLength: 1_536,
				effectiveUrl: "https://typed.example/",
				title: "Typed aggregate",
				description: "",
				content: "<main>Typed aggregate</main>",
				mainContent: "Typed aggregate",
				wordCount: 0,
				readingTime: 0,
				language: "unknown",
				mediaCount: 0,
				discoveredLinkCount: 0,
			},
			eventSequence: 4,
		});

		expect(committed.counters.totalDataKb).toBe(1.5);
		storage.repos.crawlRuns.transition("crawl-typed", "completed", {
			stopReason: null,
			eventSequence: 5,
		});

		const loaded = storage.repos.crawlRuns.getById("crawl-typed");
		expect(loaded?.counters).toEqual({
			pagesScanned: 1,
			successCount: 1,
			failureCount: 0,
			skippedCount: 0,
			linksFound: 0,
			mediaFiles: 0,
			totalDataKb: 1.5,
		});
		expect(storage.repos.crawlQueue.listPending("crawl-typed")).toEqual([]);
		expect(storage.repos.crawlItems.listResults("crawl-typed")).toEqual([committed.result]);
		expect(committed.result).toMatchObject({
			outcome: "success",
			depth: 0,
			redirectUrl: null,
			responseMs: 50,
			statusCode: 200,
		});
		expect(storage.repos.crawlDomainState.listByCrawlId("crawl-typed")).toEqual([]);
	});

	test("date filters accept API ISO timestamps without dropping matching rows", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-filter",
			createCrawlOptionsFixture({ target: "https://filter.example" }),
		);

		expect(
			storage.repos.crawlRuns.list({ from: created.createdAt, limit: 25 }).map((run) => run.id),
		).toContain("crawl-filter");
	});

	test("export rows expose camelCase fields expected by the API layer", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-export",
			createCrawlOptionsFixture({ target: "https://export.example" }),
		);

		persistPageFixture(storage, {
			crawlId: created.id,
			url: "https://export.example/page",
			title: "Exported page",
			description: "Export description",
			content: "Export body",
		});

		const rows = Array.from(storage.repos.pages.iterateForExport(created.id));
		const [row] = rows;
		if (!row) throw new Error("Expected an exported row");
		expect(rows).toHaveLength(1);
		expect(row.contentType).toBe("text/html");
		expect(typeof row.crawledAt).toBe("string");
		expect(row.crawledAt.length).toBeGreaterThan(0);
		expect(row).not.toHaveProperty("content_type");
		expect(row).not.toHaveProperty("crawled_at");
	});

	test("overlapping exports keep independent membership and permit writes between pulls", () => {
		const storage = createInMemoryStorage();
		try {
			for (const crawlId of ["alpha", "beta"]) {
				storage.repos.crawlRuns.createRun(crawlId, createCrawlOptionsFixture());
				for (let index = 0; index < 3; index++) {
					persistPageFixture(storage, {
						crawlId,
						url: `https://${crawlId}.example/${index}`,
						content: "body",
					});
				}
			}
			const expected = Array.from(storage.repos.pages.iterateForExport("alpha"));
			const first = storage.repos.pages.iterateForExport("alpha");
			const second = storage.repos.pages.iterateForExport("alpha");
			const other = storage.repos.pages.iterateForExport("beta");
			const csv = storage.repos.pages.iterateForExport("alpha", { includeContent: false });
			expect(first.next().value).toEqual(expected[0]);
			expect(second.next().value).toEqual(expected[0]);
			expect(other.next().value?.url).toBe("https://beta.example/2");
			expect(csv.next().value).toEqual({ ...expected[0], content: null });
			second.return?.();
			other.return?.();
			csv.return?.();
			persistPageFixture(storage, { crawlId: "alpha", url: "https://alpha.example/later" });
			expect(Array.from(first)).toEqual(expected.slice(1));
			expect(Array.from(storage.repos.pages.iterateForExport("alpha"))).toHaveLength(4);
		} finally {
			storage.close();
		}
	});

	test("export fails if deletion removes an unread page instead of silently truncating", () => {
		const storage = createInMemoryStorage();
		try {
			storage.repos.crawlRuns.createRun("deleted", createCrawlOptionsFixture());
			for (let index = 0; index < 3; index++) {
				persistPageFixture(storage, { crawlId: "deleted", url: `https://example.com/${index}` });
			}
			const rows = storage.repos.pages.iterateForExport("deleted");
			expect(rows.next().done).toBe(false);
			storage.repos.crawlRuns.deleteRun("deleted");
			expect(() => rows.next()).toThrow("deleted during export");
		} finally {
			storage.close();
		}
	});

	test("page updates replace stale FTS terms for search", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-fts-update",
			createCrawlOptionsFixture({ target: "https://fts.example" }),
		);
		const pageInput = {
			crawlId: created.id,
			url: "https://fts.example/page",
			title: "Old needle",
			description: "Old description",
			content: "old needle body",
		};

		persistPageFixture(storage, pageInput);
		expect(storage.repos.search.search(created.id, "old", 10).count).toBe(1);
		expect(storage.repos.search.search(created.id, "fresh", 10).count).toBe(0);

		getTestDatabase(storage)
			.query(
				"UPDATE pages SET title = ?, description = ?, content = ? WHERE crawl_id = ? AND url = ?",
			)
			.run("Fresh haystack", "Fresh description", "fresh haystack body", created.id, pageInput.url);

		expect(storage.repos.search.search(created.id, "old", 10).count).toBe(0);
		expect(storage.repos.search.search(created.id, "fresh", 10).count).toBe(1);

		const other = storage.repos.crawlRuns.createRun("crawl-fts-other", {
			...created.options,
			target: "https://other.example",
		});
		persistPageFixture(storage, {
			...pageInput,
			crawlId: other.id,
			url: "https://other.example/page",
		});
		expect(storage.repos.search.search(other.id, "old", 10).count).toBe(1);
		expect(storage.repos.search.search(created.id, "old", 10).results).toEqual([]);
	});

	test("content-only pages remain searchable through extracted main content", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-content-only-search",
			createCrawlOptionsFixture({ target: "https://content-only.example", contentOnly: true }),
		);

		persistPageFixture(storage, {
			crawlId: created.id,
			url: "https://content-only.example/page",
			title: "Stored without source",
			content: null,
			mainContent: "uniquecontentonlyneedle body",
		});

		expect(storage.repos.search.search(created.id, "uniquecontentonlyneedle", 10).count).toBe(1);
		const results = storage.repos.search.search(created.id, "uniquecontentonlyneedle", 10).results;
		expect(results).toHaveLength(1);
		expect(results[0]?.snippet).toContain("uniquecontentonlyneedle");
		expect(Array.from(storage.repos.pages.iterateForExport(created.id))[0]?.content).toBe(
			"uniquecontentonlyneedle body",
		);
	});

	test("empty raw content does not hide extracted main content from search", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-empty-content-search",
			createCrawlOptionsFixture({ target: "https://empty-content.example" }),
		);

		persistPageFixture(storage, {
			crawlId: created.id,
			url: "https://empty-content.example/page",
			title: "Empty source",
			content: "",
			mainContent: "uniqueemptycontentneedle body",
		});

		expect(storage.repos.search.search(created.id, "uniqueemptycontentneedle", 10).count).toBe(1);
	});

	test("FTS snippets, rebuilds, updates and deletion use the canonical searchable text", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-main-content-search",
			createCrawlOptionsFixture({ target: "https://main-content.example" }),
		);

		persistPageFixture(storage, {
			crawlId: created.id,
			url: "https://main-content.example/page",
			title: "Canonical source",
			content: "<script>uniquerawonlyneedle()</script>",
			mainContent: "uniquemainonlyneedle body",
		});

		try {
			const before = storage.repos.search.search(created.id, "uniquemainonlyneedle", 10).results;
			expect(before).toHaveLength(1);
			expect(before[0]?.snippet).toBe("uniquemainonlyneedle body");
			getTestDatabase(storage).exec("INSERT INTO pages_fts(pages_fts) VALUES ('rebuild')");
			expect(storage.repos.search.search(created.id, "uniquemainonlyneedle", 10).results).toEqual(
				before,
			);
			expect(storage.repos.search.search(created.id, "uniquerawonlyneedle", 10).count).toBe(0);
			getTestDatabase(storage)
				.query("UPDATE pages SET main_content = '' WHERE crawl_id = ?")
				.run(created.id);
			expect(storage.repos.search.search(created.id, "uniquemainonlyneedle", 10).count).toBe(0);
			expect(storage.repos.search.search(created.id, "uniquerawonlyneedle", 10).count).toBe(1);
			// rank=1 compares the FTS index with its external content, including stale terms.
			getTestDatabase(storage).exec(
				"INSERT INTO pages_fts(pages_fts, rank) VALUES ('integrity-check', 1)",
			);
			storage.repos.crawlRuns.deleteRun(created.id);
			getTestDatabase(storage).exec(
				"INSERT INTO pages_fts(pages_fts, rank) VALUES ('integrity-check', 1)",
			);
		} finally {
			storage.close();
		}
	});

	test("metadata-only search matches return non-empty snippets", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-metadata-search",
			createCrawlOptionsFixture({ target: "https://metadata.example", contentOnly: true }),
		);

		persistPageFixture(storage, {
			crawlId: created.id,
			url: "https://metadata.example/title",
			title: "uniquetitleonlyneedle",
		});
		persistPageFixture(storage, {
			crawlId: created.id,
			url: "https://metadata.example/description",
			description: "uniquedescriptiononlyneedle",
		});

		expect(storage.repos.search.search(created.id, "uniquetitleonlyneedle", 10).results[0]).toEqual(
			expect.objectContaining({
				snippet: "uniquetitleonlyneedle",
			}),
		);
		expect(
			storage.repos.search.search(created.id, "uniquedescriptiononlyneedle", 10).results[0],
		).toEqual(
			expect.objectContaining({
				snippet: "uniquedescriptiononlyneedle",
			}),
		);
	});

	test("search snippets prefer matched metadata before unrelated body text", () => {
		const storage = createInMemoryStorage();
		const created = storage.repos.crawlRuns.createRun(
			"crawl-metadata-snippet-priority",
			createCrawlOptionsFixture({ target: "https://metadata-snippet.example" }),
		);

		persistPageFixture(storage, {
			crawlId: created.id,
			url: "https://metadata-snippet.example/title",
			title: "uniquetitlesnippetneedle",
			content: "<main>unrelated body text should not become the snippet</main>",
			mainContent: "unrelated body text should not become the snippet",
		});

		const result = storage.repos.search.search(created.id, "uniquetitlesnippetneedle", 10)
			.results[0];

		expect(result?.snippet).toContain("uniquetitlesnippetneedle");
		expect(result?.snippet).not.toContain("unrelated body text");
	});

	test("item completion commits once and rejects duplicate page rewrites transactionally", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-item",
			createCrawlOptionsFixture({ target: "https://item.example/page" }),
		);
		expect(storage.repos.crawlQueue.listPending("crawl-item")).toEqual([
			expect.objectContaining({ url: "https://item.example/page" }),
		]);
		const page = {
			contentType: "text/html",
			contentLength: 2048,
			effectiveUrl: "https://item.example/final",
			title: "Item page",
			description: "Item description",
			content: "<main>Item</main>",
			mainContent: "Item",
			wordCount: 37,
			readingTime: 1,
			language: "en",
			mediaCount: 2,
			discoveredLinkCount: 3,
		};
		const result = storage.repos.crawlItems.commitCompletedItem({
			crawlId: "crawl-item",
			url: "https://item.example/page",
			statusCode: 200,
			redirectUrl: "https://item.example/hop",
			responseMs: 50,
			outcome: "success",
			chargedDomain: "item.example",
			page,
			eventSequence: 7,
		});

		expect(result.type).toBe("page-persisted");
		if (result.type !== "page-persisted") {
			throw new Error("Expected the page-persisted completion variant");
		}
		expect(result.pageId).toBeGreaterThan(0);
		expect(storage.repos.pages.listSnapshot("crawl-item").count).toBe(result.counters.successCount);
		expect(result.counters).toEqual({
			pagesScanned: 1,
			successCount: 1,
			failureCount: 0,
			skippedCount: 0,
			linksFound: 3,
			mediaFiles: 2,
			totalDataKb: 2,
		});
		expect(Array.from(storage.repos.pages.iterateForExport("crawl-item"))).toHaveLength(1);
		expect(storage.repos.pages.listSnapshot("crawl-item").pages[0]?.details).toEqual({
			wordCount: 37,
			readingTime: 1,
			language: "en",
		});
		expect(storage.repos.pages.getContentById("crawl-item", result.pageId)).toEqual({
			content: page.content,
			effectiveUrl: page.effectiveUrl,
		});
		expect(storage.repos.pages.listSnapshot("crawl-item").pages[0]).toMatchObject({
			title: page.title,
			description: page.description,
			domain: "item.example",
			url: "https://item.example/page",
			contentType: page.contentType,
		});
		expect(storage.repos.crawlItems.listResults("crawl-item")).toEqual([
			{
				url: "https://item.example/page",
				outcome: "success",
				parentUrl: null,
				depth: 0,
				retries: 0,
				effectiveUrl: page.effectiveUrl,
				redirectUrl: "https://item.example/hop",
				statusCode: 200,
				responseMs: 50,
				linksFound: 3,
				reason: null,
			},
		]);
		expect(storage.repos.crawlItems.listTerminalUrls("crawl-item")).toEqual([
			{
				url: "https://item.example/page",
				outcome: "success",
				chargedDomain: "item.example",
			},
		]);
		expect(storage.repos.crawlQueue.listPending("crawl-item")).toEqual([]);
		expect(storage.repos.crawlRuns.getById("crawl-item")?.eventSequence).toBe(7);

		expect(() =>
			storage.repos.crawlQueue.enqueue("crawl-item", {
				url: "https://item.example/page",
				depth: 0,
				retries: 0,
				availableAt: 0,
				domain: "item.example",
			}),
		).toThrow("cannot queue a terminal crawl URL");
		expect(() =>
			storage.repos.crawlItems.commitCompletedItem({
				crawlId: "crawl-item",
				url: "https://item.example/page",
				statusCode: 200,
				redirectUrl: null,
				responseMs: 50,
				outcome: "success",
				chargedDomain: "item.example",
				page: { ...page, title: "Duplicate item page" },
				eventSequence: 8,
			}),
		).toThrow();
		expect(() =>
			storage.repos.crawlItems.commitCompletedItem({
				crawlId: "crawl-item",
				url: "https://item.example/never-queued",
				statusCode: null,
				redirectUrl: null,
				responseMs: null,
				reason: "Fixture",
				effectiveUrl: null,
				outcome: "failure",
				chargedDomain: "item.example",
				eventSequence: 8,
			}),
		).toThrow("Cannot complete non-pending crawl URL: https://item.example/never-queued");

		expect(storage.repos.crawlQueue.listPending("crawl-item")).toEqual([]);
		expect(storage.repos.crawlRuns.getById("crawl-item")?.eventSequence).toBe(7);
		expect(Array.from(storage.repos.pages.iterateForExport("crawl-item"))).toEqual([
			expect.objectContaining({ id: result.pageId, title: "Item page" }),
		]);
		expect(storage.repos.crawlItems.listTerminalUrls("crawl-item")).toEqual([
			{
				url: "https://item.example/page",
				outcome: "success",
				chargedDomain: "item.example",
			},
		]);
	});

	test("one charged hostname represents a domain charge and null represents no charge", () => {
		const storage = createInMemoryStorage();
		try {
			const id = "charge-contract";
			const { crawlItems, crawlRuns } = storage.repos;
			const { target } = crawlRuns.createRun(id, createCrawlOptionsFixture());
			expect(() =>
				crawlItems.commitCompletedItem({
					crawlId: id,
					url: target,
					statusCode: null,
					redirectUrl: null,
					responseMs: null,
					reason: "Fixture",
					effectiveUrl: null,
					outcome: "failure",
					chargedDomain: "invalid/domain",
					eventSequence: 0,
				}),
			).toThrow("Invalid charged domain");
			const commit = crawlItems.commitCompletedItem({
				crawlId: id,
				url: target,
				statusCode: null,
				redirectUrl: null,
				responseMs: null,
				reason: "Fixture",
				effectiveUrl: null,
				outcome: "failure",
				chargedDomain: "redirect.example",
				eventSequence: 0,
			});
			expect(commit).toMatchObject({
				url: target,
				outcome: "failure",
				chargedDomain: "redirect.example",
			});
			expect(crawlItems.listTerminalUrls(id)).toEqual([
				{ url: target, outcome: "failure", chargedDomain: "redirect.example" },
			]);
			const db = getTestDatabase(storage);
			expect(() => db.exec("UPDATE crawl_terminal_urls SET charged_domain=''")).toThrow(
				"CHECK constraint",
			);
			db.exec("UPDATE crawl_terminal_urls SET charged_domain=NULL");
			expect(crawlItems.listTerminalUrls(id)).toEqual([
				{ url: target, outcome: "failure", chargedDomain: null },
			]);
		} finally {
			storage.close();
		}
	});

	test("terminal URL restore order follows insertion sequence inside one timestamp", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-terminal-order",
			createCrawlOptionsFixture({ target: "https://order.example" }),
		);

		for (const path of ["z-skip", "a-failure"]) {
			storage.repos.crawlQueue.enqueue("crawl-terminal-order", {
				url: `https://order.example/${path}`,
				depth: 0,
				retries: 0,
				availableAt: 0,
				domain: "order.example",
			});
		}
		storage.repos.crawlItems.commitCompletedItem({
			crawlId: "crawl-terminal-order",
			url: "https://order.example/z-skip",
			statusCode: null,
			redirectUrl: null,
			responseMs: null,
			reason: "Fixture",
			effectiveUrl: null,
			outcome: "skip",
			chargedDomain: "order.example",
			eventSequence: 1,
		});
		storage.repos.crawlItems.commitCompletedItem({
			crawlId: "crawl-terminal-order",
			url: "https://order.example/a-failure",
			statusCode: null,
			redirectUrl: null,
			responseMs: null,
			reason: "Fixture",
			effectiveUrl: null,
			outcome: "failure",
			chargedDomain: null,
			eventSequence: 2,
		});

		expect(storage.repos.crawlItems.listTerminalUrls("crawl-terminal-order")).toEqual([
			{
				url: "https://order.example/z-skip",
				outcome: "skip",
				chargedDomain: "order.example",
			},
			{
				url: "https://order.example/a-failure",
				outcome: "failure",
				chargedDomain: null,
			},
		]);
	});

	test("item completion rolls back terminal and page inserts when a later projection fails", () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlRuns.createRun(
			"crawl-item-rollback",
			createCrawlOptionsFixture({ target: "https://rollback.example" }),
		);
		storage.repos.crawlQueue.enqueue("crawl-item-rollback", {
			url: "https://rollback.example/page",
			depth: 0,
			retries: 0,
			availableAt: 0,
			domain: "rollback.example",
		});

		expect(() =>
			storage.repos.crawlItems.commitCompletedItem({
				crawlId: "crawl-item-rollback",
				url: "https://rollback.example/page",
				statusCode: 200,
				redirectUrl: null,
				responseMs: 50,
				outcome: "success",
				chargedDomain: "rollback.example",
				page: {
					contentType: "text/html",
					contentLength: 100,
					effectiveUrl: "https://rollback.example/page",
					title: "Rollback page",
					description: "",
					content: "<main>Rollback</main>",
					mainContent: "Rollback",
					wordCount: 0,
					readingTime: 0,
					language: "unknown",
					mediaCount: 0,
					discoveredLinkCount: 0,
				},
				eventSequence: -1,
			}),
		).toThrow();

		expect(Array.from(storage.repos.pages.iterateForExport("crawl-item-rollback"))).toEqual([]);
		expect(storage.repos.crawlItems.listTerminalUrls("crawl-item-rollback")).toEqual([]);
		expect(
			storage.repos.crawlQueue.listPending("crawl-item-rollback").map((item) => item.url),
		).toEqual(["https://rollback.example/", "https://rollback.example/page"]);
		expect(storage.repos.crawlRuns.getById("crawl-item-rollback")?.eventSequence).toBe(0);
	});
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

test("run lists isolate statuses, use UTC bounds and reject sequence gaps without changing the checkpoint", () => {
	const storage = createInMemoryStorage();
	try {
		const runs = storage.repos.crawlRuns;
		const db = getTestDatabase(storage);
		const stamp = db.prepare("UPDATE crawl_runs SET updated_at=? WHERE id=?");
		const statuses = ["paused", "running", "interrupted", "completed"] as const;
		for (const [index, status] of statuses.entries()) {
			const created = runs.createRun(
				status,
				createCrawlOptionsFixture({ target: "https://EXAMPLE.com:443/a#hash" }),
			);
			expect(created.target).toBe("https://example.com/a");
			expect(created.startedAt).toBeNull();
			const changed = runs.transition(status, status, {
				eventSequence: 7,
				stopReason: "checkpoint",
			});
			expect(changed.startedAt).not.toBeNull();
			expect(changed.completedAt !== null).toBe(status === "completed");
			expect(changed).toMatchObject({ stopReason: "checkpoint", eventSequence: 7 });
			stamp.run(`2025-02-0${index + 1} 00:00:00`, status);
		}
		expect(runs.listActive().map((run) => run.id)).toEqual(["running"]);
		expect(runs.listResumable(1).map((run) => run.id)).toEqual(["interrupted"]);
		expect(runs.listResumable(3).map((run) => run.id)).toEqual(["interrupted", "paused"]);
		expect(
			runs
				.list({
					from: "2025-02-02T01:00:00+01:00",
					to: "2025-02-04T00:00:00Z",
					status: "running",
					limit: 2,
				})
				.map((run) => run.id),
		).toEqual(["running"]);
		expect(
			runs
				.list({
					from: "2025-02-01T00:00:00.000000001Z",
					to: "2025-02-03T00:00:00.000000001Z",
					limit: 4,
				})
				.map((run) => run.id),
		).toEqual(["interrupted", "running"]);
		for (const invalid of [-1, 0, 1.5, 7, 9])
			expect(() => runs.advanceEventSequence("running", invalid)).toThrow();
		expect(runs.getById("running")?.eventSequence).toBe(7);
		runs.advanceEventSequence("running", 8);
		expect(runs.getById("running")?.eventSequence).toBe(8);
	} finally {
		storage.close();
	}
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

test("a restored retry keeps discovery and redirect history until the owner clears its queue", () => {
	const storage = createInMemoryStorage();
	try {
		const { crawlRuns: runs, crawlQueue: queue } = storage.repos;
		const { id, target } = runs.createRun("saved", createCrawlOptionsFixture({ retryLimit: 2 }));
		const item = {
			url: `${target}child`,
			parentUrl: target,
			domain: "example.com",
			depth: 1,
			retries: 1,
			availableAt: 7,
			redirectUrl: `${target}first`,
		};
		queue.enqueue(id, item);
		expect(queue.listPending(id)[1]).toEqual(item);
		const retry = { ...item, retries: 2, availableAt: 15, redirectUrl: `${target}last` };
		queue.reschedule(id, retry);
		expect(queue.listPending(id)[1]).toEqual(retry);
		runs.transition(id, "paused", { stopReason: null, eventSequence: 0 });
		expect(() => persistPageFixture(storage, { crawlId: id, url: item.url })).toThrow(
			"inactive crawl",
		);
		expect(queue.listPending(id)[1]).toEqual(retry);
		queue.clear(id);
		expect(queue.listPending(id)).toEqual([]);
	} finally {
		storage.close();
	}
});

test("search treats quoted and NUL-separated terms literally and ignores blank queries", () => {
	const storage = createInMemoryStorage();
	try {
		const { id, target } = storage.repos.crawlRuns.createRun("terms", createCrawlOptionsFixture());
		persistPageFixture(storage, { crawlId: id, url: target, mainContent: "music festival" });
		persistPageFixture(storage, { crawlId: id, url: `${target}second`, mainContent: "music only" });
		const search = (q: string) => storage.repos.search.search(id, q, 10);
		for (const q of ["", " \t ", "\0"]) expect(search(q)).toEqual({ count: 0, results: [] });
		for (const q of ["mus\0fest", 'mus  "fest"', "mus\t\nfest"])
			expect(search(q).results.map((row) => row.url)).toEqual([target]);
	} finally {
		storage.close();
	}
});

test("summary projection omits absent measurements and rejects fractional word counts", () => {
	const storage = createInMemoryStorage();
	try {
		const { id, target } = storage.repos.crawlRuns.createRun(
			"metrics",
			createCrawlOptionsFixture(),
		);
		expect(() => persistPageFixture(storage, { crawlId: id, url: target, wordCount: 1.5 })).toThrow(
			"invalid page details",
		);
		expect(storage.repos.crawlQueue.listPending(id)).toHaveLength(1);
		expect(storage.repos.crawlRuns.getById(id)?.counters.pagesScanned).toBe(0);
		const pageId = persistPageFixture(storage, { crawlId: id, url: target });
		const db = getTestDatabase(storage);
		db.run("UPDATE pages SET word_count=NULL, reading_time=NULL, language=NULL WHERE id=?", [
			pageId,
		]);
		expect(storage.repos.pages.listSnapshot(id).pages[0]?.details).toEqual({});
		db.run("UPDATE pages SET word_count=1.5 WHERE id=?", [pageId]);
		expect(() => storage.repos.pages.listSnapshot(id)).toThrow("Stored page details");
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

test("startup and settlement timestamps reflect when the runtime actually started", () => {
	const storage = createInMemoryStorage();
	try {
		const runs = storage.repos.crawlRuns;
		for (const phase of ["starting", "pausing", "stopping", "stopped", "failed"] as const) {
			runs.createRun(phase, createCrawlOptionsFixture());
			const saved = runs.transition(phase, phase, { stopReason: null, eventSequence: 0 });
			expect(saved.startedAt === null, phase).toBe(phase === "pausing" || phase === "stopping");
			expect(saved.completedAt !== null, phase).toBe(phase === "stopped" || phase === "failed");
		}
		expect(() =>
			runs.transition("missing", "running", { stopReason: null, eventSequence: 0 }),
		).toThrow("does not exist");
		expect(() => runs.list({ from: "yesterday", limit: 1 })).toThrow("not a date-time");
	} finally {
		storage.close();
	}
});
