import { describe, expect, mock, test } from "bun:test";
import { createCrawlOptionsFixture } from "../../../__tests__/runtimeFixture.js";
import { CrawlQueue, type QueueItem } from "../CrawlQueue.js";
import { CrawlState } from "../CrawlState.js";

const options = createCrawlOptionsFixture({
	target: "https://example.com",
	crawlDepth: 2,
	maxPages: 10,
	retryLimit: 1,
});

describe("CrawlQueue", () => {
	test("rejects redirect history on unattempted or corrupted pending records", () => {
		const queue = new CrawlQueue(options, new CrawlState(options), {
			enqueueMany() {},
			reschedule() {},
			clear() {},
		});
		const item = { url: "https://example.com/", domain: "example.com", depth: 0, availableAt: 0 };
		for (const history of [
			{ redirectUrl: "https://example.com/next", retries: 0 },
			{ redirectUrl: "not a URL", retries: 1 },
			{ redirectUrl: "https://example.com/next#fragment", retries: 1 },
		]) {
			expect(() => queue.restore([{ ...item, ...history }])).toThrow("Invalid redirect history");
		}
	});

	test("queue ownership isolates restored records and publishes immutable work to adapters and workers", () => {
		const saved: QueueItem[] = [];
		const queue = new CrawlQueue(options, new CrawlState(options), {
			enqueueMany: (items) => saved.push(...items),
			reschedule: (item) => {
				saved.push(item);
			},
			clear: () => {},
		});
		const restored = {
			url: "https://example.com/restored",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 0,
		};
		queue.restore([restored]);
		restored.url = "https://elsewhere.example/changed";
		restored.availableAt = 50_000;
		const active = queue.nextReady(100).item;
		expect(active?.url).toBe("https://example.com/restored");
		if (!active) throw new Error("Expected restored work");
		expect(Reflect.set(active, "url", restored.url)).toBe(false);
		expect(queue.tryScheduleRetry(active, 0, "https://other.example/next")).toBe(true);
		expect(saved[0]?.redirectUrl).toBe("https://other.example/next");
		queue.markDone(active);
		expect(queue.activeCount).toBe(0);
		queue.enqueueNormalized({
			url: "https://example.com/new",
			domain: "example.com",
			depth: 1,
			retries: 0,
		});
		for (const record of saved) {
			expect(Reflect.set(record, "url", restored.url)).toBe(false);
		}
		expect(queue.nextReady(Date.now() + 1000).item?.url).toBe("https://example.com/restored");
		expect(queue.nextReady(Date.now() + 2000).item?.url).toBe("https://example.com/new");
	});

	test("discard commits durable removal, closes admission, and retains active ownership", () => {
		const durableUrls = new Set<string>();
		let failClear = true;
		const queue = new CrawlQueue(options, new CrawlState(options), {
			enqueueMany: (items) => {
				for (const item of items) durableUrls.add(item.url);
			},
			reschedule: (item) => {
				durableUrls.add(item.url);
			},
			clear: () => {
				if (failClear) throw new Error("clear failed");
				durableUrls.clear();
			},
		});
		for (const name of ["active", "pending"]) {
			queue.enqueueNormalized({
				url: `https://example.com/${name}`,
				domain: "example.com",
				depth: 1,
				retries: 0,
				availableAt: 0,
			});
		}
		const active = queue.nextReady(100).item;
		if (!active) throw new Error("Expected active work");
		expect(() => queue.discard()).toThrow("clear failed");
		expect(queue.pendingCount).toBe(1);
		expect(durableUrls.size).toBe(2);
		expect(queue.tryScheduleRetry(active, 0)).toBe(true);
		failClear = false;
		queue.discard();
		expect(queue.pendingCount).toBe(0);
		expect(durableUrls.size).toBe(0);
		expect(queue.activeCount).toBe(1);
		expect(queue.tryScheduleRetry(active, 0)).toBe(false);
		const lateItem = {
			url: "https://example.com/late",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 0,
		};
		expect(queue.enqueueNormalized(lateItem)).toBe(false);
		expect(() => queue.restore([lateItem])).toThrow("discarded queue");
		expect(queue.pendingCount).toBe(0);
		expect(durableUrls.size).toBe(0);
		queue.markDone(active);
		expect(queue.activeCount).toBe(0);
	});

	test("rejects restored depth and retry policy before exposing queued work", () => {
		for (const invalid of [
			{ depth: 3, retries: 0, message: "queued depth" },
			{ depth: 1, retries: 1, message: "queued retries" },
		]) {
			const state = new CrawlState({ ...options, crawlDepth: 2, retryLimit: 0 });
			const queue = new CrawlQueue({ ...options, retryLimit: 0 }, state, {
				enqueueMany: mock(() => undefined),
				reschedule: mock(() => undefined),
				clear: mock(() => undefined),
			});

			expect(() =>
				queue.restore([
					{
						url: "https://example.com/restored",
						domain: "example.com",
						depth: invalid.depth,
						retries: invalid.retries,
						availableAt: 0,
					},
				]),
			).toThrow(invalid.message);
			expect(queue.pendingCount).toBe(0);
		}
	});

	test("rejects restored external work with external links disabled", () => {
		const state = new CrawlState(options);
		const queue = new CrawlQueue(options, state, {
			enqueueMany: mock(() => undefined),
			reschedule: mock(() => undefined),
			clear: mock(() => undefined),
		});

		expect(() =>
			queue.restore([
				{
					url: "https://external.example/page",
					domain: "external.example",
					depth: 1,
					retries: 0,
					availableAt: 0,
				},
			]),
		).toThrow("with external links disabled");
		expect(queue.pendingCount).toBe(0);
	});

	test("durable enqueue succeeds before queue and admission state become visible", () => {
		const state = new CrawlState({ ...options, maxPagesPerDomain: 1 });
		const queue = new CrawlQueue(options, state, {
			enqueueMany: () => {
				throw new Error("queue persistence failed");
			},
			reschedule: mock(() => undefined),
			clear: mock(() => undefined),
		});

		expect(() =>
			queue.enqueueNormalized({
				url: "https://example.com/persistence-failure",
				domain: "example.com",
				depth: 1,
				retries: 0,
			}),
		).toThrow("queue persistence failed");
		expect(queue.pendingCount).toBe(0);
		expect(state.canAdmit("https://example.com/persistence-failure", "example.com")).toBe(true);
	});

	test("a failed hostname write leaves the same work ready and unclaimed", () => {
		let fail = true;
		const persist = mock(() => {
			if (fail) throw new Error("delay persistence failed");
		});
		const state = new CrawlState(options, { onDomainStateChanged: persist });
		const queue = new CrawlQueue(options, state, {
			enqueueMany: () => {},
			reschedule: () => {},
			clear: () => {},
		});
		const item = {
			url: "https://example.com/a",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 100,
		};
		queue.restore([item]);
		expect(() => queue.nextReady(100)).toThrow("delay persistence failed");
		expect(queue.pendingCount).toBe(1);
		expect(queue.activeCount).toBe(0);
		expect(state.timeUntilDomainReady("example.com", 100)).toBe(0);
		fail = false;
		expect(queue.nextReady(100).item).toEqual(item);
		expect(persist).toHaveBeenCalledTimes(2);
	});

	test("one hostname lane spans schemes and ports without reordering delayed work", () => {
		const settings = { ...options, followExternalLinks: true };
		const state = new CrawlState(settings);
		const queue = new CrawlQueue(settings, state, {
			enqueueMany: () => {},
			reschedule: () => {},
			clear: () => {},
		});
		const urls = [
			"http://example.com:8080/a",
			"https://example.com/b",
			"https://other.example/c",
			"https://example.com/d",
		];
		queue.restore(
			urls.map((url) => ({
				url,
				domain: new URL(url).hostname,
				depth: 1,
				retries: 0,
				availableAt: 100,
			})),
		);
		expect(queue.nextReady(100).item?.url).toBe(urls[0]);
		expect(queue.nextReady(100).item?.url).toBe(urls[2]);
		expect(queue.nextReady(200)).toEqual({ item: null, waitMs: 100 });
		expect(queue.nextReady(300).item?.url).toBe(urls[1]);
		expect(queue.nextReady(500).item?.url).toBe(urls[3]);
	});

	test("only the current attempt can schedule one bounded retry or release active ownership", () => {
		const settings = { ...options, crawlDelay: 0 };
		const reschedule = mock(() => undefined);
		const queue = new CrawlQueue(settings, new CrawlState(settings), {
			enqueueMany: () => {},
			reschedule,
			clear: () => {},
		});
		const item = {
			url: "https://example.com/retry",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 0,
		};
		expect(() => queue.enqueueNormalized({ ...item, retries: 1 })).toThrow("without retries");
		expect(() => queue.tryScheduleRetry(item, 0)).toThrow("current active attempt");
		queue.enqueueNormalized(item);
		const active = queue.nextReady(0).item;
		if (!active) throw new Error("Expected active work");
		expect(() => queue.tryScheduleRetry({ ...active }, 0)).toThrow("current active attempt");
		for (const delay of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, Number.MAX_SAFE_INTEGER]) {
			expect(() => queue.tryScheduleRetry(active, delay)).toThrow("Retry delay");
		}
		expect(reschedule).not.toHaveBeenCalled();
		expect(queue.pendingCount).toBe(0);
		expect(queue.tryScheduleRetry(active, 0)).toBe(true);
		expect(() => queue.tryScheduleRetry(active, 0)).toThrow("already scheduled");
		expect(queue.pendingCount).toBe(1);
		expect(reschedule).toHaveBeenCalledTimes(1);
		queue.markDone(active);
		const retry = queue.nextReady().item;
		if (!retry) throw new Error("Expected retried work");
		reschedule.mockClear();
		expect(() => queue.markDone(active)).toThrow("current active attempt");
		expect(() => queue.tryScheduleRetry(active, 0)).toThrow("current active attempt");
		expect(queue.activeCount).toBe(1);
		expect(queue.tryScheduleRetry(retry, 0)).toBe(false);
		expect(queue.pendingCount).toBe(0);
		expect(reschedule).not.toHaveBeenCalled();
		queue.markDone(retry);
		expect(queue.activeCount).toBe(0);
	});

	test("zero retry capacity rejects even the first retry without persisting work", () => {
		const settings = { ...options, retryLimit: 0, crawlDelay: 0 };
		const reschedule = mock(() => undefined);
		const queue = new CrawlQueue(settings, new CrawlState(settings), {
			enqueueMany: () => {},
			reschedule,
			clear: () => {},
		});
		queue.enqueueNormalized({
			url: "https://example.com/no-retries",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 0,
		});
		const active = queue.nextReady(0).item;
		if (!active) throw new Error("Expected active work");
		expect(queue.tryScheduleRetry(active, 0)).toBe(false);
		expect(queue.pendingCount).toBe(0);
		expect(queue.activeCount).toBe(1);
		expect(reschedule).not.toHaveBeenCalled();
	});

	test("keeps a rescheduled item pending for the completion owner", () => {
		const reschedule = mock(() => undefined);
		const settings = { ...options, crawlDelay: 0, maxConcurrentRequests: 2 };
		const queue = new CrawlQueue(settings, new CrawlState(settings), {
			enqueueMany: mock(() => undefined),
			reschedule,
			clear: mock(() => undefined),
		});
		const item = {
			url: "https://example.com/rate",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 0,
		};

		queue.enqueueNormalized(item);
		const active = queue.nextReady().item;
		if (!active) throw new Error("Expected active work");
		expect(queue.tryScheduleRetry(active, 0)).toBe(true);
		queue.markDone(active);
		expect(reschedule).toHaveBeenCalledWith(expect.objectContaining({ retries: 1 }));

		const ready = queue.nextReady(Date.now() + 1);
		expect(ready.item?.retries).toBe(1);
		if (!ready.item) {
			throw new Error("Expected retried queue item");
		}

		queue.markDone(ready.item);
		expect(queue.activeCount).toBe(0);
	});

	test("failed retry persistence cannot expose an in-memory retry", () => {
		const settings = { ...options, crawlDelay: 0, maxConcurrentRequests: 2 };
		const queue = new CrawlQueue(settings, new CrawlState(settings), {
			enqueueMany: mock(() => undefined),
			reschedule: () => {
				throw new Error("retry persistence failed");
			},
			clear: mock(() => undefined),
		});
		queue.enqueueNormalized({
			url: "https://example.com/retry-write-failure",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 0,
		});
		const active = queue.nextReady(Date.now()).item;
		if (!active) {
			throw new Error("Expected active queue item");
		}

		expect(() => queue.tryScheduleRetry(active, 0)).toThrow("retry persistence failed");
		queue.markDone(active);
		expect(queue.pendingCount).toBe(0);
		expect(queue.nextReady(Date.now()).item).toBeNull();
	});

	test("does not dispatch a retried URL while the original item is active", () => {
		const settings = { ...options, crawlDelay: 0, maxConcurrentRequests: 2 };
		const queue = new CrawlQueue(settings, new CrawlState(settings), {
			enqueueMany: mock(() => undefined),
			reschedule: mock(() => undefined),
			clear: mock(() => undefined),
		});

		queue.enqueueNormalized({
			url: "https://example.com/rate",
			domain: "example.com",
			depth: 1,
			retries: 0,
			availableAt: 0,
		});
		const active = queue.nextReady(Date.now()).item;
		if (!active) {
			throw new Error("Expected active queue item");
		}

		queue.tryScheduleRetry(active, 0);

		expect(queue.nextReady(Date.now() + 1).item).toBeNull();
		expect(queue.activeCount).toBe(1);

		queue.markDone(active);
		expect(queue.nextReady(Date.now() + 1).item).toEqual(
			expect.objectContaining({
				url: "https://example.com/rate",
				retries: 1,
			}),
		);
	});
});

test("a bad later checkpoint never admits an earlier item or consumes its budget", () => {
	const valid = {
		url: "https://example.com/first",
		domain: "example.com",
		depth: 2,
		retries: 1,
		availableAt: 0,
	};
	const next = { ...valid, url: "https://example.com/second" };
	const state = new CrawlState(options);
	const queue = new CrawlQueue(options, state, { enqueueMany() {}, reschedule() {}, clear() {} });
	for (const change of [
		{ depth: -1 },
		{ depth: 1.5 },
		{ depth: 3 },
		{ retries: -1 },
		{ retries: 2 },
		{ retries: 0.5 },
		{ availableAt: -1 },
		{ availableAt: 1.1 },
		{ domain: "wrong.example" },
		{ url: "https://example.com/second#hash" },
		{ url: valid.url },
	]) {
		expect(() => queue.restore([valid, { ...next, ...change }])).toThrow();
		expect(queue.pendingCount).toBe(0);
		expect(state.remainingAdmissionCapacity()).toBe(10);
	}
	queue.restore([valid, next]);
	expect(queue.nextReady(0).item).toEqual(valid);
	expect(queue.nextReady(1)).toEqual({ item: null, waitMs: 199 });
	expect(queue.nextReady(200).item).toEqual(next);
});
