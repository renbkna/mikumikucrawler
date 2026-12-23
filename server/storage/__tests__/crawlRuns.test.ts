import { expect, test } from "bun:test";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";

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
			expect(() => storage.repos.crawlRuns.getById("old")).toThrow("outside the current contract");
		}
	} finally {
		storage.close();
	}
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
	expect(storage.repos.crawlRuns.list({ from: "2026-01-01T00:00:00.001Z", limit: 25 })).toEqual([]);
	expect(storage.repos.crawlRuns.list({ to: "2026-01-01T00:00:00.999Z", limit: 25 })).toEqual([
		expect.objectContaining({ id: run.id }),
	]);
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
