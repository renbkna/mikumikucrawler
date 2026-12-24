import { spyOn, vi } from "bun:test";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import {
	type CrawlEventEnvelope,
	type CrawlOptions,
	isActiveCrawlStatus,
} from "../../shared/contracts/index.js";
import * as extractionPool from "../processors/extractionPool.js";
import type { ExtractionTask } from "../processors/extractionWorker.js";
import { extractHtml } from "../processors/htmlExtraction.js";
import { extractJson } from "../processors/jsonExtraction.js";
import type { Storage } from "../storage/db.js";
import { raceAbort } from "../utils/abort.js";
import { crawlOptions, type SiteRoutes, startScenario } from "./crawlFixture.js";
import { createInMemoryStorage } from "./storageFixture.js";

/**
 * Reads documents in this process. A fake clock would count seconds while a real worker works, and
 * end the idle one again and again. This counts the documents that are not read yet.
 */
function readDocumentsHere() {
	const reading = new Set<Promise<unknown>>();
	const extract = async (task: ExtractionTask) => {
		switch (task.kind) {
			case "html":
				return extractHtml(task);
			case "json":
				return extractJson(task.source);
			case "pdf":
				throw new Error("pdf.js needs a process of its own, so crawl a PDF with startScenario");
		}
	};
	const spy = spyOn(extractionPool, "extractDocument").mockImplementation((task, signal) => {
		const read = raceAbort(extract(task), signal).finally(() => reading.delete(read));
		reading.add(read);
		return read;
	});
	return { reading, [Symbol.dispose]: () => spy.mockRestore() };
}

/**
 * A clock that only moves when nothing else is left to do. Minutes of polite waiting take
 * milliseconds, and the times are exact.
 */
function startClock() {
	const documents = readDocumentsHere();
	vi.useFakeTimers({ now: Date.UTC(2030, 0, 1) });
	// The monotonic clock restarts at zero, which the caches take for "never expires".
	vi.advanceTimersByTime(1);
	const startedAt = Date.now();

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
		startedAt,
		elapsed: () => Date.now() - startedAt,
		advanceUntil,
		async advanceTo(elapsedMs: number): Promise<void> {
			let reached = false;
			setTimeout(() => (reached = true), startedAt + elapsedMs - Date.now());
			await advanceUntil(() => reached);
		},
		[Symbol.dispose]() {
			vi.useRealTimers();
			documents[Symbol.dispose]();
		},
	};
}

/** A site on a clock of its own, and the servers that crawl it. */
export function openVirtualSite(routes: SiteRoutes) {
	const clock = startClock();
	const servers = new AsyncDisposableStack();
	const requests: Array<[at: number, key: string]> = [];
	const timed = Object.fromEntries(
		Object.entries(routes).map(([key, answer]): [string, SiteRoutes[string]] => [
			key,
			(request) => {
				requests.push([clock.elapsed(), key]);
				return answer(request);
			},
		]),
	);

	/** Starts the crawler, also again on the database of an earlier one. */
	function startServer(storage: Storage = createInMemoryStorage()) {
		const { manager, eventStream } = servers.use(startScenario(timed, storage));
		const { crawlRuns, crawlItems, crawlQueue } = storage.repos;

		/** Records what happens to a crawl from now on, in every run of it. */
		function follow(id: string) {
			const events: CrawlEventEnvelope[] = [];
			const messages: string[] = [];
			// The live stream of a crawl closes with each of its runs.
			const watch = () =>
				void eventStream.subscribe(
					id,
					(event) => {
						events.push(event);
						if (event.type === "crawl.log") messages.push(event.payload.message);
					},
					watch,
				);
			watch();
			return {
				id,
				events,
				/** The activity log. */
				messages,
				/** Runs until the crawl settled in any way and returns it. */
				async finish() {
					const status = () => crawlRuns.getById(id)?.status;
					await clock.advanceUntil(() => !isActiveCrawlStatus(status() ?? "completed"));
					const crawl = crawlRuns.getById(id);
					if (!crawl) throw new Error(`Crawl ${id} is not saved`);
					return crawl;
				},
				results: () => crawlItems.listResults(id),
				pending: () => crawlQueue.listPending(id),
			};
		}

		return {
			manager,
			eventStream,
			storage,
			follow,
			/** Starts a crawl of the site's home page. */
			start(overrides: Partial<CrawlOptions> = {}) {
				const crawl = follow(crypto.randomUUID());
				manager.create(crawl.id, crawlOptions(overrides));
				return crawl;
			},
		};
	}

	return {
		startServer,
		/** Every request a route answered, with the milliseconds since the site opened. */
		requests,
		startedAt: clock.startedAt,
		elapsed: clock.elapsed,
		advanceTo: clock.advanceTo,
		async [Symbol.asyncDispose]() {
			clock[Symbol.dispose]();
			await servers.disposeAsync();
		},
	};
}

type Server = ReturnType<ReturnType<typeof openVirtualSite>["startServer"]>;

/** Opens a site with one server, and starts one crawl there. */
function startOnNewSite(
	routes: SiteRoutes,
	start: (server: Server) => ReturnType<Server["follow"]>,
) {
	const site = openVirtualSite(routes);
	try {
		const server = site.startServer();
		return { ...site, ...server, ...start(server) };
	} catch (error) {
		// Nobody else knows of the site, and the next test needs the real clock.
		void site[Symbol.asyncDispose]();
		throw error;
	}
}

/** Opens a site and starts a crawl of its home page. */
export const startCrawl = (routes: SiteRoutes, overrides?: Partial<CrawlOptions>) =>
	startOnNewSite(routes, ({ start }) => start(overrides));

/** Opens a site and resumes a crawl with the given URLs in its queue. */
export const startQueuedCrawl = (
	routes: SiteRoutes,
	[target, ...rest]: readonly [string, ...string[]],
	overrides?: Partial<CrawlOptions>,
) =>
	startOnNewSite(routes, ({ manager, storage, follow }) => {
		const { crawlRuns, crawlQueue } = storage.repos;
		const crawl = follow(crypto.randomUUID());
		const { id } = crawl;
		crawlRuns.createRun(
			id,
			crawlOptions({ target, maxConcurrentRequests: 5, followExternalLinks: true, ...overrides }),
		);
		for (const url of rest) {
			const domain = new URL(url).hostname;
			crawlQueue.enqueue(id, { url, domain, depth: 1, retries: 0, availableAt: 0 });
		}
		crawlRuns.transition(id, "paused", { stopReason: "Pause requested", eventSequence: 0 });
		manager.resume(id);
		return crawl;
	});
