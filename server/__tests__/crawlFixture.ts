import type { CrawlOptions } from "../../shared/contracts/index.js";
import { DefaultResolver, PinnedHttpClient } from "../outbound/HttpClient.js";
import { CrawlManager } from "../runtime/CrawlManager.js";
import { EventStream } from "../runtime/EventStream.js";
import type { Storage } from "../storage/db.js";
import { raceAbort } from "../utils/abort.js";
import { createCrawlOptionsFixture, silentLogger, unanswered, waitFor } from "./runtimeFixture.js";
import { createInMemoryStorage } from "./storageFixture.js";

/**
 * An in-process site for whole crawls: the real manager, runtime, pipeline, robots policy, pinned
 * HTTP client (redirects, headers) and SQLite storage. Only DNS and sockets are replaced: every
 * name has the same public address, and a routing fetch answers there.
 */
export const SITE = "https://site.test";
const PUBLIC_ADDRESS = "93.184.216.34";

/** `signal` aborts when the crawler drops the connection. */
export type SiteRoute = (
	request: Pick<Request, "method" | "headers" | "text" | "signal">,
) => Response | Promise<Response>;
/** Keys are paths on SITE, or absolute URLs for any other origin. */
export type SiteRoutes = Record<string, SiteRoute>;

export const page = (title: string, body: string, head = "") =>
	new Response(
		`<html><head><title>${title}</title>${head}</head><body><main><h1>${title}</h1><p>${body}</p><p>${"Readable crawler fixture text. ".repeat(20)}</p></main></body></html>`,
		{ headers: { "content-type": "text/html; charset=utf-8" } },
	);

export const link = (path: string, rel = "") =>
	`<a href="${path}"${rel ? ` rel="${rel}"` : ""}>${path}</a>`;

export const redirect = (location: string, status = 302) =>
	new Response(null, { status, headers: { location } });

/** A route that never answers, and how many requests wait there. */
export function silentRoute() {
	const waiting = { connections: 0 };
	const route: SiteRoute = (request) => {
		waiting.connections++;
		return unanswered(request).finally(() => waiting.connections--);
	};
	return Object.assign(waiting, { route });
}

/** A redirect to a page whose body breaks off after its headers. */
export const interruptedRoutes: SiteRoutes = {
	"/": () => redirect("/partial"),
	"/partial": () =>
		new Response(
			new ReadableStream({
				pull(controller) {
					controller.error(new Error("body disconnected"));
				},
			}),
			{ status: 200, headers: { "content-type": "text/html" } },
		),
};

function createSiteClient(routes: SiteRoutes, requested: string[]) {
	const resolver = new DefaultResolver(async () => [{ address: PUBLIC_ADDRESS, family: 4 }]);
	return new PinnedHttpClient(resolver, async (pinnedUrl, init) => {
		const { signal } = init;
		if (!signal) throw new Error("The crawler sent a request that it cannot cancel");
		const url = new URL(pinnedUrl);
		const headers = new Headers(init.headers);
		if (url.hostname !== PUBLIC_ADDRESS) throw new Error(`Unpinned request to ${url}`);
		const origin = `${url.protocol}//${headers.get("host")}`;
		const path = url.pathname + url.search;
		const key = origin === SITE ? path : origin + path;
		requested.push(key);
		const { method = "GET", body = null } = init;
		const text = () => new Response(body).text();
		const answer = (async () => routes[key]?.({ method, headers, text, signal }))();
		// A real request fails when it is aborted, whatever the server still does.
		return (await raceAbort(answer, signal)) ?? new Response("not found", { status: 404 });
	});
}

export function crawlOptions(overrides: Partial<CrawlOptions> = {}) {
	return createCrawlOptionsFixture({
		target: `${SITE}/`,
		crawlDepth: 2,
		maxPages: 50,
		maxConcurrentRequests: 2,
		respectRobots: true,
		...overrides,
	});
}

export function startScenario(routes: SiteRoutes, storage: Storage = createInMemoryStorage()) {
	const requested: string[] = [];
	const eventStream = new EventStream();
	const manager = new CrawlManager({
		logger: silentLogger,
		repos: storage.repos,
		eventStream,
		httpClient: createSiteClient(routes, requested),
		storageBudget: storage.budget,
	});
	return {
		manager,
		storage,
		eventStream,
		requested,
		async [Symbol.asyncDispose]() {
			await manager.shutdownAll();
			storage.close();
		},
	};
}

type Scenario = ReturnType<typeof startScenario>;

/** Crawls the first page alone, with rendering on, and returns what was recorded and saved. */
export async function renderOnce(routes: SiteRoutes, overrides: Partial<CrawlOptions> = {}) {
	await using scenario = startScenario(routes);
	const { manager, storage, requested } = scenario;
	const id = crypto.randomUUID();
	manager.create(
		id,
		crawlOptions({
			dynamic: true,
			respectRobots: false,
			maxPages: 1,
			crawlDepth: 1,
			...overrides,
		}),
	);
	const run = await ended(scenario, id);
	if (run?.status !== "completed")
		throw new Error(`The crawl ended as ${run?.status}: ${run?.stopReason}`);
	const [result] = storage.repos.crawlItems.listResults(id);
	const [saved] = storage.repos.pages.iterateForExport(id);
	const source = saved ? storage.repos.pages.getContentById(id, saved.id)?.content : null;
	return { result, text: saved?.content ?? null, source, requested };
}

export function storedPaths(storage: Storage, crawlId: string): string[] {
	return Array.from(
		storage.repos.pages.iterateForExport(crawlId),
		(row) => new URL(row.url).pathname,
	).sort();
}

/** The saved crawl once its runtime is gone, whatever status that left behind. */
export async function ended(
	{ manager, eventStream }: Pick<Scenario, "manager" | "eventStream">,
	crawlId: string,
) {
	// The live stream of a crawl closes as soon as nothing publishes to it any more.
	if (manager.hasLiveRuntime(crawlId))
		await new Promise<void>((gone) => eventStream.subscribe(crawlId, () => {}, gone));
	return manager.get(crawlId);
}

export async function settled(storage: Storage, crawlId: string, status: string, timeoutMs = 5000) {
	return waitFor(
		() => storage.repos.crawlRuns.getById(crawlId),
		(crawl) => crawl?.status === status,
		timeoutMs,
	);
}
