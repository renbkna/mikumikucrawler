import { describe, expect, mock, test } from "bun:test";
import type { CrawlCounters, CrawlOptions, CrawlSummary } from "../../../shared/contracts/index.js";
import {
	createCrawlOptionsFixture,
	htmlDocumentResponse,
	htmlResponse,
	silentLogger,
	successfulHtmlHttpClient,
	waitFor,
} from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";
import { CRAWL_QUEUE_CONSTANTS } from "../../constants.js";
import { DynamicRenderer } from "../../domain/crawl/DynamicRenderer.js";
import { RobotsService } from "../../domain/crawl/RobotsService.js";
import type { CrawlRenderer } from "../../domain/crawl/rendering/contracts.js";
import type { HttpClient } from "../../outbound/HttpClient.js";
import type { Storage } from "../../storage/db.js";
import { WorkPermitPool } from "../../utils/WorkPermitPool.js";
import {
	CrawlManager,
	CrawlRuntimeCapacityError,
	type ResumeCrawlResult,
} from "../CrawlManager.js";
import { CrawlRuntime } from "../CrawlRuntime.js";
import { EventStream } from "../EventStream.js";

function createOptions(target = "https://example.com"): CrawlOptions {
	return createCrawlOptionsFixture({ target: new URL(target).href, crawlDepth: 2, maxPages: 2 });
}

function createManager(
	httpClient: HttpClient = successfulHtmlHttpClient,
	storage = createInMemoryStorage(),
) {
	const eventStream = trackedEventStream();

	return {
		storage,
		eventStream,
		manager: new CrawlManager({
			logger: silentLogger,
			repos: storage.repos,
			eventStream,
			httpClient,
			storageBudget: storage.budget,
		}),
	};
}

const publishedSequences = new WeakMap<EventStream, Map<string, number>>();

/** An EventStream that records the last sequence published per crawl. */
function trackedEventStream(): EventStream {
	const eventStream = new EventStream();
	const sequences = new Map<string, number>();
	publishedSequences.set(eventStream, sequences);
	const publish = eventStream.publish.bind(eventStream);
	eventStream.publish = (crawlId, sequence, type, payload) => {
		sequences.set(crawlId, sequence);
		return publish(crawlId, sequence, type, payload);
	};
	return eventStream;
}

function lastPublishedSequence(eventStream: EventStream, crawlId: string): number {
	return publishedSequences.get(eventStream)?.get(crawlId) ?? 0;
}

/** Direct runtime tests drive startup and cleanup races without a manager. */
function runtimeFor(
	storage: Storage,
	crawlId: string,
	eventStream: EventStream,
	httpClient: HttpClient,
	overrides: { dynamicRenderer?: CrawlRenderer; localSeedUrl?: string } = {},
): CrawlRuntime {
	const crawl = storage.repos.crawlRuns.getById(crawlId);
	if (!crawl) throw new Error(`Missing test crawl ${crawlId}`);
	return new CrawlRuntime(crawl, {
		logger: silentLogger,
		repos: storage.repos,
		reserveStorage: (pagesScanned) =>
			storage.budget.reserve(crawlId, { maxPages: crawl.options.maxPages, pagesScanned }),
		eventStream,
		httpClient,
		robotsService: new RobotsService(httpClient, silentLogger),
		dynamicRenderer: new DynamicRenderer({ enabled: false, logger: silentLogger, httpClient }),
		acquirePdfWork: new WorkPermitPool(1).acquire,
		onSettled: () => storage.budget.release(crawlId),
		...overrides,
	});
}

function createCrawl(manager: CrawlManager, options: CrawlOptions) {
	return manager.create(crypto.randomUUID(), options);
}

function createCleanupControlledRenderer(
	closeStarted: PromiseWithResolvers<void>,
	releaseClose: PromiseWithResolvers<void>,
): CrawlRenderer {
	return {
		isEnabled: () => false,
		initialize: async () => undefined,
		render: async () => ({ type: "staticFallback", reason: "renderer-unavailable" }),
		close: async () => {
			closeStarted.resolve();
			await releaseClose.promise;
		},
	};
}

describe("crawl manager contract", () => {
	test("direct runtime construction rejects an active or completed crawl", () => {
		const storage = createInMemoryStorage();
		try {
			const { crawlRuns } = storage.repos;
			const id = "invalid-start";
			crawlRuns.createRun(id, createOptions());
			for (const status of ["running", "completed"] as const) {
				crawlRuns.transition(id, status, { stopReason: null, eventSequence: 0 });
				expect(() => runtimeFor(storage, id, new EventStream(), successfulHtmlHttpClient)).toThrow(
					`Cannot start runtime from ${status}`,
				);
			}
		} finally {
			storage.close();
		}
	});

	test("create -> run -> complete", async () => {
		const { manager, storage, eventStream } = createManager();
		const id = crypto.randomUUID();
		const messages: string[] = [];
		const progress: number[] = [];
		let terminal: CrawlCounters | undefined;
		eventStream.subscribe(id, (event) => {
			if (event.type === "crawl.log") messages.push(event.payload.message);
			if (event.type === "crawl.progress") progress.push(event.payload.counters.pagesScanned);
			if (event.type === "crawl.completed") terminal = event.payload.counters;
		});
		const created = manager.create(id, createOptions());
		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);

		expect(messages).toContain("[HTTP] https://example.com/");
		expect(progress[0]).toBe(0);
		expect(progress.at(-1)).toBe(1);
		expect(terminal).toEqual(completed?.counters);
		expect(completed?.counters.pagesScanned).toBe(1);
		expect(completed?.counters.pagesScanned).toBe(
			(completed?.counters.successCount ?? 0) +
				(completed?.counters.failureCount ?? 0) +
				(completed?.counters.skippedCount ?? 0),
		);
		expect(storage.repos.pages.listSnapshot(created.id).pages.map((page) => page.url)).toEqual([
			"https://example.com/",
		]);
		expect(storage.repos.crawlRuns.getById(created.id)?.eventSequence).toBe(
			lastPublishedSequence(eventStream, created.id),
		);
	});

	test("shares one robots policy load across concurrent crawls", async () => {
		let robotsFetches = 0;
		let releaseRobots!: () => void;
		const robotsGate = new Promise<void>((resolve) => {
			releaseRobots = resolve;
		});
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				if (url.endsWith("/robots.txt")) {
					robotsFetches += 1;
					await robotsGate;
					return new Response("User-agent: *\nAllow: /");
				}

				return htmlResponse("shared robots policy");
			},
		};
		const { manager, storage } = createManager(httpClient);
		const first = createCrawl(manager, {
			...createOptions("https://shared-policy.example/one"),
			respectRobots: true,
		});
		const second = createCrawl(manager, {
			...createOptions("https://shared-policy.example/two"),
			respectRobots: true,
		});

		await waitFor(
			() => robotsFetches,
			(count) => count > 0,
		);
		releaseRobots();
		await Promise.all([
			waitFor(
				() => storage.repos.crawlRuns.getById(first.id),
				(crawl) => crawl?.status === "completed",
			),
			waitFor(
				() => storage.repos.crawlRuns.getById(second.id),
				(crawl) => crawl?.status === "completed",
			),
		]);

		expect(robotsFetches).toBe(1);
	});

	test("enforces robots for an explicitly permitted localhost seed", async () => {
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const requests: Array<{ url: string; allowLocalhostOnInitialRequest?: boolean }> = [];
		const httpClient: HttpClient = {
			fetch: async (request) => {
				requests.push(request);
				if (request.url.endsWith("/robots.txt")) {
					return new Response("User-agent: *\nDisallow: /");
				}
				return htmlDocumentResponse("<html><main>must not be fetched</main></html>");
			},
		};
		const crawlId = "localhost-robots";
		const options = {
			...createOptions("http://localhost:3000/"),
			respectRobots: true,
		};
		storage.repos.crawlRuns.createRun(crawlId, options);
		const runtime = runtimeFor(storage, crawlId, eventStream, httpClient, {
			localSeedUrl: options.target,
		});

		await runtime.start();

		expect(requests).toEqual([
			expect.objectContaining({
				url: "http://localhost:3000/robots.txt",
				allowLocalhostOnInitialRequest: true,
			}),
		]);
		expect(storage.repos.crawlRuns.getById(crawlId)?.counters.skippedCount).toBe(1);
	});

	test("create returns the current persisted startup snapshot", async () => {
		let releaseFetch!: () => void;
		const httpClient: HttpClient = {
			fetch: () =>
				new Promise<Response>((resolve) => {
					releaseFetch = () => resolve(htmlResponse("held"));
				}),
		};
		const { manager, storage } = createManager(httpClient);

		const created = createCrawl(manager, createOptions("https://startup.example"));
		const persisted = storage.repos.crawlRuns.getById(created.id);
		if (!persisted) {
			throw new Error("Expected created crawl to be persisted");
		}

		expect(created.status).toBe(persisted.status);
		expect(created.eventSequence).toBe(persisted.eventSequence);
		expect(created.status).not.toBe("pending");
		await waitFor(
			() => typeof releaseFetch,
			(value) => value === "function",
		);
		releaseFetch();
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);
	});

	test("runtime admission failure cannot leave a crawl identity behind", async () => {
		const { manager, storage } = createManager();
		const crawlId = "runtime-construction-retry";
		const options = createOptions("https://runtime-construction.example");
		const createRun = storage.repos.crawlRuns.createRun;
		storage.repos.crawlRuns.createRun = (id, runOptions) => {
			createRun(id, runOptions);
			throw new Error("runtime construction failed");
		};

		expect(() => manager.create(crawlId, options)).toThrow("runtime construction failed");
		expect(storage.repos.crawlRuns.getById(crawlId)).toBeNull();
		expect(storage.budget.usage().reservedBytes).toBe(0);
		expect(manager.activeRuntimeCount).toBe(0);

		storage.repos.crawlRuns.createRun = createRun;
		const retried = manager.create(crawlId, options);
		expect(retried.id).toBe(crawlId);
		await waitFor(
			() => storage.repos.crawlRuns.getById(crawlId),
			(crawl) => crawl?.status === "completed",
		);
	});

	test("response read failure cannot roll back an established runtime", async () => {
		const { manager, storage } = createManager();
		const crawlId = "established-runtime-response-failure";
		const options = createOptions("https://established-runtime.example");
		const getById = storage.repos.crawlRuns.getById.bind(storage.repos.crawlRuns);
		storage.repos.crawlRuns.getById = (id) => {
			if (id === crawlId && manager.activeRuntimeCount > 0) throw new Error("response read failed");
			return getById(id);
		};

		expect(() => manager.create(crawlId, options)).toThrow("response read failed");
		storage.repos.crawlRuns.getById = getById;
		expect(getById(crawlId)?.id).toBe(crawlId);
		expect(manager.activeRuntimeCount).toBe(1);
		expect(manager.create(crawlId, options).id).toBe(crawlId);

		await waitFor(
			() => getById(crawlId),
			(crawl) => crawl?.status === "completed",
		);
	});

	test("an interrupted runtime closes its live subscribers without a terminal event", async () => {
		const { manager, eventStream } = createManager({
			fetch: ({ signal }) =>
				new Promise<Response>((_, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		});
		const created = createCrawl(manager, createOptions("https://interrupt-subscribers.example"));
		const events: string[] = [];
		let closed = false;
		eventStream.subscribe(
			created.id,
			(event) => events.push(event.type),
			() => {
				closed = true;
			},
		);

		await manager.shutdownAll();

		expect(closed).toBe(true);
		expect(events.some((type) => type === "crawl.completed" || type === "crawl.failed")).toBe(
			false,
		);
		expect(manager.hasLiveRuntime(created.id)).toBe(false);
	});

	test("reserves and releases the process-wide active runtime capacity", async () => {
		const httpClient: HttpClient = {
			fetch: ({ signal }) =>
				new Promise<Response>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
						once: true,
					});
				}),
		};
		const { manager, storage } = createManager(httpClient);
		const activeIds = Array.from(
			{ length: CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES },
			(_, index) => createCrawl(manager, createOptions(`https://capacity-${index}.example`)).id,
		);
		const saved = storage.repos.crawlRuns.createRun("at-capacity", createOptions());
		storage.repos.crawlRuns.transition(saved.id, "paused", { stopReason: null, eventSequence: 0 });
		expect(() => manager.resume(saved.id)).toThrow(CrawlRuntimeCapacityError);
		expect(manager.get(saved.id)?.status).toBe("paused");
		manager.recoverOrphanedActiveCrawls();
		for (const id of activeIds) expect(manager.get(id)?.status).toBe("starting");
		const rejectedId = crypto.randomUUID();

		expect(() =>
			manager.create(rejectedId, createOptions("https://capacity-rejected.example")),
		).toThrow(CrawlRuntimeCapacityError);
		expect(storage.repos.crawlRuns.getById(rejectedId)).toBeNull();

		await manager.stop(activeIds[0] ?? "", "force");
		manager.create(crypto.randomUUID(), createOptions("https://capacity-replacement.example"));
		expect(manager.activeRuntimeCount).toBe(CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES);
		await manager.shutdownAll();
	});

	test("shrinks durable capacity reservations as terminal pages commit", async () => {
		const httpClient: HttpClient = {
			fetch: ({ url, signal }) => {
				if (url.endsWith("/next")) {
					return new Promise<Response>((_resolve, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
							once: true,
						});
					});
				}
				return Promise.resolve(
					htmlDocumentResponse('<html><main>first</main><a href="/next">next</a></html>'),
				);
			},
		};
		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions("https://reservation.example"),
			crawlDepth: 1,
			maxPages: 2,
		});
		const initialReservation = storage.budget.usage().reservedBytes;

		await waitFor(
			() => storage.budget.usage().reservedBytes,
			(reservedBytes) => reservedBytes === initialReservation / 2,
		);
		expect(storage.repos.crawlRuns.getById(created.id)?.counters.pagesScanned).toBe(1);

		await manager.stop(created.id, "force");
		expect(storage.budget.usage().reservedBytes).toBe(0);
	});

	test("failed child admission interrupts without consuming the redirected parent", async () => {
		const storage = createInMemoryStorage();
		const httpClient: HttpClient = {
			fetch: async (request) => {
				await request.authorize?.(request.url);
				request.onRedirect?.("https://final.example/page");
				await request.authorize?.("https://final.example/page");
				storage.repos.crawlQueue.enqueue = () => {
					throw new Error("queue write failed");
				};
				return htmlDocumentResponse(
					'<html><main>redirected</main><a href="https://child.example/">child</a></html>',
				);
			},
		};
		const { manager } = createManager(httpClient, storage);
		const crawlId = crypto.randomUUID();
		const created = manager.create(crawlId, {
			...createOptions("https://redirected.example"),
			followExternalLinks: true,
			maxPagesPerDomain: 1,
		});

		await waitFor(
			() => manager.get(created.id),
			(run) => run?.status === "interrupted",
		);
		expect(storage.repos.crawlItems.listResults(crawlId)).toEqual([]);
		expect(storage.repos.crawlQueue.listPending(crawlId).map((item) => item.url)).toEqual([
			created.target,
		]);
	});
	test("a failed retry write keeps the pending URL resumable", async () => {
		let retry = true;
		const { manager, storage } = createManager({
			fetch: async () => (retry ? new Response("retry", { status: 503 }) : htmlResponse()),
		});
		const reschedule = storage.repos.crawlQueue.reschedule;
		const id = crypto.randomUUID();
		storage.repos.crawlQueue.reschedule = () => {
			throw new Error("retry write failed");
		};
		manager.create(id, { ...createOptions(), retryLimit: 3 });
		const run = await waitFor(
			() => manager.get(id),
			(run) => run?.status === "interrupted",
		);
		expect(run?.stopReason).toContain("retry write failed");
		expect(run?.counters.pagesScanned).toBe(0);
		expect(storage.repos.crawlItems.listResults(id)).toEqual([]);
		expect(storage.repos.crawlQueue.listPending(id)).toMatchObject([{ retries: 0 }]);
		storage.repos.crawlQueue.reschedule = reschedule;
		retry = false;
		expect(manager.resume(id).type).toBe("resumed");
		await waitFor(
			() => manager.get(id),
			(run) => run?.status === "completed",
		);
		expect(storage.repos.crawlItems.listResults(id)).toMatchObject([
			{ outcome: "success", retries: 0 },
		]);
	});
	test("create and accepted resume retries preserve one caller-owned identity", async () => {
		let releaseFetch!: () => void;
		const httpClient: HttpClient = {
			fetch: () =>
				new Promise<Response>((resolve) => {
					releaseFetch = () => resolve(htmlResponse("held"));
				}),
		};
		const { manager, storage } = createManager(httpClient);
		const options = createOptions("https://idempotent.example");
		const crawlId = crypto.randomUUID();
		const created = manager.create(crawlId, options);
		const repeated = manager.create(crawlId, { ...options });
		expect(repeated.id).toBe(created.id);
		expect(storage.repos.crawlRuns.list({ limit: 25 })).toHaveLength(1);
		expect(() => manager.create(crawlId, { ...options, maxPages: options.maxPages + 1 })).toThrow(
			"already bound to different options",
		);

		await waitFor(
			() => typeof releaseFetch,
			(value) => value === "function",
		);
		releaseFetch();
		await waitFor(
			() => storage.repos.crawlRuns.getById(crawlId),
			(crawl) => crawl?.status === "completed",
		);

		const resumable = storage.repos.crawlRuns.createRun(
			"idempotent-resume",
			createOptions("https://resume-idempotent.example"),
		);
		storage.repos.crawlRuns.transition(resumable.id, "paused", {
			stopReason: "Paused",
			eventSequence: 0,
		});
		expect(manager.resume(resumable.id).type).toBe("resumed");
		expect(manager.resume(resumable.id).type).toBe("already-active");
		await waitFor(
			() => storage.repos.crawlRuns.getById(resumable.id)?.status,
			(status) => status === "running",
		);
		releaseFetch();
		await waitFor(
			() => storage.repos.crawlRuns.getById(resumable.id)?.status,
			(status) => status === "completed",
		);
	});

	test("non-progress SSE events reserve their durable sequence before delivery", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("Hello world"),
		};
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const crawlId = "crawl-seq-check";
		storage.repos.crawlRuns.createRun(crawlId, {
			...createOptions(),
			target: "https://sequence.example",
		});
		const observedSequences: Array<{ event: number; persisted: number }> = [];
		const unsubscribe = eventStream.subscribe(crawlId, (event) => {
			if (event.type === "crawl.started") {
				observedSequences.push({
					event: event.sequence,
					persisted: storage.repos.crawlRuns.getById(event.crawlId)?.eventSequence ?? -1,
				});
			}
		});

		const runtime = runtimeFor(storage, crawlId, eventStream, httpClient);
		await runtime.start();
		unsubscribe();

		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(crawlId),
			(run) => run?.status === "completed",
		);

		expect(observedSequences).toHaveLength(1);
		expect(observedSequences[0]?.persisted).toBeGreaterThanOrEqual(
			observedSequences[0]?.event ?? Number.MAX_SAFE_INTEGER,
		);
		expect(completed?.eventSequence).toBe(lastPublishedSequence(eventStream, crawlId));
	});

	test("progress event subscribers observe the persisted event sequence", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("Hello world"),
		};
		const { manager, storage, eventStream } = createManager(httpClient);
		const created = createCrawl(manager, createOptions("https://progress.example"));
		const observedSequences: Array<{
			eventSequence: number;
			persistedSequence: number;
		}> = [];
		const unsubscribe = eventStream.subscribe(created.id, (event) => {
			if (event.type !== "crawl.progress") {
				return;
			}

			observedSequences.push({
				eventSequence: event.sequence,
				persistedSequence: storage.repos.crawlRuns.getById(created.id)?.eventSequence ?? -1,
			});
		});

		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);
		unsubscribe();

		expect(observedSequences.length).toBeGreaterThan(0);
		expect(
			observedSequences.every((sequence) => sequence.persistedSequence >= sequence.eventSequence),
		).toBe(true);
	});

	test("page and settled events deliver the committed sequence without a second write", async () => {
		const { manager, storage, eventStream } = createManager();
		const runs = storage.repos.crawlRuns;
		const advance = runs.advanceEventSequence;
		const duplicates: number[] = [];
		runs.advanceEventSequence = (id, sequence) => {
			if (runs.getById(id)?.eventSequence === sequence) duplicates.push(sequence);
			advance(id, sequence);
		};
		const observed: Array<[string, number, number | undefined]> = [];
		eventStream.subscribe("single-write", (event) => {
			observed.push([event.type, event.sequence, runs.getById(event.crawlId)?.eventSequence]);
		});
		manager.create("single-write", createOptions());
		await waitFor(
			() => manager.get("single-write"),
			(run) => run?.status === "completed",
		);
		expect(observed.map(([type]) => type)).toContain("crawl.page");
		expect(observed.at(-1)?.[0]).toBe("crawl.completed");
		for (const [, sequence, persisted] of observed) expect(persisted).toBe(sequence);
		expect(duplicates).toEqual([]);
	});

	test("page events expose the identity and exact count from the committed page transaction", async () => {
		const { manager, storage, eventStream } = createManager({
			fetch: async ({ url }) => {
				switch (new URL(url).pathname) {
					case "/":
						return htmlResponse('<a href="/missing">missing</a><a href="/next">next</a>');
					case "/missing":
						return new Response("missing", { status: 404 });
					default:
						return htmlResponse("Hello world");
				}
			},
		});
		const created = createCrawl(manager, {
			...createOptions("https://page-count.example"),
			maxConcurrentRequests: 1,
			maxPages: 3,
		});
		const observedPages: Array<{
			eventId: number;
			durableId: number;
			eventCount: number;
			durableCount: number;
		}> = [];
		const unsubscribe = eventStream.subscribe(created.id, (event) => {
			if (event.type !== "crawl.page") return;
			const durableSnapshot = storage.repos.pages.listSnapshot(created.id);
			const durablePage = durableSnapshot.pages.find((page) => page.url === event.payload.url);
			if (!durablePage)
				throw new Error("Persisted page event was published before its durable row");
			observedPages.push({
				eventId: event.payload.id,
				durableId: durablePage.id,
				eventCount: event.payload.pageCount,
				durableCount: durableSnapshot.count,
			});
		});

		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);
		unsubscribe();

		expect(manager.get(created.id)?.counters.pagesScanned).toBe(3);
		expect(observedPages.map((page) => page.eventCount)).toEqual([1, 2]);
		for (const observedPage of observedPages) {
			expect(observedPage.eventId).toBeGreaterThan(0);
			expect(observedPage.eventId).toBe(observedPage.durableId);
			expect(observedPage.eventCount).toBe(observedPage.durableCount);
		}
	});

	test("live page events retain the actual discovery parent across depths", async () => {
		const { manager, eventStream } = createManager({
			fetch: async ({ url }) =>
				htmlResponse(
					new URL(url).pathname === "/"
						? '<a href="/music">Music</a>'
						: '<a href="/single">Single</a>',
				),
		});
		const id = crypto.randomUUID();
		const edges: Array<[string, string | undefined]> = [];
		const unsubscribe = eventStream.subscribe(id, (event) => {
			if (event.type === "crawl.page") edges.push([event.payload.url, event.payload.parentUrl]);
		});
		try {
			manager.create(id, { ...createOptions(), maxPages: 3 });
			await waitFor(
				() => manager.get(id),
				(run) => run?.status === "completed",
			);
			expect(edges).toEqual([
				["https://example.com/", undefined],
				["https://example.com/music", "https://example.com/"],
				["https://example.com/single", "https://example.com/music"],
			]);
		} finally {
			unsubscribe();
		}
	});

	test("completed event subscribers observe the terminal persisted status", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("Hello world"),
		};
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const crawlId = "crawl-completed-order";
		storage.repos.crawlRuns.createRun(crawlId, {
			...createOptions(),
			target: "https://complete.example",
		});
		let rowAtCompletedEvent: { status: string; eventSequence: number } | null = null;
		const unsubscribe = eventStream.subscribe(crawlId, (event) => {
			if (event.type !== "crawl.completed") {
				return;
			}

			const row = storage.repos.crawlRuns.getById(crawlId);
			rowAtCompletedEvent = row ? { status: row.status, eventSequence: row.eventSequence } : null;
		});

		const runtime = runtimeFor(storage, crawlId, eventStream, httpClient);
		await runtime.start();
		unsubscribe();

		expect(rowAtCompletedEvent as { status: string; eventSequence: number } | null).toEqual({
			status: "completed",
			eventSequence: lastPublishedSequence(eventStream, crawlId),
		});
	});

	test("throwing completed event subscribers cannot change terminal crawl status", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("Hello world"),
		};
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const crawlId = "crawl-throwing-completed-subscriber";
		storage.repos.crawlRuns.createRun(crawlId, {
			...createOptions(),
			target: "https://complete.example",
		});
		const unsubscribe = eventStream.subscribe(crawlId, (event) => {
			if (event.type === "crawl.completed") {
				throw new Error("subscriber failed");
			}
		});

		const runtime = runtimeFor(storage, crawlId, eventStream, httpClient);
		await runtime.start();
		unsubscribe();

		expect(storage.repos.crawlRuns.getById(crawlId)?.status).toBe("completed");
	});

	test("failed event subscribers observe the terminal persisted status", async () => {
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const crawlId = "crawl-failed-order";
		storage.repos.crawlRuns.createRun(crawlId, {
			...createOptions(),
			target: "https://fail.example",
		});
		let rowAtFailedEvent: CrawlSummary | null = null;
		let failedEventCounters: CrawlCounters | null = null;
		const unsubscribe = eventStream.subscribe(crawlId, (event) => {
			if (event.type !== "crawl.failed") {
				return;
			}

			rowAtFailedEvent = storage.repos.crawlRuns.getById(crawlId);
			failedEventCounters = event.payload.counters;
		});

		const runtime = runtimeFor(storage, crawlId, eventStream, successfulHtmlHttpClient, {
			dynamicRenderer: {
				isEnabled: () => true,
				initialize: () => Promise.reject(new Error("renderer defect")),
				render: () => Promise.reject(new Error("unexpected render")),
				close: async () => {},
			},
		});
		await runtime.start();
		unsubscribe();

		expect(rowAtFailedEvent as CrawlSummary | null).toMatchObject({
			status: "failed",
			stopReason: "renderer defect",
			eventSequence: lastPublishedSequence(eventStream, crawlId),
			counters: failedEventCounters as unknown as CrawlCounters,
		});
	});

	test("manager quarantines settlement write failures without losing pending work", async () => {
		const storage = createInMemoryStorage();
		const commitCompletedItem = storage.repos.crawlItems.commitCompletedItem;
		const transition = storage.repos.crawlRuns.transition;
		storage.repos.crawlItems.commitCompletedItem = () => {
			throw new Error("item commit failed");
		};
		let settlementFails = true;
		storage.repos.crawlRuns.transition = (id, status, change) => {
			if (status === "interrupted" && settlementFails) {
				settlementFails = false;
				throw new Error("settlement writer failed");
			}
			return transition(id, status, change);
		};
		const { manager } = createManager(
			{
				fetch: async () => htmlDocumentResponse("<html><body><main>retry me</main></body></html>"),
			},
			storage,
		);
		const created = createCrawl(manager, createOptions("https://terminal-writer.example"));

		const interrupted = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(crawl) => crawl?.status === "interrupted",
		);
		expect(interrupted?.stopReason).toBe("Runtime settlement failed: settlement writer failed");
		expect(manager.activeRuntimeCount).toBe(0);
		expect(storage.repos.crawlQueue.listPending(created.id)).toHaveLength(1);

		storage.repos.crawlItems.commitCompletedItem = commitCompletedItem;
		storage.repos.crawlRuns.transition = transition;
		expect(manager.resume(created.id).type).toBe("resumed");
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(crawl) => crawl?.status === "completed",
		);
	});

	test("manager retains ownership when settlement quarantine also fails", async () => {
		const storage = createInMemoryStorage();
		storage.repos.crawlItems.commitCompletedItem = () => {
			throw new Error("item commit failed");
		};
		const transition = storage.repos.crawlRuns.transition;
		const markInterrupted = mock(() => {
			throw new Error("quarantine writer failed");
		});
		storage.repos.crawlRuns.transition = (id, status, change) => {
			if (status === "interrupted") return markInterrupted();
			return transition(id, status, change);
		};
		const { manager } = createManager(
			{
				fetch: async () => htmlDocumentResponse("<html><body><main>retry me</main></body></html>"),
			},
			storage,
		);
		const created = createCrawl(manager, createOptions("https://broken-quarantine.example"));

		await waitFor(
			() => markInterrupted.mock.calls.length,
			(callCount) => callCount === 2,
		);
		expect(manager.activeRuntimeCount).toBe(1);
		expect(storage.budget.usage().reservedBytes).toBeGreaterThan(0);
		expect(storage.repos.crawlQueue.listPending(created.id)).toHaveLength(1);
	});

	test.each(["reservation", "progress"])(
		"a post-commit %s failure delivers the result or exposes a sequence gap",
		async (fault) => {
			const { manager, storage, eventStream } = createManager();
			const id = crypto.randomUUID();
			const events: { type: string; sequence: number; url?: string }[] = [];
			eventStream.subscribe(id, (event) => {
				events.push({
					type: event.type,
					sequence: event.sequence,
					...(event.type === "crawl.progress" && event.payload.result
						? { url: event.payload.result.url }
						: {}),
				});
				if (event.type === "crawl.page" && fault === "progress") {
					storage.repos.crawlRuns.advanceEventSequence = () => {
						throw new Error("progress failed");
					};
				}
			});
			const reserve = storage.budget.reserve.bind(storage.budget);
			storage.budget.reserve = (key, request, establish) => {
				if (fault === "reservation" && request.pagesScanned > 0)
					throw new Error("reservation failed");
				reserve(key, request, establish);
			};
			const created = manager.create(id, createOptions());
			const interrupted = await waitFor(
				() => manager.get(id),
				(run) => run?.status === "interrupted",
			);
			expect(interrupted?.stopReason).toBe(`Storage failed: ${fault} failed`);
			expect(storage.repos.crawlItems.listResults(id)).toMatchObject([
				{ url: created.target, outcome: "success" },
			]);
			const page = events.find((event) => event.type === "crawl.page");
			if (!page) throw new Error("Missing page event");
			expect(interrupted?.eventSequence).toBe(page.sequence + 1);
			if (fault === "reservation")
				expect(events.at(-1)).toEqual({
					type: "crawl.progress",
					sequence: page.sequence + 1,
					url: created.target,
				});
			else expect(events.at(-1)).toBe(page);
		},
	);
	test("item completion write failure persists no uncommitted counters and keeps the URL", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("committed nowhere"),
		};
		const { manager, storage } = createManager(httpClient);
		storage.repos.crawlItems.commitCompletedItem = () => {
			throw new Error("item commit failed");
		};

		const created = createCrawl(manager, createOptions("https://commit-fail.example"));
		const interrupted = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "interrupted",
		);

		expect(interrupted?.stopReason).toBe("Storage failed: item commit failed");
		expect(interrupted?.counters).toEqual(created.counters);
		expect(Array.from(storage.repos.pages.iterateForExport(created.id))).toEqual([]);
		expect(storage.repos.crawlItems.listTerminalUrls(created.id)).toEqual([]);
		expect(storage.repos.crawlQueue.listPending(created.id).map(({ url }) => url)).toEqual([
			created.target,
		]);
	});

	test("worker failure drains active workers before the run settles", async () => {
		const secondStarted = Promise.withResolvers<void>();
		let secondAborted = false;
		const httpClient: HttpClient = {
			async fetch({ url, signal }) {
				if (url.endsWith("/a")) {
					await secondStarted.promise;
					return htmlResponse("a");
				}
				if (url.endsWith("/b")) {
					if (!signal) throw new Error("Expected worker signal");
					secondStarted.resolve();
					return new Promise<Response>((_, reject) => {
						signal.addEventListener(
							"abort",
							() => {
								secondAborted = true;
								reject(signal.reason);
							},
							{ once: true },
						);
					});
				}
				return htmlResponse(
					'<a href="https://first.example/a">a</a><a href="https://second.example/b">b</a>',
				);
			},
		};
		const { manager, storage, eventStream } = createManager(httpClient);
		const originalCommit = storage.repos.crawlItems.commitCompletedItem.bind(
			storage.repos.crawlItems,
		);
		storage.repos.crawlItems.commitCompletedItem = (input) => {
			if (input.url.endsWith("/a")) {
				throw new Error("item commit failed");
			}
			return originalCommit(input);
		};

		const created = createCrawl(manager, {
			...createOptions("https://parallel.example"),
			followExternalLinks: true,
			crawlDepth: 1,
			maxPages: 3,
			maxConcurrentRequests: 2,
		});
		let abortedAtSettlement: boolean | undefined;
		const transition = storage.repos.crawlRuns.transition;
		storage.repos.crawlRuns.transition = (id, status, change) => {
			if (status === "interrupted") abortedAtSettlement = secondAborted;
			return transition(id, status, change);
		};
		await secondStarted.promise;

		const interrupted = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "interrupted",
		);
		expect(abortedAtSettlement).toBe(true);
		expect(interrupted?.eventSequence).toBe(lastPublishedSequence(eventStream, created.id));
		const durablePages = Array.from(storage.repos.pages.iterateForExport(created.id));
		const durableTerminals = storage.repos.crawlItems.listTerminalUrls(created.id);
		expect(durablePages.some((page) => page.url.endsWith("/a"))).toBe(false);
		expect(durableTerminals.map((row) => row.url)).toEqual(durablePages.map((page) => page.url));
		expect(durableTerminals.every((row) => row.outcome === "success")).toBe(true);
		expect(interrupted?.counters.pagesScanned).toBe(
			(interrupted?.counters.successCount ?? 0) +
				(interrupted?.counters.failureCount ?? 0) +
				(interrupted?.counters.skippedCount ?? 0),
		);
		expect(interrupted?.counters.successCount).toBe(durablePages.length);
	});

	test("create -> pause -> paused", async () => {
		let releaseFetch!: () => void;
		const httpClient: HttpClient = {
			fetch: () =>
				new Promise<Response>((resolve) => {
					releaseFetch = () => resolve(htmlResponse("slow"));
				}),
		};
		const { manager, storage, eventStream } = createManager(httpClient);
		const created = createCrawl(manager, createOptions("https://slow.example"));
		const events: string[] = [];
		type ObservedRunRow = {
			status: string;
			resumable: boolean;
			eventSequence: number;
		};
		let rowAtPausedEvent: ObservedRunRow | null = null;
		const unsubscribe = eventStream.subscribe(created.id, (event) => {
			events.push(event.type);
			if (event.type === "crawl.paused") {
				const row = storage.repos.crawlRuns.getById(created.id);
				rowAtPausedEvent = row
					? {
							status: row.status,
							resumable: row.resumable,
							eventSequence: row.eventSequence,
						}
					: null;
			}
		});

		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "running",
		);
		const pausePromise = manager.stop(created.id);
		expect(manager.get(created.id)).toMatchObject({
			status: "pausing",
			stopReason: "Pause requested",
		});
		releaseFetch();
		await pausePromise;

		const paused = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "paused",
		);

		expect(paused?.stopReason).toBe("Pause requested");
		expect(paused?.resumable).toBe(true);
		expect(events.slice(-3)).toEqual(["crawl.log", "crawl.progress", "crawl.paused"]);
		expect(rowAtPausedEvent as ObservedRunRow | null).toEqual({
			status: "paused",
			resumable: true,
			eventSequence: lastPublishedSequence(eventStream, created.id),
		});
		expect(paused?.eventSequence).toBe(lastPublishedSequence(eventStream, created.id));
		unsubscribe();
	});

	test("pause keeps an active transient failure retryable on resume", async () => {
		let attempts = 0;
		let releaseFirstAttempt!: () => void;
		const httpClient: HttpClient = {
			fetch: async () => {
				attempts += 1;
				if (attempts === 1) {
					return new Promise<Response>((resolve) => {
						releaseFirstAttempt = () =>
							resolve(new Response("retry", { status: 503, headers: { "retry-after": "0" } }));
					});
				}

				return htmlResponse("resumed");
			},
		};
		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions("https://pause-retry.example"),
			maxPages: 1,
			retryLimit: 1,
		});

		await waitFor(
			() => typeof releaseFirstAttempt,
			(value) => value === "function",
		);
		const pausePromise = manager.stop(created.id, "pause");
		releaseFirstAttempt();
		await pausePromise;

		expect(storage.repos.crawlRuns.getById(created.id)?.status).toBe("paused");
		expect(storage.repos.crawlQueue.listPending(created.id)).toMatchObject([{ retries: 1 }]);

		expect(manager.resume(created.id).type).toBe("resumed");
		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);
		expect(completed?.counters).toMatchObject({ successCount: 1, failureCount: 0 });
		expect(attempts).toBe(2);
	});

	test("paused event subscribers can resume because the runtime is already inactive", async () => {
		let releaseHome!: () => void;
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				if (url.endsWith("/")) {
					return new Promise<Response>((resolve) => {
						releaseHome = () =>
							resolve(
								htmlDocumentResponse(
									"<html><body><a href='https://pause-resume.example/about'>About</a><main>home</main></body></html>",
								),
							);
					});
				}

				return htmlResponse("about");
			},
		};
		const { manager, storage, eventStream } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions("https://pause-resume.example"),
			maxPages: 2,
		});
		let resumeType: ResumeCrawlResult["type"] | null = null;
		const counts: number[] = [];
		const pageCounts: number[] = [];
		const resumedEvents: string[] = [];
		const unsubscribe = eventStream.subscribe(created.id, (event) => {
			if (event.type === "crawl.page") pageCounts.push(event.payload.pageCount);
			if (event.type !== "crawl.paused" || resumeType !== null) {
				return;
			}

			counts.push(manager.activeRuntimeCount);
			resumeType = manager.resume(created.id).type;
			counts.push(manager.activeRuntimeCount);
			eventStream.subscribe(created.id, (event) => resumedEvents.push(event.type));
		});

		await waitFor(
			() => typeof releaseHome,
			(value) => value === "function",
		);
		const pausePromise = manager.stop(created.id, "pause");
		releaseHome();
		await pausePromise;

		const observedResumeType = resumeType as ResumeCrawlResult["type"] | null;
		expect(observedResumeType).toBe("resumed");
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);
		expect(pageCounts).toEqual([1, 2]);
		expect(storage.repos.pages.listSnapshot(created.id).count).toBe(2);
		expect(counts).toEqual([0, 1]);
		expect(resumedEvents.at(-1)).toBe("crawl.completed");
		expect(manager.activeRuntimeCount).toBe(0);
		expect(storage.budget.usage().reservedBytes).toBe(0);
		unsubscribe();
	});

	test("interruption -> resume", async () => {
		let aboutResolved = false;
		let releaseAbout!: () => void;
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/about'>About</a><main>home</main></body></html>",
					);
				}

				if (aboutResolved) {
					return htmlResponse("about");
				}

				return new Promise<Response>((resolve) => {
					releaseAbout = () => {
						aboutResolved = true;
						resolve(htmlResponse("about"));
					};
				});
			},
		};

		const { manager, storage, eventStream } = createManager(httpClient);
		const created = createCrawl(manager, createOptions());
		const deliveredBeforeRestart: number[] = [];
		eventStream.subscribe(created.id, (event) => deliveredBeforeRestart.push(event.sequence));

		await waitFor(
			() => typeof releaseAbout,
			(value) => value === "function",
		);

		const shutdownPromise = manager.shutdownAll();
		releaseAbout();
		await shutdownPromise;

		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "interrupted",
		);
		const durableSequenceBeforeRestart =
			storage.repos.crawlRuns.getById(created.id)?.eventSequence ?? 0;
		expect(deliveredBeforeRestart.length).toBeGreaterThan(0);
		expect(durableSequenceBeforeRestart).toBeGreaterThanOrEqual(
			Math.max(...deliveredBeforeRestart),
		);

		const restarted = createManager(httpClient, storage);
		const resumed = restarted.manager.resume(created.id);
		const deliveredAfterRestart: number[] = [];
		restarted.eventStream.subscribe(created.id, (event) =>
			deliveredAfterRestart.push(event.sequence),
		);
		expect(resumed.type).toBe("resumed");
		expect(["interrupted", "starting", "running"]).toContain(
			resumed.type === "resumed" ? resumed.crawl.status : "interrupted",
		);

		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed" && aboutResolved,
		);

		expect(completed?.counters.successCount).toBe(2);
		expect(deliveredAfterRestart.length).toBeGreaterThan(0);
		expect(Math.min(...deliveredAfterRestart)).toBeGreaterThan(durableSequenceBeforeRestart);
	});

	test("shutdown aborts the manager-owned robots policy load", async () => {
		let robotsEntered = false;
		let robotsAbortObserved = false;
		const httpClient: HttpClient = {
			fetch: ({ url, signal }) => {
				if (!url.endsWith("/robots.txt")) {
					return Promise.resolve(new Response("unused"));
				}

				robotsEntered = true;
				return new Promise<Response>((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() => {
							robotsAbortObserved = true;
							reject(signal.reason);
						},
						{ once: true },
					);
				});
			},
		};
		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions("https://shutdown-robots.example"),
			respectRobots: true,
		});

		await waitFor(
			() => robotsEntered,
			(entered) => entered,
		);
		const shutdown = await Promise.race([
			manager.shutdownAll().then(() => "settled" as const),
			new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 100)),
		]);

		expect(shutdown).toBe("settled");
		expect(robotsAbortObserved).toBe(true);
		expect(storage.repos.crawlRuns.getById(created.id)?.status).toBe("interrupted");
		expect(manager.activeRuntimeCount).toBe(0);
	});

	test("shutdown aborts active work and keeps the active URL resumable", async () => {
		let holdAttempts = 0;
		let activeAbortObserved = false;
		const httpClient: HttpClient = {
			fetch: async ({ url, signal }) => {
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/hold'>Hold</a><main>home</main></body></html>",
					);
				}

				holdAttempts += 1;
				if (holdAttempts === 1) {
					return new Promise<Response>((_resolve, reject) => {
						signal?.addEventListener("abort", () => {
							activeAbortObserved = true;
							reject(signal.reason);
						});
					});
				}

				return htmlResponse("hold");
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, { ...createOptions(), maxPages: 2 });

		await waitFor(
			() => holdAttempts,
			(attempts) => attempts === 1,
		);
		await manager.shutdownAll();

		expect(activeAbortObserved).toBe(true);
		expect(storage.repos.crawlRuns.getById(created.id)?.status).toBe("interrupted");
		expect(storage.repos.crawlQueue.listPending(created.id)).toEqual([
			expect.objectContaining({ url: "https://example.com/hold" }),
		]);

		const restartedManager = createManager(httpClient, storage).manager;
		expect(restartedManager.resume(created.id).type).toBe("resumed");
		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);

		expect(completed?.counters.successCount).toBe(2);
		expect(holdAttempts).toBe(2);
	});

	test("resume rejects active pausing crawls", () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("unused"),
		};
		const { manager, storage } = createManager(httpClient);
		const created = storage.repos.crawlRuns.createRun("pausing-crawl", createOptions());
		storage.repos.crawlRuns.transition(created.id, "pausing", {
			stopReason: "Pause requested",
			eventSequence: 0,
		});

		const resumed = manager.resume(created.id);

		expect(resumed.type).toBe("not-resumable");
		expect(storage.repos.crawlRuns.getById(created.id)?.resumable).toBe(false);
	});

	test("resume rejects persisted rows with invalid crawl options before registering a runtime", () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("unused"),
		};
		const { manager, storage } = createManager(httpClient);
		const created = storage.repos.crawlRuns.createRun("invalid-options-crawl", createOptions());
		storage.repos.crawlRuns.transition(created.id, "paused", {
			stopReason: "Paused",
			eventSequence: 0,
		});
		const invalidOptions = { ...createOptions() };
		delete (invalidOptions as Partial<typeof invalidOptions>).maxConcurrentRequests;
		getTestDatabase(storage)
			.query("UPDATE crawl_runs SET options_json = ? WHERE id = ?")
			.run(JSON.stringify(invalidOptions), created.id);

		expect(() => manager.resume(created.id)).toThrow(
			"contains options outside the current contract",
		);
		expect(manager.activeRuntimeCount).toBe(0);
		expect(
			(
				getTestDatabase(storage)
					.query("SELECT status FROM crawl_runs WHERE id = ?")
					.get(created.id) as {
					status: string;
				}
			).status,
		).toBe("paused");
	});

	test("stop returns the current snapshot for terminal crawls", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("done"),
		};
		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, createOptions());

		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);

		const stopped = await manager.stop(created.id, "pause");

		expect(stopped.type).toBe("stopped");
		expect(stopped.type === "stopped" ? stopped.crawl.status : null).toBe("completed");
	});

	test("delete rejects persisted active rows even when no runtime is registered", () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("unused"),
		};
		const { manager, storage } = createManager(httpClient);
		const created = storage.repos.crawlRuns.createRun("orphan-running-crawl", createOptions());
		storage.repos.crawlRuns.transition(created.id, "running", {
			stopReason: null,
			eventSequence: 0,
		});

		const deleted = manager.delete(created.id);

		expect(deleted.type).toBe("active");
		expect(storage.repos.crawlRuns.getById(created.id)?.status).toBe("running");
	});

	test("manager recovers persisted active crawls without live runtimes", () => {
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const activeStatuses = ["pending", "starting", "running", "pausing", "stopping"] as const;
		const activeIds: string[] = [];
		for (const status of activeStatuses) {
			const active = storage.repos.crawlRuns.createRun(
				`orphan-${status}-crawl`,
				createOptions(`https://${status}.example`),
			);
			activeIds.push(active.id);
			if (status === "pending") {
				// createRun owns the pending checkpoint and its initial queue seed.
			} else if (status === "starting") {
				storage.repos.crawlRuns.transition(active.id, "starting", {
					stopReason: null,
					eventSequence: 12,
				});
			} else if (status === "running") {
				storage.repos.crawlRuns.transition(active.id, "running", {
					stopReason: null,
					eventSequence: 12,
				});
			} else if (status === "pausing") {
				storage.repos.crawlRuns.transition(active.id, "pausing", {
					stopReason: "Pause requested",
					eventSequence: 12,
				});
			} else {
				storage.repos.crawlRuns.transition(active.id, "stopping", {
					stopReason: "Stop requested",
					eventSequence: 12,
				});
			}
		}

		const manager = new CrawlManager({
			logger: silentLogger,
			repos: storage.repos,
			eventStream,
			httpClient: {
				fetch: async () => htmlResponse("unused"),
			},
			storageBudget: storage.budget,
		});

		for (const activeId of activeIds) {
			expect(storage.repos.crawlRuns.getById(activeId)?.status).not.toBe("interrupted");
		}

		manager.recoverOrphanedActiveCrawls();

		for (const activeId of activeIds) {
			const recovered = storage.repos.crawlRuns.getById(activeId);
			expect(recovered?.status).toBe(activeId.includes("stopping") ? "stopped" : "interrupted");
			expect(recovered?.eventSequence).toBe(activeId.includes("pending") ? 0 : 12);
		}
		expect(storage.repos.crawlRuns.getById("orphan-running-crawl")?.stopReason).toBe(
			"Runtime interrupted by process restart",
		);
		expect(storage.repos.crawlRuns.getById("orphan-pausing-crawl")?.stopReason).toBe(
			"Pause requested",
		);
		expect(storage.repos.crawlQueue.listPending("orphan-stopping-crawl")).toEqual([]);
		expect(
			manager
				.listResumable(25)
				.map((crawl) => crawl.id)
				.sort(),
		).toEqual(activeIds.filter((id) => !id.includes("stopping")).sort());
		expect(manager.delete("orphan-running-crawl").type).toBe("deleted");
		expect(manager.get("orphan-running-crawl")).toBeNull();
	});

	test("resume constructor failure preserves resumable ownership and releases resources", () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("unused"),
		};
		const { manager, storage } = createManager(httpClient);
		const crawl = storage.repos.crawlRuns.createRun(
			"resume-constructor-failure",
			createOptions("https://resume-constructor.example"),
		);
		storage.repos.crawlRuns.transition(crawl.id, "paused", {
			stopReason: "Paused",
			eventSequence: 3,
		});
		storage.repos.crawlDomainState.listByCrawlId = () => [
			{
				delayKey: "https://resume-constructor.example",
				delayMs: Number.POSITIVE_INFINITY,
				nextAllowedAt: 0,
			},
		];

		expect(() => manager.resume(crawl.id)).toThrow("Domain delay must be finite");
		expect(manager.activeRuntimeCount).toBe(0);
		expect(storage.repos.crawlRuns.getById(crawl.id)?.status).toBe("paused");
		expect(storage.budget.usage().reservedBytes).toBe(0);
	});

	test("shutdown closes admission before taking the runtime snapshot", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("unused"),
		};
		const { manager, storage } = createManager(httpClient);
		const paused = storage.repos.crawlRuns.createRun(
			"late-resume",
			createOptions("https://late-resume.example"),
		);
		storage.repos.crawlRuns.transition(paused.id, "paused", {
			stopReason: "Paused",
			eventSequence: 0,
		});

		const shutdown = manager.shutdownAll();
		expect(() => createCrawl(manager, createOptions("https://late.example"))).toThrow(
			"Crawl service is shutting down",
		);
		expect(() => manager.resume(paused.id)).toThrow("Crawl service is shutting down");
		await shutdown;

		expect(manager.list({ limit: 25 })).toEqual([
			expect.objectContaining({ id: paused.id, status: "paused" }),
		]);
		expect(manager.activeRuntimeCount).toBe(0);
		expect(
			(
				getTestDatabase(storage).query("SELECT COUNT(*) AS count FROM crawl_runs").get() as {
					count: number;
				}
			).count,
		).toBe(1);
	});

	test("resume numbers new events after the persisted event sequence", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("unused"),
		};
		const { manager, storage, eventStream } = createManager(httpClient);
		const crawlId = "crawl-resume-sequence";
		storage.repos.crawlRuns.createRun(crawlId, {
			...createOptions(),
			target: "https://resume.example",
		});
		const persistedSequence = 7;
		storage.repos.crawlRuns.transition(crawlId, "paused", {
			stopReason: "Pause requested",
			eventSequence: persistedSequence,
		});

		const result = manager.resume(crawlId);
		expect(result.type).toBe("resumed");
		const resumedEvents: Array<{ type: string; sequence: number }> = [];
		const unsubscribe = eventStream.subscribe(crawlId, (event) => {
			resumedEvents.push({ type: event.type, sequence: event.sequence });
		});

		await waitFor(
			() => storage.repos.crawlRuns.getById(crawlId),
			(run) => run?.status === "completed",
		);
		unsubscribe();

		expect(resumedEvents[0]).toEqual({ type: "crawl.started", sequence: persistedSequence + 1 });
		expect(
			resumedEvents.every((event, index) => event.sequence === persistedSequence + 1 + index),
		).toBe(true);
	});

	test("resume progress continues from the persisted crawl start time", async () => {
		const httpClient: HttpClient = {
			fetch: async () => htmlResponse("unused"),
		};
		const { manager, storage, eventStream } = createManager(httpClient);
		const crawlId = "crawl-resume-elapsed";
		storage.repos.crawlRuns.createRun(crawlId, createOptions("https://elapsed.example"));
		storage.repos.crawlRuns.transition(crawlId, "paused", {
			stopReason: "Pause requested",
			eventSequence: 0,
		});
		getTestDatabase(storage)
			.query("UPDATE crawl_runs SET started_at = datetime('now', '-60 seconds') WHERE id = ?")
			.run(crawlId);
		const elapsedSeconds: number[] = [];

		expect(manager.resume(crawlId).type).toBe("resumed");
		const unsubscribe = eventStream.subscribe(crawlId, (event) => {
			if (event.type === "crawl.progress") {
				elapsedSeconds.push(event.payload.queue.elapsedTime);
			}
		});

		await waitFor(
			() => storage.repos.crawlRuns.getById(crawlId),
			(run) => run?.status === "completed",
		);
		unsubscribe();
		expect(elapsedSeconds.some((elapsed) => elapsed >= 59)).toBe(true);
	});

	test("resume does not reprocess previously failed URLs", async () => {
		let holdResolved = false;
		let releaseHold!: () => void;
		let badRequests = 0;
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/bad'>Bad</a><a href='https://example.com/hold'>Hold</a><main>home</main></body></html>",
					);
				}

				if (url.endsWith("/bad")) {
					badRequests += 1;
					return new Response("bad", { status: 500 });
				}

				if (holdResolved) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/bad'>Bad</a><main>hold</main></body></html>",
					);
				}

				return new Promise<Response>((resolve) => {
					releaseHold = () => {
						holdResolved = true;
						resolve(
							htmlDocumentResponse(
								"<html><body><a href='https://example.com/bad'>Bad</a><main>hold</main></body></html>",
							),
						);
					};
				});
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, { ...createOptions(), maxPages: 5 });

		await waitFor(
			() => badRequests,
			(value) => value === 1,
		);
		await waitFor(
			() => typeof releaseHold,
			(value) => value === "function",
		);

		const shutdownPromise = manager.shutdownAll();
		releaseHold();
		await shutdownPromise;
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "interrupted",
		);

		const restartedManager = createManager(httpClient, storage).manager;
		expect(restartedManager.resume(created.id).type).toBe("resumed");
		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed" && holdResolved,
		);

		expect(completed?.counters.failureCount).toBe(1);
		expect(badRequests).toBe(1);
	});

	test("interrupted crawls resume delayed retries from durable queue state", async () => {
		let rateAttempts = 0;
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/rate'>Rate</a><main>home</main></body></html>",
					);
				}

				rateAttempts += 1;
				if (rateAttempts === 1) {
					return new Response("", {
						status: 429,
						headers: { "retry-after": "1" },
					});
				}

				return htmlResponse("rate");
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions(),
			maxPages: 5,
			retryLimit: 1,
		});

		await waitFor(
			() => storage.repos.crawlQueue.listPending(created.id),
			(items) => items.some((item) => item.url.endsWith("/rate") && item.retries === 1),
		);

		await manager.shutdownAll();
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "interrupted",
		);

		await Bun.sleep(1_050);
		const restartedManager = createManager(httpClient, storage).manager;
		expect(restartedManager.resume(created.id).type).toBe("resumed");

		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);

		expect(completed?.counters.successCount).toBe(2);
		expect(rateAttempts).toBe(2);
	});

	test("ready links can start while later robots batches are pending", async () => {
		const last = Promise.withResolvers<void>();
		const slow = Promise.withResolvers<void>();
		const child = Promise.withResolvers<void>();
		const { manager } = createManager({
			fetch: async ({ url }) => {
				if (url === "https://three.example/robots.txt") {
					slow.resolve();
					await last.promise;
				}
				if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
				if (url === "https://example.com/")
					return htmlResponse(
						'<a href="https://one.example/">one</a><a href="https://two.example/">two</a><a href="https://three.example/">three</a>',
					);
				child.resolve();
				return htmlResponse("result");
			},
		});
		const created = createCrawl(manager, {
			...createOptions(),
			followExternalLinks: true,
			respectRobots: true,
			maxConcurrentRequests: 2,
			maxPages: 4,
		});
		try {
			await Promise.all([slow.promise, child.promise]);
			expect(manager.get(created.id)?.status).toBe("running");
		} finally {
			last.resolve();
		}
		await waitFor(
			() => manager.get(created.id),
			(run) => run?.status === "completed",
		);
		expect(manager.get(created.id)?.counters.successCount).toBe(4);
	});
	test("a delayed sibling starts while a slow worker still occupies another slot", async () => {
		const slow = Promise.withResolvers<Response>();
		const starts: string[] = [];
		const { manager } = createManager({
			async fetch({ url }) {
				const path = new URL(url).pathname;
				starts.push(path);
				if (path === "/")
					return htmlResponse('<a href="/slow">slow</a><a href="/sibling">sibling</a>');
				return path === "/slow" ? slow.promise : htmlResponse("second");
			},
		});
		const crawl = createCrawl(manager, {
			...createOptions(),
			maxPages: 3,
			maxConcurrentRequests: 2,
		});
		try {
			await waitFor(
				() => starts.length,
				(count) => count === 3,
				2500,
			);
			expect(starts).toEqual(["/", "/slow", "/sibling"]);
		} finally {
			slow.resolve(htmlResponse("first"));
			await manager.shutdownAll();
		}
		expect(manager.hasLiveRuntime(crawl.id)).toBe(false);
	});

	test("a failed commit stops dispatch even when the remaining jobs are delayed", async () => {
		const starts: string[] = [];
		const { manager, storage } = createManager({
			async fetch({ url }) {
				const path = new URL(url).pathname;
				starts.push(path);
				return path === "/"
					? htmlResponse('<a href="/a">A</a><a href="/b">B</a>')
					: htmlResponse("child");
			},
		});
		const commit = storage.repos.crawlItems.commitCompletedItem;
		storage.repos.crawlItems.commitCompletedItem = (input) => {
			if (input.url.endsWith("/a")) throw new Error("failed during delay");
			return commit(input);
		};
		const crawl = createCrawl(manager, {
			...createOptions(),
			maxPages: 3,
			maxConcurrentRequests: 2,
		});
		const result = await waitFor(
			() => manager.get(crawl.id),
			(run) => !manager.hasLiveRuntime(crawl.id) && !!run,
		);
		expect(result).toMatchObject({
			status: "interrupted",
			stopReason: "Storage failed: failed during delay",
		});
		expect(starts).toEqual(["/", "/a"]);
		expect(result?.counters.successCount).toBe(1);
	});

	test.each([2, 3])(
		"configured concurrency runs exactly %i workers with three ready hosts",
		async (limit) => {
			let activeChildren = 0;
			let maxActiveChildren = 0;
			const full = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const httpClient: HttpClient = {
				fetch: async ({ url }) => {
					if (url === "https://example.com/") {
						return htmlDocumentResponse(
							"<html><body><a href='https://a.example/page'>A</a><a href='https://b.example/page'>B</a><a href='https://c.example/page'>C</a><main>home</main></body></html>",
						);
					}

					maxActiveChildren = Math.max(maxActiveChildren, ++activeChildren);
					if (activeChildren === limit) full.resolve();
					await release.promise;
					activeChildren--;
					return htmlResponse("child");
				},
			};

			const { manager, storage } = createManager(httpClient);
			const created = createCrawl(manager, {
				...createOptions(),
				followExternalLinks: true,
				crawlDelay: 200,
				maxPages: 4,
				maxConcurrentRequests: limit,
			});
			// Keep the admitted workers occupied through the dispatch turn.
			await full.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			release.resolve();
			const completed = await waitFor(
				() => storage.repos.crawlRuns.getById(created.id),
				(run) => run?.status === "completed",
			);
			expect(maxActiveChildren).toBe(limit);
			expect(completed?.counters.successCount).toBe(4);
		},
	);

	test("pause preserves pending queue and resume does not reprocess terminal URLs", async () => {
		const requests = new Map<string, number>();
		let releaseA!: () => void;
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				requests.set(url, (requests.get(url) ?? 0) + 1);
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/a'>A</a><a href='https://example.com/b'>B</a><a href='https://example.com/c'>C</a><main>home</main></body></html>",
					);
				}

				if (url.endsWith("/a") && requests.get(url) === 1) {
					return new Promise<Response>((resolve) => {
						releaseA = () => resolve(htmlResponse("a"));
					});
				}

				return htmlResponse("child");
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions(),
			maxPages: 4,
			maxConcurrentRequests: 1,
		});

		await waitFor(
			() => typeof releaseA,
			(value) => value === "function",
		);
		const pausePromise = manager.stop(created.id, "pause");
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "pausing",
		);
		expect(storage.repos.crawlQueue.listPending(created.id)).toHaveLength(3);
		releaseA();
		await pausePromise;

		const paused = storage.repos.crawlRuns.getById(created.id);
		expect(paused?.status).toBe("paused");
		expect(paused?.resumable).toBe(true);
		expect(storage.repos.crawlQueue.listPending(created.id)).toHaveLength(2);

		expect(manager.resume(created.id).type).toBe("resumed");
		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);

		expect(completed?.counters.successCount).toBe(4);
		expect(requests.get("https://example.com/")).toBe(1);
		expect(requests.get("https://example.com/a")).toBe(1);
	});

	test("pause preserves crawl-delay for links discovered after pause request", async () => {
		let releaseHome!: () => void;
		const httpClient: HttpClient = {
			fetch: async ({ url, authorize }) => {
				await authorize?.(url);
				if (url.endsWith("/")) {
					return new Promise<Response>((resolve) => {
						releaseHome = () =>
							resolve(
								htmlDocumentResponse(
									"<html><body><a href='https://example.com/child'>Child</a><main>home</main></body></html>",
								),
							);
					});
				}

				return htmlResponse("child");
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions(),
			crawlDelay: 10_000,
			crawlDepth: 1,
			maxPages: 2,
		});

		await waitFor(
			() => typeof releaseHome,
			(value) => value === "function",
		);
		const pauseRequestedAt = Date.now();
		const pausePromise = manager.stop(created.id, "pause");
		releaseHome();
		await pausePromise;

		const pending = storage.repos.crawlQueue.listPending(created.id);
		expect(pending).toHaveLength(1);
		expect(pending[0]).toMatchObject({
			url: "https://example.com/child",
			domain: "example.com",
		});
		expect(pending[0]?.availableAt ?? 0).toBeGreaterThan(pauseRequestedAt + 1_000);
	});

	test("force stop aborts active work, clears pending queue, and is terminal", async () => {
		let releaseAStarted = false;
		let activeAbortObserved = false;
		const httpClient: HttpClient = {
			fetch: async ({ url, signal }) => {
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/a'>A</a><a href='https://example.com/b'>B</a><main>home</main></body></html>",
					);
				}

				if (url.endsWith("/a")) {
					releaseAStarted = true;
					return new Promise<Response>((_resolve, reject) => {
						signal?.addEventListener("abort", () => {
							activeAbortObserved = true;
							reject(signal.reason);
						});
					});
				}

				return htmlResponse("b");
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions(),
			maxPages: 3,
			maxConcurrentRequests: 1,
		});

		await waitFor(
			() => releaseAStarted,
			(started) => started,
		);
		const stopped = await manager.stop(created.id, "force");

		expect(activeAbortObserved).toBe(true);
		expect(stopped.type).toBe("stopped");
		expect(stopped.type === "stopped" ? stopped.crawl.status : null).toBe("stopped");
		expect(stopped.type === "stopped" ? stopped.crawl.resumable : true).toBe(false);
		expect(storage.repos.crawlQueue.listPending(created.id)).toHaveLength(0);
		expect(Array.from(storage.repos.pages.iterateForExport(created.id))).toHaveLength(1);
	});

	test("force stop after pause overrides the terminal stop reason", async () => {
		let activeAbortObserved = false;
		let activeStarted = false;
		const httpClient: HttpClient = {
			fetch: async ({ url, signal }) => {
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/a'>A</a><main>home</main></body></html>",
					);
				}

				activeStarted = true;
				return new Promise<Response>((_resolve, reject) => {
					signal?.addEventListener("abort", () => {
						activeAbortObserved = true;
						reject(signal.reason);
					});
				});
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions(),
			maxPages: 2,
			maxConcurrentRequests: 1,
		});

		await waitFor(
			() => activeStarted,
			(started) => started,
		);
		const pausePromise = manager.stop(created.id, "pause");
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "pausing",
		);

		const forcing = manager.stop(created.id, "force");
		expect(manager.get(created.id)).toMatchObject({
			status: "stopping",
			stopReason: "Force stop requested",
		});
		expect(storage.repos.crawlQueue.listPending(created.id)).toEqual([]);
		const latePause = manager.stop(created.id, "pause");
		const stopped = await forcing;
		await Promise.all([pausePromise, latePause]);

		expect(activeAbortObserved).toBe(true);
		expect(stopped.type).toBe("stopped");
		expect(stopped.type === "stopped" ? stopped.crawl.status : null).toBe("stopped");
		expect(stopped.type === "stopped" ? stopped.crawl.stopReason : null).toBe(
			"Force stop requested",
		);
		expect(storage.repos.crawlRuns.getById(created.id)?.stopReason).toBe("Force stop requested");
	});

	test("force stop wins over pause and shutdown when requested during cleanup", async () => {
		const fetchStarted = Promise.withResolvers<void>();
		const releaseFetch = Promise.withResolvers<Response>();
		const closeStarted = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const crawlId = "pause-cleanup-race";
		const options = createOptions("https://pause-cleanup.example/");
		storage.repos.crawlRuns.createRun(crawlId, options);
		const httpClient: HttpClient = {
			fetch: async () => {
				fetchStarted.resolve();
				return releaseFetch.promise;
			},
		};
		const runtime = runtimeFor(storage, crawlId, eventStream, httpClient, {
			dynamicRenderer: createCleanupControlledRenderer(closeStarted, releaseClose),
		});

		const run = runtime.start();
		await fetchStarted.promise;
		const pause = runtime.requestPause();
		releaseFetch.resolve(htmlResponse("done"));
		await closeStarted.promise;
		const forceStop = runtime.requestForceStop();
		const interruption = runtime.interrupt("Process shutdown");
		releaseClose.resolve();
		await Promise.all([run, pause, forceStop, interruption]);

		expect(storage.repos.crawlRuns.getById(crawlId)).toMatchObject({
			status: "stopped",
			stopReason: "Force stop requested",
			resumable: false,
		});
	});

	test("crawl.started reports static crawling only when a requested renderer failed to start", async () => {
		for (const scenario of [
			{ name: "empty resumed queue", resume: true, startFails: false, expected: true },
			{ name: "renderer start failure", resume: false, startFails: true, expected: false },
		]) {
			const storage = createInMemoryStorage();
			const eventStream = new EventStream();
			const crawlId = `dynamic-start-${scenario.startFails ? "failed" : "unneeded"}`;
			const options = { ...createOptions("https://dynamic-start.example/"), dynamic: true };
			storage.repos.crawlRuns.createRun(crawlId, options);
			if (scenario.resume) {
				storage.repos.crawlQueue.clear(crawlId);
				storage.repos.crawlRuns.transition(crawlId, "paused", {
					stopReason: null,
					eventSequence: 0,
				});
			}
			let enabled = true;
			let initializations = 0;
			const started: boolean[] = [];
			const warnings: string[] = [];
			eventStream.subscribe(crawlId, (event) => {
				if (event.type === "crawl.log" && event.payload.level === "warn")
					warnings.push(event.payload.message);
				if (event.type === "crawl.started") started.push(event.payload.dynamicRendering);
			});
			const runtime = runtimeFor(storage, crawlId, eventStream, successfulHtmlHttpClient, {
				dynamicRenderer: {
					isEnabled: () => enabled,
					initialize: async () => {
						initializations += 1;
						if (!scenario.startFails) return undefined;
						enabled = false;
						return "Falling back to static crawling";
					},
					render: async () => ({ type: "staticFallback", reason: "renderer-unavailable" }),
					close: async () => {},
				},
			});

			await runtime.start();

			expect(warnings).toEqual(scenario.startFails ? ["Falling back to static crawling"] : []);
			expect({ scenario: scenario.name, started, initializations }).toEqual({
				scenario: scenario.name,
				started: [scenario.expected],
				initializations: scenario.resume ? 0 : 1,
			});
		}
	});

	test("shutdown interruption wins when requested during pause cleanup", async () => {
		const fetchStarted = Promise.withResolvers<void>();
		const releaseFetch = Promise.withResolvers<Response>();
		const closeStarted = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const crawlId = "pause-shutdown-race";
		const options = createOptions("https://pause-shutdown.example/");
		storage.repos.crawlRuns.createRun(crawlId, options);
		const httpClient: HttpClient = {
			fetch: async () => {
				fetchStarted.resolve();
				return releaseFetch.promise;
			},
		};
		const runtime = runtimeFor(storage, crawlId, eventStream, httpClient, {
			dynamicRenderer: createCleanupControlledRenderer(closeStarted, releaseClose),
		});

		const run = runtime.start();
		await fetchStarted.promise;
		const pause = runtime.requestPause();
		releaseFetch.resolve(htmlResponse("done"));
		await closeStarted.promise;
		const interruption = runtime.interrupt("Process shutdown");
		releaseClose.resolve();
		await Promise.all([run, pause, interruption]);

		expect(storage.repos.crawlRuns.getById(crawlId)).toMatchObject({
			status: "interrupted",
			stopReason: "Process shutdown",
			resumable: true,
		});
	});

	test("shutdown interruption wins when requested during normal cleanup", async () => {
		const closeStarted = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		const storage = createInMemoryStorage();
		const eventStream = trackedEventStream();
		const crawlId = "shutdown-cleanup-race";
		const options = createOptions("https://shutdown-cleanup.example/");
		storage.repos.crawlRuns.createRun(crawlId, options);
		const runtime = runtimeFor(storage, crawlId, eventStream, successfulHtmlHttpClient, {
			dynamicRenderer: createCleanupControlledRenderer(closeStarted, releaseClose),
		});

		const run = runtime.start();
		await closeStarted.promise;
		const interruption = runtime.interrupt("Process shutdown");
		releaseClose.resolve();
		await Promise.all([run, interruption]);

		expect(storage.repos.crawlRuns.getById(crawlId)).toMatchObject({
			status: "interrupted",
			stopReason: "Process shutdown",
			resumable: true,
		});
	});

	test("runtime policy stops remain stopped after centralized cleanup", async () => {
		const links = Array.from(
			{ length: 20 },
			(_, index) => `<a href="https://example.com/failure-${index}">failure</a>`,
		).join("");
		const httpClient: HttpClient = {
			fetch: async ({ url }) =>
				url === "https://example.com/"
					? htmlDocumentResponse(`<html><body><main>seed</main>${links}</body></html>`)
					: new Response("failure", { status: 500 }),
		};
		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions(),
			maxPages: 21,
			maxConcurrentRequests: 1,
			retryLimit: 0,
		});

		// Twenty-one same-host fetches are paced at least 200 ms apart: over 4 s of mandated work.
		const stopped = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "stopped",
			15_000,
		);

		expect(stopped).toMatchObject({
			status: "stopped",
			stopReason: "Circuit breaker tripped after 20 consecutive failures",
			counters: { successCount: 1, failureCount: 20 },
		});
	}, 20_000);

	test("maxPages caps admitted URLs even when a page discovers more links", async () => {
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				if (url.endsWith("/")) {
					return htmlDocumentResponse(
						"<html><body><a href='https://example.com/a'>A</a><a href='https://example.com/b'>B</a><main>home</main></body></html>",
					);
				}

				return htmlResponse("child");
			},
		};

		const { manager, storage } = createManager(httpClient);
		const created = createCrawl(manager, {
			...createOptions(),
			maxPages: 1,
			maxConcurrentRequests: 3,
		});

		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);

		expect(completed?.counters.pagesScanned).toBe(1);
		expect(completed?.counters.successCount).toBe(1);
		expect(completed?.counters.skippedCount).toBe(0);
		expect(Array.from(storage.repos.pages.iterateForExport(created.id))).toHaveLength(1);
	});
});

test.each([
	["force", "crawl.log"],
	["force", "crawl.progress"],
	["shutdown", "crawl.log"],
	["shutdown", "crawl.progress"],
] as const)(
	"a %s request during final pause %s takes precedence before settlement",
	async (action, frame) => {
		const { manager, eventStream, storage } = createManager();
		const id = "pause-notice";
		const events: string[] = [];
		let pauseAnnounced = false;
		let later: Promise<unknown> | undefined;
		eventStream.subscribe(id, (event) => {
			events.push(event.type);
			if (event.type === "crawl.log" && event.payload.message === "Pause requested")
				pauseAnnounced = true;
			if (pauseAnnounced && event.type === frame && !later) {
				later = action === "force" ? manager.stop(id, "force") : manager.shutdownAll();
			}
		});
		manager.create(id, createOptions());
		await manager.stop(id, "pause");
		expect(later).toBeDefined();
		await later;
		const run = manager.get(id);
		expect(run?.status).toBe(action === "force" ? "stopped" : "interrupted");
		expect(run?.stopReason).toBe(action === "force" ? "Force stop requested" : "Process shutdown");
		expect(events).not.toContain("crawl.paused");
		expect(events.includes("crawl.stopped")).toBe(action === "force");
		expect(run?.eventSequence).toBe(lastPublishedSequence(eventStream, id));
		expect(storage.repos.crawlQueue.listPending(id)).toHaveLength(action === "force" ? 0 : 1);
		expect(storage.budget.usage().reservedBytes).toBe(0);
	},
);

test("manager distinguishes missing, orphaned and paused commands and deletion removes the queue", async () => {
	const { manager, storage } = createManager();
	const id = "saved";
	expect(await manager.stop(id)).toEqual({ type: "not-found" });
	expect(manager.resume(id)).toEqual({ type: "not-found" });
	expect(manager.delete(id)).toEqual({ type: "not-found" });
	const pending = storage.repos.crawlRuns.createRun(id, createOptions());
	expect(await manager.stop(id)).toEqual({ type: "not-active", crawl: pending });
	const paused = storage.repos.crawlRuns.transition(id, "paused", {
		stopReason: null,
		eventSequence: 0,
	});
	expect(await manager.stop(id, "force")).toEqual({ type: "not-active", crawl: paused });
	expect(storage.repos.crawlQueue.listPending(id)).toHaveLength(1);
	expect(manager.delete(id)).toEqual({ type: "deleted" });
	expect(manager.get(id)).toBeNull();
	expect(storage.repos.crawlQueue.listPending(id)).toEqual([]);
});

test("an absent initial checkpoint fails a new crawl before any page request", async () => {
	const storage = createInMemoryStorage();
	const id = "lost-checkpoint";
	storage.repos.crawlRuns.createRun(id, createOptions());
	storage.repos.crawlQueue.clear(id);
	const fetch = mock(async () => htmlResponse("unexpected"));
	const runtime = runtimeFor(storage, id, trackedEventStream(), { fetch });
	await runtime.start();
	expect(fetch).not.toHaveBeenCalled();
	expect(storage.repos.crawlRuns.getById(id)).toMatchObject({
		status: "failed",
		stopReason: expect.stringContaining("initial queue item"),
		eventSequence: runtime.eventSequence,
	});
});

test.each(["force", "shutdown"] as const)(
	"a %s request retires stalled startup without publishing a false start",
	async (action) => {
		const storage = createInMemoryStorage();
		const id = "launching";
		storage.repos.crawlRuns.createRun(id, { ...createOptions(), dynamic: true });
		const started = Promise.withResolvers<void>();
		const launch = Promise.withResolvers<undefined>();
		const stream = trackedEventStream();
		const frames: string[] = [];
		stream.subscribe(id, (event) => frames.push(event.type));
		const runtime = runtimeFor(storage, id, stream, successfulHtmlHttpClient, {
			dynamicRenderer: {
				isEnabled: () => true,
				initialize: () => {
					started.resolve();
					return launch.promise;
				},
				close: async () => {},
				render: async () => {
					throw new Error("unexpected render");
				},
			},
		});
		try {
			const finished = runtime.start();
			await started.promise;
			const stopping =
				action === "force" ? runtime.requestForceStop() : runtime.interrupt("shutdown");
			if (action === "force") expect(storage.repos.crawlRuns.getById(id)?.status).toBe("stopping");
			await Promise.all([stopping, finished, runtime.requestPause(), runtime.requestForceStop()]);
			expect(frames).toEqual(action === "force" ? ["crawl.stopped"] : []);
			expect(storage.repos.crawlRuns.getById(id)).toMatchObject({
				status: action === "force" ? "stopped" : "interrupted",
				stopReason: action === "force" ? "Force stop requested" : "shutdown",
			});
			expect(storage.repos.crawlQueue.listPending(id)).toHaveLength(action === "force" ? 0 : 1);
		} finally {
			launch.resolve(undefined);
			storage.close();
		}
	},
);

test("shutdown during pending startup does not launch a renderer after its owner closed", async () => {
	const storage = createInMemoryStorage();
	const id = "before-renderer";
	storage.repos.crawlRuns.createRun(id, { ...createOptions(), dynamic: true });
	const initialize = mock(async () => undefined);
	const runtime = runtimeFor(storage, id, trackedEventStream(), successfulHtmlHttpClient, {
		dynamicRenderer: {
			isEnabled: () => true,
			initialize,
			close: async () => {},
			render: async () => {
				throw new Error("unexpected render");
			},
		},
	});
	try {
		const task = runtime.start();
		await runtime.interrupt("shutdown");
		await task;
		expect(initialize).not.toHaveBeenCalled();
		expect(storage.repos.crawlRuns.getById(id)?.status).toBe("interrupted");
	} finally {
		storage.close();
	}
});
