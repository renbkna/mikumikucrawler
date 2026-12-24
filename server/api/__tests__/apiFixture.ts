import { expect } from "bun:test";
import { Value } from "typebox/value";
import { ApiErrorSchema } from "../../../shared/contracts/http.js";
import type { CrawlOptions, CrawlStatus } from "../../../shared/contracts/index.js";
import { type PageFixtureOverrides, persistPageFixture } from "../../__tests__/pageFixture.js";
import {
	createCrawlOptionsFixture,
	htmlResponse,
	silentLogger,
	successfulHtmlHttpClient,
	waitFor,
} from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage } from "../../__tests__/storageFixture.js";
import { createApp } from "../../app.js";
import type { RequestTransport } from "../../config/rateLimit.js";
import type { HttpClient } from "../../outbound/HttpClient.js";
import { CrawlManager } from "../../runtime/CrawlManager.js";
import { EventStream } from "../../runtime/EventStream.js";
import { raceAbort } from "../../utils/abort.js";

export const crawlBody = createCrawlOptionsFixture({
	target: "https://example.com",
	crawlDepth: 2,
	maxPages: 2,
});

/** The app outside a real listener: no socket peer and no idle timeout to lift. */
const DETACHED_TRANSPORT: RequestTransport = {
	peerAddress: () => undefined,
	holdOpen: () => ({ [Symbol.dispose]() {} }),
};

/** Lists the requests whose connections are held open right now. */
export function trackHeldConnections() {
	const held: string[] = [];
	const transport: RequestTransport = {
		...DETACHED_TRANSPORT,
		holdOpen: ({ url }) => {
			held.push(url);
			return { [Symbol.dispose]: () => void held.splice(held.indexOf(url), 1) };
		},
	};
	return { held, transport };
}

/** A site whose pages answer once `answer` is called. An aborted request fails like a real one. */
export function holdSite() {
	const requested = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	const httpClient: HttpClient = {
		fetch: async ({ signal }) => {
			requested.resolve();
			await raceAbort(answered.promise, signal);
			return htmlResponse("held");
		},
	};
	return { httpClient, requested: requested.promise, answer: answered.resolve };
}

/** The complete application on an empty database. Only the crawled site is replaced. */
export function startApi({
	httpClient = successfulHtmlHttpClient,
	storage = createInMemoryStorage(),
	transport = DETACHED_TRANSPORT,
	...appOptions
}: {
	httpClient?: HttpClient;
	storage?: ReturnType<typeof createInMemoryStorage>;
	transport?: RequestTransport;
} & Parameters<typeof createApp>[1] = {}) {
	const eventStream = new EventStream();
	const crawlManager = new CrawlManager({
		logger: silentLogger,
		repos: storage.repos,
		eventStream,
		httpClient,
		storageBudget: storage.budget,
	});
	const app = createApp(
		{ logger: silentLogger, storage, eventStream, crawlManager, transport },
		appOptions,
	);
	const request = async (path: string, init?: RequestInit) =>
		app.handle(new Request(`http://localhost${path}`, init));
	const post = (path: string, body?: unknown) =>
		request(path, {
			method: "POST",
			...(body === undefined
				? {}
				: { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		});
	const create = (options: unknown = crawlBody, id: string = crypto.randomUUID()) =>
		post("/api/crawls", { id, options });
	const reached = (id: string, status: CrawlStatus) =>
		waitFor(
			() => crawlManager.get(id),
			(run) => run?.status === status,
		);

	return {
		app,
		crawlManager,
		storage,
		get: (path: string, headers: Record<string, string> = {}) => request(path, { headers }),
		post,
		remove: (path: string) => request(path, { method: "DELETE" }),
		create,
		reached,
		/** Creates a crawl through the API and waits until it has crawled the whole site. */
		async completeCrawl(options?: Partial<CrawlOptions>) {
			const response = await create({ ...crawlBody, ...options });
			expect(response.status).toBe(200);
			const { id } = await response.json();
			const crawl = await reached(id, "completed");
			if (!crawl) throw new Error("Expected a completed crawl");
			return crawl;
		},
		/** Puts a crawl and its pages into the database as an earlier process left them. */
		storeCrawl(
			id: string,
			status: Exclude<CrawlStatus, "pending">,
			...pages: Omit<PageFixtureOverrides, "crawlId">[]
		) {
			storage.repos.crawlRuns.createRun(id, crawlBody);
			const pageIds = pages.map((page) => persistPageFixture(storage, { ...page, crawlId: id }));
			storage.repos.crawlRuns.transition(id, status, { stopReason: null, eventSequence: 7 });
			return pageIds;
		},
		async [Symbol.asyncDispose]() {
			await crawlManager.shutdownAll();
			eventStream.close();
			storage.close();
		},
	};
}

/** Every route, plugin routes included, answers a request outside its contract in the same way. */
export async function expectValidationError(response: Response): Promise<void> {
	expect(response.status).toBe(422);
	const body: unknown = await response.json();
	if (!Value.Check(ApiErrorSchema, body)) {
		throw new Error(`Response body violates the API error contract: ${JSON.stringify(body)}`);
	}
	expect(body.details?.length).toBeGreaterThan(0);
}
