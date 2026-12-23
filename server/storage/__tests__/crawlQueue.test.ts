import { expect, setSystemTime, test } from "bun:test";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";
import { CrawlQueue, type QueueItem } from "../../domain/crawl/CrawlQueue.js";
import { CrawlState } from "../../domain/crawl/CrawlState.js";
import { HostSchedule } from "../../domain/crawl/HostSchedule.js";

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
	expect(() => getTestDatabase(storage).exec("UPDATE crawl_terminal_urls SET depth=NULL")).toThrow(
		"NOT NULL",
	);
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
