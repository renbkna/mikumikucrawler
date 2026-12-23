import { describe, expect, mock, test } from "bun:test";
import type { CrawlOptions } from "../../../../shared/contracts/index.js";
import { createCrawlOptionsFixture } from "../../../__tests__/runtimeFixture.js";
import { CrawlQueue, type QueueItem } from "../CrawlQueue.js";
import { CrawlState } from "../CrawlState.js";
import { HostSchedule } from "../HostSchedule.js";

const options = createCrawlOptionsFixture({
	target: "https://example.com",
	crawlDepth: 2,
	maxPages: 10,
	retryLimit: 1,
});

/** A newly found page of the crawled site. */
const found = (path: string) => ({
	url: `https://example.com/${path}`,
	domain: "example.com",
	depth: 1,
	parentUrl: options.target,
});

/** A queue whose writes succeed and are forgotten, except for the given ones. */
function createQueue(
	settings: CrawlOptions,
	{
		state = new CrawlState(settings),
		hosts = new HostSchedule(settings.crawlDelay),
		...writes
	}: { state?: CrawlState; hosts?: HostSchedule } & Partial<
		ConstructorParameters<typeof CrawlQueue>[3]
	> = {},
) {
	const forget = () => {};
	return new CrawlQueue(settings, state, hosts, {
		enqueue: forget,
		shortenPath: forget,
		reschedule: forget,
		clear: forget,
		...writes,
	});
}

describe("CrawlQueue", () => {
	test("rejects redirect history on unattempted or corrupted pending records", () => {
		const queue = createQueue(options);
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
		const queue = createQueue(options, {
			enqueue: (item) => saved.push(item),
			reschedule: (item) => {
				saved.push(item);
			},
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
		queue.enqueueNormalized(found("new"));
		for (const record of saved) {
			expect(Reflect.set(record, "url", restored.url)).toBe(false);
		}
		expect(queue.nextReady(Date.now() + 1000).item?.url).toBe("https://example.com/restored");
		expect(queue.nextReady(Date.now() + 2000).item?.url).toBe("https://example.com/new");
	});

	test("discard commits durable removal, closes admission, and retains active ownership", () => {
		const durableUrls = new Set<string>();
		let failClear = true;
		const queue = createQueue(options, {
			enqueue: (item) => {
				durableUrls.add(item.url);
			},
			reschedule: (item) => {
				durableUrls.add(item.url);
			},
			clear: () => {
				if (failClear) throw new Error("clear failed");
				durableUrls.clear();
			},
		});
		for (const name of ["active", "pending"]) queue.enqueueNormalized(found(name));
		const active = queue.nextReady().item;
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
		const late = found("late");
		expect(queue.enqueueNormalized(late)).toBe(false);
		expect(() => queue.restore([{ ...late, retries: 0, availableAt: 0 }])).toThrow(
			"discarded queue",
		);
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
			const queue = createQueue({ ...options, retryLimit: 0 }, { state });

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
		const queue = createQueue(options, { state });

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
		const queue = createQueue(options, {
			state,
			enqueue: () => {
				throw new Error("queue persistence failed");
			},
		});

		expect(() => queue.enqueueNormalized(found("persistence-failure"))).toThrow(
			"queue persistence failed",
		);
		expect(queue.pendingCount).toBe(0);
		expect(state.canAdmit("https://example.com/persistence-failure", "example.com")).toBe(true);
	});

	test("a host with a request in line starts no page, and other hosts go on", () => {
		const settings = { ...options, followExternalLinks: true };
		const hosts = new HostSchedule(settings.crawlDelay);
		const queue = createQueue(settings, { hosts });
		queue.restore(
			["https://example.com/a", "https://other.example/b"].map((url) => ({
				url,
				domain: new URL(url).hostname,
				depth: 1,
				retries: 0,
				availableAt: 0,
			})),
		);
		hosts.enter("example.com").tryLeave(0);
		const redirect = hosts.enter("example.com");
		// The page delay of example.com is over, but the redirect was there first.
		expect(queue.nextReady(200).item?.url).toBe("https://other.example/b");
		expect(queue.nextReady(200)).toEqual({ item: null, waitMs: expect.any(Number) });
		redirect.tryLeave(200);
		expect(queue.nextReady(399)).toEqual({ item: null, waitMs: 1 });
		expect(queue.nextReady(400).item?.url).toBe("https://example.com/a");
	});

	test("an item that gave up its turn returns to its place with its retries and history", () => {
		const reschedule = mock(() => undefined);
		const settings = { ...options, crawlDelay: 0 };
		const queue = createQueue(settings, {
			reschedule,
		});
		const first = {
			url: "https://example.com/a",
			domain: "example.com",
			depth: 1,
			retries: 1,
			availableAt: 0,
			redirectUrl: "https://example.com/moved",
		};
		const second = { ...first, url: "https://example.com/b" };
		queue.restore([first, second]);
		const active = queue.nextReady(100).item;
		if (!active) throw new Error("Expected active work");
		expect(queue.pendingCount).toBe(1);
		queue.postpone(active);
		expect(queue.pendingCount).toBe(2);
		queue.markDone(active);
		expect(reschedule).not.toHaveBeenCalled();
		expect(() => queue.postpone(active)).toThrow("current active attempt");

		const again = queue.nextReady(100).item;
		expect(again).toEqual(first);
		if (!again) throw new Error("Expected the item again");
		queue.postpone(again, 500);
		expect(reschedule).toHaveBeenCalledWith({ ...first, availableAt: 500 });
		queue.markDone(again);
		expect(queue.nextReady(100).item).toEqual(second);
		const last = queue.nextReady(500).item;
		expect(last).toEqual({ ...first, availableAt: 500 });
		if (!last) throw new Error("Expected the item once more");
		queue.discard();
		queue.postpone(last);
		queue.markDone(last);
		expect(queue.pendingCount).toBe(0);
	});

	test("one hostname lane spans schemes and ports without reordering delayed work", () => {
		const settings = { ...options, followExternalLinks: true };
		const state = new CrawlState(settings);
		const queue = createQueue(settings, { state });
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
		const queue = createQueue(settings, {
			reschedule,
		});
		const item = found("retry");
		expect(() => queue.tryScheduleRetry({ ...item, retries: 0, availableAt: 0 }, 0)).toThrow(
			"current active attempt",
		);
		queue.enqueueNormalized(item);
		const active = queue.nextReady().item;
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
		const queue = createQueue(settings, {
			reschedule,
		});
		queue.enqueueNormalized(found("no-retries"));
		const active = queue.nextReady().item;
		if (!active) throw new Error("Expected active work");
		expect(queue.tryScheduleRetry(active, 0)).toBe(false);
		expect(queue.pendingCount).toBe(0);
		expect(queue.activeCount).toBe(1);
		expect(reschedule).not.toHaveBeenCalled();
	});

	test("keeps a rescheduled item pending for the completion owner", () => {
		const reschedule = mock(() => undefined);
		const settings = { ...options, crawlDelay: 0, maxConcurrentRequests: 2 };
		const queue = createQueue(settings, {
			reschedule,
		});
		queue.enqueueNormalized(found("rate"));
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
		const queue = createQueue(settings, {
			reschedule: () => {
				throw new Error("retry persistence failed");
			},
		});
		queue.enqueueNormalized(found("retry-write-failure"));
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
		const queue = createQueue(settings);

		queue.enqueueNormalized(found("rate"));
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
	const queue = createQueue(options, { state });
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

test("only a shorter path to an unfinished page counts, and the page keeps its place", () => {
	const shortenPath = mock(() => {});
	const settings = { ...options, crawlDepth: 5, crawlDelay: 0 };
	const queue = createQueue(settings, { shortenPath });
	const [first, second] = ["first", "second"].map((path) => ({
		...found(path),
		depth: 3,
		retries: 1,
		availableAt: 0,
		redirectUrl: "https://example.com/moved",
	}));
	if (!first || !second) throw new Error("Missing fixture");
	queue.restore([first, second]);
	const via = (depth: number) => ({ depth, parentUrl: `https://example.com/at-${depth - 1}` });
	for (const depth of [4, 3]) queue.shortenPath({ ...first, ...via(depth) });
	queue.shortenPath({ ...found("unknown"), depth: 1 });
	expect(shortenPath).not.toHaveBeenCalled();

	queue.shortenPath({ ...first, ...via(2) });
	const shortened = { ...first, ...via(2) };
	expect(shortenPath).toHaveBeenCalledWith(shortened);
	const active = queue.nextReady(0).item;
	expect(active).toEqual(shortened);
	if (!active) throw new Error("Expected active work");

	// A page that is being requested counts from it too, and still leaves the queue when it is done.
	queue.shortenPath({ ...first, ...via(1) });
	expect(queue.depthOf(first.url)).toBe(1);
	expect(shortenPath).toHaveBeenCalledTimes(2);
	expect(queue.pendingCount).toBe(1);
	queue.markDone(active);
	queue.shortenPath({ ...first, ...via(0) });
	expect(shortenPath).toHaveBeenCalledTimes(2);
	expect(() => queue.depthOf(first.url)).toThrow("not in the queue");
	expect(queue.nextReady(0).item).toEqual(second);
});

test.each(["postpone", "tryScheduleRetry"] as const)(
	"%s puts a page back with the shorter path found during its attempt",
	(putBack) => {
		const queue = createQueue({ ...options, crawlDelay: 0 });
		queue.restore([{ ...found("page"), depth: 2, retries: 0, availableAt: 0 }]);
		const active = queue.nextReady(0).item;
		if (!active) throw new Error("Expected active work");
		queue.shortenPath(found("page"));
		queue[putBack](active, 0);
		queue.markDone(active);
		expect(queue.nextReady().item).toMatchObject(found("page"));
	},
);

test("a shorter path that cannot be saved is not used", () => {
	const queue = createQueue(options, {
		shortenPath: () => {
			throw new Error("path write failed");
		},
	});
	const waiting = { ...found("page"), depth: 2, retries: 0, availableAt: 0 };
	queue.restore([waiting]);
	expect(() => queue.shortenPath(found("page"))).toThrow("path write failed");
	expect(queue.nextReady(0).item).toEqual(waiting);
});
