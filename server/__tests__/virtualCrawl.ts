import { spyOn, vi } from "bun:test";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import { type CrawlOptions, isActiveCrawlStatus } from "../../shared/contracts/index.js";
import * as extractionPool from "../processors/extractionPool.js";
import { crawlOptions, type SiteRoutes, startScenario } from "./crawlFixture.js";
import { createInMemoryStorage } from "./storageFixture.js";

/** Documents are read by real processes, which no fake clock moves. This counts the unread ones. */
function watchReading() {
	const reading = new Set<Promise<unknown>>();
	const { extractDocument } = extractionPool;
	const spy = spyOn(extractionPool, "extractDocument").mockImplementation((...document) => {
		const read = extractDocument(...document).finally(() => reading.delete(read));
		reading.add(read);
		return read;
	});
	return { reading, [Symbol.dispose]: () => spy.mockRestore() };
}

/**
 * Resumes a crawl with the given URLs in its queue on a clock that only moves when nothing else
 * is left to do. Minutes of polite waiting take milliseconds, and the times are exact.
 */
export function startQueuedCrawl(
	routes: SiteRoutes,
	queued: readonly [string, ...string[]],
	overrides: Partial<CrawlOptions> = {},
) {
	const documents = watchReading();
	vi.useFakeTimers({ now: Date.UTC(2030, 0, 1) });
	// The monotonic clock restarts at zero, which the caches take for "never expires".
	vi.advanceTimersByTime(1);
	const startedAt = Date.now();
	const requests: Array<[at: number, key: string]> = [];
	const timed = Object.fromEntries(
		Object.entries(routes).map(([key, answer]): [string, SiteRoutes[string]] => [
			key,
			(request) => {
				requests.push([Date.now() - startedAt, key]);
				return answer(request);
			},
		]),
	);
	const storage = createInMemoryStorage();
	const scenario = startScenario(timed, storage);
	const id = crypto.randomUUID();
	const { crawlRuns, crawlQueue } = storage.repos;
	const [target, ...rest] = queued;
	crawlRuns.createRun(
		id,
		crawlOptions({ target, maxConcurrentRequests: 5, followExternalLinks: true, ...overrides }),
	);
	crawlQueue.enqueueMany(
		id,
		rest.map((url) => ({
			url,
			domain: new URL(url).hostname,
			depth: 1,
			retries: 0,
			availableAt: 0,
		})),
	);
	crawlRuns.transition(id, "paused", { stopReason: "Pause requested", eventSequence: 0 });
	const messages: string[] = [];
	scenario.eventStream.subscribe(id, (event) => {
		if (event.type === "crawl.log") messages.push(event.payload.message);
	});
	scenario.manager.resume(id);

	/** Lets everything that does not wait for a timer finish, such as reading a response body. */
	async function settleRealWork(): Promise<void> {
		for (let quiet = 0; quiet < 20; quiet++) {
			if (documents.reading.size > 0) quiet = 0;
			await eventLoopTurn();
		}
	}

	async function advanceUntil(done: () => boolean): Promise<void> {
		await settleRealWork();
		while (!done()) {
			if (vi.getTimerCount() === 0) throw new Error("The crawl waits for something but time");
			vi.advanceTimersToNextTimer();
			await settleRealWork();
		}
	}

	return {
		...scenario,
		id,
		startedAt,
		/** Every request a route answered, with the milliseconds since the crawl was resumed. */
		requests,
		/** The activity log. */
		messages,
		elapsed: () => Date.now() - startedAt,
		async advanceTo(elapsedMs: number): Promise<void> {
			let reached = false;
			setTimeout(() => (reached = true), startedAt + elapsedMs - Date.now());
			await advanceUntil(() => reached);
		},
		/** Runs until the crawl settled in any way and returns it. */
		async finish() {
			const status = () => crawlRuns.getById(id)?.status;
			await advanceUntil(() => !isActiveCrawlStatus(status() ?? "completed"));
			return crawlRuns.getById(id);
		},
		results: () => storage.repos.crawlItems.listResults(id),
		pending: () => crawlQueue.listPending(id),
		async [Symbol.asyncDispose]() {
			vi.useRealTimers();
			documents[Symbol.dispose]();
			await scenario[Symbol.asyncDispose]();
		},
	};
}
