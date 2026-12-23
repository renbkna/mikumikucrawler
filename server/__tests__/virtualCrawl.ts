import { vi } from "bun:test";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import { type CrawlOptions, isActiveCrawlStatus } from "../../shared/contracts/index.js";
import { crawlOptions, type SiteRoutes, startScenario } from "./crawlFixture.js";
import { createInMemoryStorage } from "./storageFixture.js";

/** Lets everything that does not wait for a timer finish, such as reading a response body. */
async function settleRealWork(): Promise<void> {
	for (let turn = 0; turn < 20; turn++) await eventLoopTurn();
}

/**
 * Resumes a crawl with the given URLs in its queue on a clock that only moves when nothing else
 * is left to do. Minutes of polite waiting take milliseconds, and the times are exact.
 *
 * Answer with JSON where the content does not matter: HTML is read by real worker threads,
 * which this clock does not wait for.
 */
export function startQueuedCrawl(
	routes: SiteRoutes,
	queued: readonly [string, ...string[]],
	overrides: Partial<CrawlOptions> = {},
) {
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
	scenario.manager.resume(id);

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
			await scenario[Symbol.asyncDispose]();
		},
	};
}
