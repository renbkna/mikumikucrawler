import { expect, test } from "bun:test";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";

test("saved values outside the contract are refused, neither converted nor given a default", () => {
	using storage = createInMemoryStorage();
	const { crawlRuns } = storage.repos;
	const options = createCrawlOptionsFixture();
	crawlRuns.createRun("old", options);
	const update = getTestDatabase(storage).query(
		"UPDATE crawl_runs SET options_json=?, created_at=? WHERE id='old'",
	);
	const { countMedia: _, followExternalLinks: __, ...rest } = options;
	const createdAt = "2026-02-28 00:00:00";
	for (const invalid of [
		{ ...rest, crawlMethod: "links", saveMedia: false },
		{ ...rest, countMedia: false },
		{ ...options, crawlMethod: "full", saveMedia: false },
	]) {
		update.run(JSON.stringify(invalid), createdAt);
		expect(() => crawlRuns.getById("old")).toThrow("outside the current contract");
	}
	update.run(JSON.stringify(options), "2026-02-30 00:00:00");
	expect(() => crawlRuns.getById("old")).toThrow("timestamp outside the date-time contract");
	update.run(JSON.stringify(options), createdAt);
	expect(crawlRuns.getById("old")).toMatchObject({
		options,
		createdAt: "2026-02-28T00:00:00.000Z",
	});
});

test("preserves fractional list bounds against second-precision storage", () => {
	using storage = createInMemoryStorage();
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

test("run lists isolate statuses, use UTC bounds and reject sequence gaps without changing the checkpoint", () => {
	using storage = createInMemoryStorage();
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
});

test("startup and settlement timestamps reflect when the runtime actually started", () => {
	using storage = createInMemoryStorage();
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
});

test("a resumed run keeps the time of its first start and drops the reason of its pause", () => {
	using storage = createInMemoryStorage();
	const { crawlRuns } = storage.repos;
	const { id } = crawlRuns.createRun("resumed", createCrawlOptionsFixture());
	crawlRuns.transition(id, "paused", { stopReason: "Pause requested", eventSequence: 3 });
	getTestDatabase(storage).run("UPDATE crawl_runs SET started_at = '2026-01-01 00:00:00'");
	expect(
		crawlRuns.transition(id, "starting", { stopReason: null, eventSequence: 3 }),
	).toMatchObject({ startedAt: "2026-01-01T00:00:00.000Z", stopReason: null });
});

test.each(["completed", "stopped", "failed", "paused", "interrupted"] as const)(
	"a %s run keeps its queue and host delays only if it can resume, and never touches another run",
	(status) => {
		using storage = createInMemoryStorage();
		const { crawlDomainState, crawlQueue, crawlRuns } = storage.repos;
		const delay = { delayKey: "example.com", delayMs: 250, nextAllowedAt: 1000 };
		for (const id of ["ending", "other"]) {
			crawlRuns.createRun(id, createCrawlOptionsFixture());
			crawlDomainState.upsert(id, delay);
		}
		crawlRuns.transition("ending", status, { stopReason: null, eventSequence: 0 });

		const left = (id: string) => [
			crawlQueue.listPending(id).length,
			crawlDomainState.listByCrawlId(id),
		];
		const resumable = status === "paused" || status === "interrupted";
		expect(left("ending")).toEqual(resumable ? [1, [delay]] : [0, []]);
		expect(left("other")).toEqual([1, [delay]]);
	},
);
