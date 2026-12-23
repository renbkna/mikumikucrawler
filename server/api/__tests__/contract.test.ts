import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { isActiveCrawlStatus } from "../../../shared/contracts/index.js";
import { persistPageFixture } from "../../__tests__/pageFixture.js";
import {
	createCrawlOptionsFixture,
	htmlDocumentResponse,
	htmlResponse,
	silentLogger,
	successfulHtmlHttpClient,
	waitFor,
} from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";
import { createApp } from "../../app.js";
import type { RequestTransport } from "../../config/rateLimit.js";
import { CRAWL_QUEUE_CONSTANTS } from "../../constants.js";
import { ApiErrorSchema } from "../../contracts/http.js";
import type { HttpClient } from "../../outbound/HttpClient.js";
import { CrawlManager } from "../../runtime/CrawlManager.js";
import { EventStream } from "../../runtime/EventStream.js";

/** The app outside a real listener: no socket peer and no idle timeout to lift. */
const DETACHED_TRANSPORT: RequestTransport = {
	peerAddress: () => undefined,
	holdOpen: () => ({ [Symbol.dispose]() {} }),
};

/** Lists the requests whose connections are held open right now. */
function trackHeldConnections() {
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

function decodeSseChunk(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof Uint8Array) return new TextDecoder().decode(value);
	throw new Error("Expected an SSE string or byte chunk");
}

/** Every route, including plugin routes, must answer validation failures with the API error contract. */
async function expectValidationError(response: Response): Promise<void> {
	expect(response.status).toBe(422);
	const body: unknown = await response.json();
	if (!Value.Check(ApiErrorSchema, body)) {
		throw new Error(`Response body violates the API error contract: ${JSON.stringify(body)}`);
	}
	expect(body.details?.length).toBeGreaterThan(0);
}

function buildApp(
	httpClient: HttpClient = successfulHtmlHttpClient,
	storage = createInMemoryStorage(),
	appOptions: Parameters<typeof createApp>[1] = {},
	transport: RequestTransport = DETACHED_TRANSPORT,
) {
	const eventStream = new EventStream();
	const logger = silentLogger;
	const crawlManager = new CrawlManager({
		logger,
		repos: storage.repos,
		eventStream,
		httpClient,
		storageBudget: storage.budget,
	});

	const app = createApp(
		{
			logger,
			storage,
			eventStream,
			crawlManager,
			transport,
		},
		appOptions,
	);

	return { app, crawlManager, storage };
}

const crawlBody = createCrawlOptionsFixture({
	target: "https://example.com",
	crawlDepth: 2,
	maxPages: 2,
});

function createCrawlRequestBody(options: unknown = crawlBody, id = crypto.randomUUID()) {
	return { id, options };
}

function postCrawl(body: unknown) {
	return new Request("http://localhost/api/crawls", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}
async function completedCrawl() {
	const { app, storage } = buildApp({
		fetch: async () => htmlResponse("done"),
	});

	const createResponse = await app.handle(postCrawl(createCrawlRequestBody()));
	expect(createResponse.status).toBe(200);
	const created = await createResponse.json();

	await waitFor(
		() => storage.repos.crawlRuns.getById(created.id),
		(run) => run?.status === "completed",
	);

	return { app, created };
}

describe("api contract", () => {
	test("the API initializes without a production frontend in the test environment", async () => {
		const { app } = buildApp();
		await app.modules;
		const health = await app.handle(new Request("http://localhost/health"));
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({
			status: "ok",
			activeCrawls: 0,
			uptime: expect.any(Number),
		});
		expect(
			(await app.handle(new Request("http://localhost/", { headers: { accept: "text/html" } })))
				.status,
		).toBe(404);
	});
	test("rejects obsolete or unknown crawl options before creating work", async () => {
		const { app, storage } = buildApp();
		const { countMedia, followExternalLinks, ...rest } = crawlBody;
		const legacy = { crawlMethod: "links", saveMedia: true };
		for (const options of [
			{ ...rest, ...legacy },
			{ ...crawlBody, ...legacy },
			{ ...crawlBody, unknown: true },
		]) {
			const response = await app.handle(postCrawl(createCrawlRequestBody(options)));
			await expectValidationError(response);
		}
		expect(storage.repos.crawlRuns.list({ limit: 5 })).toEqual([]);
	});
	test("allowed cross-origin responses do not grant browser credentials", async () => {
		const { app } = buildApp();
		const response = await app.handle(
			new Request("http://localhost/health", {
				headers: { origin: "http://localhost:5173" },
			}),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
		expect(response.headers.get("access-control-allow-credentials")).toBeNull();
	});

	test("a page on an allowed origin can read the name of an exported file", async () => {
		const { app, created } = await completedCrawl();
		const response = await app.handle(
			new Request(`http://localhost/api/crawls/${created.id}/export?format=csv`, {
				headers: { origin: "http://localhost:5173" },
			}),
		);

		expect(response.headers.get("content-disposition")).toContain(`${created.id}.csv`);
		expect(response.headers.get("access-control-expose-headers")).toBe("content-disposition");
	});

	test("app factory uses injected storage", async () => {
		const { app, storage } = buildApp();

		storage.repos.crawlRuns.createRun("injected-storage-crawl", {
			...crawlBody,
			target: "https://injected.example",
		});
		persistPageFixture(storage, {
			crawlId: "injected-storage-crawl",
			url: "https://injected.example/page",
			title: "Injected storage needle",
			content: "<main>Injected storage needle</main>",
			mainContent: "Injected storage needle",
		});

		const response = await app.handle(
			new Request("http://localhost/api/search?crawlId=injected-storage-crawl&q=injected"),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(
			expect.objectContaining({
				count: 1,
			}),
		);
	});

	test("rejects external-link settings and status filters outside the declared contract", async () => {
		const { app } = buildApp();

		const invalidCreateResponse = await app.handle(
			postCrawl(
				createCrawlRequestBody({
					...crawlBody,
					followExternalLinks: "archive",
				}),
			),
		);
		await expectValidationError(invalidCreateResponse);

		const invalidListResponse = await app.handle(
			new Request("http://localhost/api/crawls?status=unknown"),
		);
		await expectValidationError(invalidListResponse);
	});

	test("search treats embedded NUL as a token separator without truncating later terms", async () => {
		const { app, storage } = buildApp();
		const run = storage.repos.crawlRuns.createRun("nul-search", crawlBody);
		persistPageFixture(storage, { crawlId: run.id, url: run.target, mainContent: "hello world" });
		for (const [term, count] of [
			["world", 1],
			["absent", 0],
		] as const) {
			const response = await app.handle(
				new Request(`http://localhost/api/search?crawlId=${run.id}&q=hello%00${term}`),
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ count });
		}
	});
	test("list and search endpoints accept exactly the supported integer limits", async () => {
		const { app, storage } = buildApp();
		storage.repos.crawlRuns.createRun("limits", crawlBody);
		for (const path of [
			"/api/crawls?",
			"/api/crawls/resumable?",
			"/api/search?crawlId=limits&q=contract&",
		]) {
			const request = (limit: number) =>
				app.handle(new Request(`http://localhost${path}limit=${limit}`));
			for (const limit of [0, 1.5, 101]) await expectValidationError(await request(limit));
			for (const limit of [1, 100]) expect((await request(limit)).status).toBe(200);
		}
	});

	test("rejects fractional page IDs at the API boundary", async () => {
		const { app } = buildApp();
		const pageContentResponse = await app.handle(
			new Request("http://localhost/api/crawls/example/pages/1.5/content"),
		);
		await expectValidationError(pageContentResponse);
	});

	test("settled crawls answer SSE with 204 so clients read the snapshot", async () => {
		const { app, crawlManager } = buildApp();
		const crawlId = "settled-sse-reconnect";
		crawlManager.create(crawlId, { ...crawlBody, maxPages: 1 });
		const settled = await waitFor(
			() => crawlManager.get(crawlId),
			(crawl) => crawl?.status === "completed",
		);
		if (!settled) throw new Error("Expected completed crawl");

		const response = await app.handle(new Request(`http://localhost/api/crawls/${crawlId}/events`));

		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
	});

	test("rate limits failed SSE handshakes and ordinary query-string lookalikes", async () => {
		const { app } = buildApp();

		let response = new Response();
		for (let index = 0; index < 101; index += 1) {
			response = await app.handle(
				new Request(`http://localhost/api/crawls/missing/events?n=${index}`),
			);
		}
		expect(response.status).toBe(429);

		const { app: queryApp } = buildApp();
		for (let index = 0; index < 101; index += 1) {
			response = await queryApp.handle(
				new Request(`http://localhost/api/search?crawlId=missing&q=/events&n=${index}`),
			);
		}

		expect(response.status).toBe(429);
	});

	test("rate limits schema-invalid request bodies before route parsing", async () => {
		const { app } = buildApp();

		let response = new Response();
		for (let index = 0; index < 101; index += 1) {
			response = await app.handle(postCrawl({ invalid: index }));
		}

		expect(response.status).toBe(429);
	});

	test("a client that used up its reads can still stop its crawl", async () => {
		const requested = Promise.withResolvers<void>();
		const { app } = buildApp({
			fetch: ({ signal }) => {
				requested.resolve();
				return new Promise((_, reject) =>
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
				);
			},
		});
		const { id } = await (await app.handle(postCrawl(createCrawlRequestBody()))).json();
		await requested.promise;
		const search = () => app.handle(new Request(`http://localhost/api/search?crawlId=${id}&q=a`));
		for (let index = 0; index < 100; index += 1) expect((await search()).status).toBe(200);
		expect((await search()).status).toBe(429);

		const stopped = await app.handle(
			new Request(`http://localhost/api/crawls/${id}/stop`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode: "force" }),
			}),
		);
		expect(stopped.status).toBe(200);
		expect(await stopped.json()).toMatchObject({ crawl: { status: "stopped" } });
	});

	test("rejects non-integer crawl option fields", async () => {
		const { app } = buildApp();

		const response = await app.handle(
			postCrawl(
				createCrawlRequestBody({
					...crawlBody,
					crawlDepth: 1.5,
					crawlDelay: 200.2,
					maxPages: 1.1,
					maxPagesPerDomain: 0.5,
					maxConcurrentRequests: 1.5,
					retryLimit: 0.5,
				}),
			),
		);

		expect(response.status).toBe(422);
	});

	test.each([
		["of another scheme", "mailto:test@example.com", "Only HTTP and HTTPS URLs are supported"],
		[
			"that is too long once it is encoded",
			`https://example.com/${"図書館".repeat(100)}`,
			"URL exceeds maximum length of 2000 characters",
		],
	])("rejects a crawl target %s and says why", async (_, target, error) => {
		const { app, storage } = buildApp();

		const response = await app.handle(postCrawl(createCrawlRequestBody({ ...crawlBody, target })));

		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ error, code: "INVALID_TARGET" });
		expect(storage.repos.crawlRuns.list({ limit: 25 })).toHaveLength(0);
	});

	test("normalizes accepted crawl targets before persisting the crawl", async () => {
		const { app } = buildApp();

		const response = await app.handle(
			postCrawl(
				createCrawlRequestBody({
					...crawlBody,
					target: "example.com/path?b=2&a=1#fragment",
				}),
			),
		);

		expect(response.status).toBe(200);
		const created = await response.json();
		expect(created.target).toBe("http://example.com/path?b=2&a=1");
		expect(created.options.target).toBe("http://example.com/path?b=2&a=1");
	});

	test("rejects create admission after shutdown begins", async () => {
		const { app, crawlManager, storage } = buildApp();
		const paused = storage.repos.crawlRuns.createRun("shutdown-resume", {
			...crawlBody,
			target: "https://shutdown-resume.example",
		});
		storage.repos.crawlRuns.transition(paused.id, "paused", {
			stopReason: "Paused",
			eventSequence: 0,
		});
		const shutdown = crawlManager.shutdownAll();
		const createResponse = await app.handle(postCrawl(createCrawlRequestBody()));
		const resumeResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${paused.id}/resume`, {
				method: "POST",
			}),
		);
		await shutdown;

		expect(createResponse.status).toBe(503);
		expect(await createResponse.json()).toEqual({
			error: "Crawl service is shutting down",
			code: "SERVICE_CLOSING",
		});
		expect(resumeResponse.status).toBe(503);
		expect(await resumeResponse.json()).toEqual({
			error: "Crawl service is shutting down",
			code: "SERVICE_CLOSING",
		});
		expect(storage.repos.crawlRuns.getById(paused.id)?.status).toBe("paused");
		expect(crawlManager.activeRuntimeCount).toBe(0);
	});

	test("rejects crawl admission before the durable capacity safety reservation is exhausted", async () => {
		const storage = createInMemoryStorage({ maxBytes: 8 * 1024 * 1024 });
		const { app } = buildApp(
			{
				fetch: async () => new Response("unused"),
			},
			storage,
		);
		const crawlId = crypto.randomUUID();
		const response = await app.handle(postCrawl(createCrawlRequestBody(crawlBody, crawlId)));

		expect(response.status).toBe(507);
		expect(await response.json()).toEqual(
			expect.objectContaining({ code: "STORAGE_CAPACITY_EXHAUSTED" }),
		);
		expect(storage.repos.crawlRuns.getById(crawlId)).toBeNull();
	});

	test("projects active runtime exhaustion as an explicit service-capacity response", async () => {
		const { app, crawlManager, storage } = buildApp({
			fetch: ({ signal }) =>
				new Promise<Response>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
						once: true,
					});
				}),
		});
		for (let index = 0; index < CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES; index += 1) {
			const response = await app.handle(
				postCrawl(
					createCrawlRequestBody({
						...crawlBody,
						target: `https://capacity-${index}.example`,
					}),
				),
			);
			expect(response.status).toBe(200);
		}
		const rejectedId = crypto.randomUUID();
		const rejected = await app.handle(
			postCrawl(
				createCrawlRequestBody(
					{ ...crawlBody, target: "https://capacity-rejected.example" },
					rejectedId,
				),
			),
		);

		expect(rejected.status).toBe(503);
		expect(await rejected.json()).toEqual({
			error: `Active crawl capacity reached (${CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES})`,
			code: "RUNTIME_CAPACITY_REACHED",
		});
		expect(storage.repos.crawlRuns.getById(rejectedId)).toBeNull();
		await crawlManager.shutdownAll();
	});

	test("create acknowledges a persisted active crawl before fetch completion", async () => {
		let releaseFetch!: () => void;
		const { app, storage } = buildApp({
			fetch: () =>
				new Promise<Response>((resolve) => {
					releaseFetch = () => resolve(htmlResponse("held"));
				}),
		});

		const response = await app.handle(postCrawl(createCrawlRequestBody()));

		expect(response.status).toBe(200);
		const created = await response.json();
		const persisted = storage.repos.crawlRuns.getById(created.id);
		expect(isActiveCrawlStatus(created.status)).toBe(true);
		expect(persisted?.id).toBe(created.id);
		expect(persisted && isActiveCrawlStatus(persisted.status)).toBe(true);
		expect(created.status).not.toBe("pending");
		await waitFor(
			() => typeof releaseFetch,
			(value) => value === "function",
		);
		const health = await app.handle(new Request("http://localhost/health"));
		expect(await health.json()).toMatchObject({ activeCrawls: 1 });
		releaseFetch();
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);
	});

	test("create crawl, get crawl, list crawl, page content, and search", async () => {
		const html =
			"<html><body><main>Hello api contract</main><title>API Contract</title></body></html>";
		const { app, storage } = buildApp({
			fetch: async () => htmlDocumentResponse(html),
		});

		const createResponse = await app.handle(postCrawl(createCrawlRequestBody()));
		expect(createResponse.status).toBe(200);
		const created = await createResponse.json();

		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);

		const getResponse = await app.handle(new Request(`http://localhost/api/crawls/${created.id}`));
		expect(getResponse.status).toBe(200);

		const listResponse = await app.handle(
			new Request("http://localhost/api/crawls?status=completed"),
		);
		const listed = await listResponse.json();
		expect(listed.crawls).toHaveLength(1);

		const [page] = storage.repos.pages.iterateForExport(created.id);
		if (!page) throw new Error("Expected a persisted page");
		const pageSnapshotResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${created.id}/pages`),
		);
		expect(pageSnapshotResponse.status).toBe(200);
		expect(await pageSnapshotResponse.json()).toEqual({
			count: 1,
			pages: [
				expect.objectContaining({
					id: page.id,
					url: page.url,
				}),
			],
		});
		const recoverySnapshotResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${created.id}/snapshot`),
		);
		expect(recoverySnapshotResponse.status).toBe(200);
		expect(await recoverySnapshotResponse.json()).toEqual({
			crawl: expect.objectContaining({
				id: created.id,
				status: "completed",
			}),
			pageCount: 1,
			results: [
				expect.objectContaining({
					url: page.url,
					outcome: "success",
					statusCode: 200,
					redirectUrl: null,
					responseMs: expect.any(Number),
					depth: 0,
					parentUrl: null,
					effectiveUrl: page.url,
					reason: null,
				}),
			],
			pages: [
				expect.objectContaining({
					id: page.id,
					url: page.url,
				}),
			],
		});
		const pageContentResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${created.id}/pages/${page.id}/content`),
		);
		expect(pageContentResponse.status).toBe(200);
		const pageContent = await pageContentResponse.json();
		expect(pageContent.content).toContain("Hello api contract");
		expect(pageContent.effectiveUrl).toBe(page.url);

		const searchResponse = await app.handle(
			new Request(`http://localhost/api/search?crawlId=${created.id}&q=contract`),
		);
		expect(searchResponse.status).toBe(200);
		const search = await searchResponse.json();
		expect(search.count).toBeGreaterThan(0);
	});

	test("page content response preserves null and empty body semantics", async () => {
		const { app, storage } = buildApp();
		const crawl = storage.repos.crawlRuns.createRun("crawl-page-content-contract", crawlBody);
		const basePage = { crawlId: crawl.id };
		const emptyId = persistPageFixture(storage, {
			...basePage,
			url: "https://example.com/empty",
			effectiveUrl: "https://final.example/docs/",
			content: "",
		});
		const nullId = persistPageFixture(storage, {
			...basePage,
			url: "https://example.com/metadata-only",
			content: null,
		});

		const emptyResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${crawl.id}/pages/${emptyId}/content`),
		);
		const nullResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${crawl.id}/pages/${nullId}/content`),
		);

		expect(await emptyResponse.json()).toEqual({
			status: "ok",
			content: "",
			effectiveUrl: "https://final.example/docs/",
		});
		expect(await nullResponse.json()).toEqual({
			status: "ok",
			content: null,
			effectiveUrl: "https://example.com/metadata-only",
		});
	});

	test("page content cannot be read through another crawl identity", async () => {
		const { app, storage } = buildApp();
		const owner = storage.repos.crawlRuns.createRun("page-owner", crawlBody);
		const other = storage.repos.crawlRuns.createRun("other-crawl", {
			...crawlBody,
			target: "https://other.example/",
		});
		const pageId = persistPageFixture(storage, {
			crawlId: owner.id,
			url: "https://example.com/private",
			content: "owner-only",
		});

		const response = await app.handle(
			new Request(`http://localhost/api/crawls/${other.id}/pages/${pageId}/content`),
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "Page not found for crawl" });
	});

	test("export includes stored content and search count reports total matches", async () => {
		const { app, storage } = buildApp();
		const crawl = storage.repos.crawlRuns.createRun("crawl-search-export", crawlBody);

		for (const index of [1, 2, 3]) {
			persistPageFixture(storage, {
				crawlId: crawl.id,
				url: `https://example.com/page-${index}`,
				title: `Needle page ${index}`,
				description: "Search count contract",
				content: `<main>needle export body ${index}</main>`,
				mainContent: `needle export body ${index}`,
			});
		}

		const exportResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${crawl.id}/export`),
		);
		expect(exportResponse.status).toBe(200);
		const exported = await exportResponse.json();
		expect(exported[0].content).toContain("needle export body");

		const searchResponse = await app.handle(
			new Request(`http://localhost/api/search?crawlId=${crawl.id}&q=needle&limit=2`),
		);
		expect(searchResponse.status).toBe(200);
		const search = await searchResponse.json();
		expect(search.results).toHaveLength(2);
		expect(search).toMatchObject({ count: 3, crawlId: crawl.id, query: "needle" });
	});

	test("API documentation is not served outside development", async () => {
		const { app } = buildApp();

		for (const path of ["/openapi", "/openapi/json"]) {
			expect((await app.handle(new Request(`http://localhost${path}`))).status).toBe(404);
		}
	});

	test("export defaults to JSON, accepts CSV and rejects unsupported formats", async () => {
		const { app, storage } = buildApp();
		storage.repos.crawlRuns.createRun("formats", crawlBody);
		const download = (query: string) =>
			app.handle(new Request(`http://localhost/api/crawls/formats/export${query}`));
		for (const query of ["", "?format=json"]) {
			const response = await download(query);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual([]);
		}
		const csv = await download("?format=csv");
		expect(csv.headers.get("content-type")).toContain("text/csv");
		expect(await csv.text()).toStartWith('"id","url"');
		await expectValidationError(await download("?format=xml"));
	});

	test("development documentation links to the API specification", async () => {
		const { app } = buildApp(undefined, undefined, { exposeApiDocumentation: true });
		const response = await app.handle(new Request("http://localhost/openapi"));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/html");
		const html = await response.text();
		expect(html).toContain("/openapi/json");
		expect(html).toContain("@scalar/api-reference@");
	});

	test("openapi documents streaming and export media types truthfully", async () => {
		const { app, storage } = buildApp(undefined, undefined, { exposeApiDocumentation: true });

		const response = await app.handle(new Request("http://localhost/openapi/json"));

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		const spec = await response.json();
		expect(spec.info.title).toBeTruthy();
		expect(spec.info.version).toBeTruthy();
		expect(spec.info.description).toBeTruthy();
		for (const path of Object.keys(spec.paths)) {
			const group =
				path === "/health" ? "Health" : path.startsWith("/api/search") ? "Search" : "Crawls";
			for (const method of ["get", "post", "delete"]) {
				const operation = spec.paths[path][method];
				if (!operation) continue;
				const label = `${method} ${path}`;
				expect(operation.summary, label).toBeTruthy();
				expect(operation.tags, label).toEqual([group]);
				expect(operation.responses[200]?.content, label).toBeDefined();
			}
		}
		expect(spec.tags.map(({ name }: { name: string }) => name).sort()).toEqual([
			"Crawls",
			"Health",
			"Search",
		]);
		for (const tag of spec.tags) expect(tag.description).toBeTruthy();
		const eventContent = spec.paths["/api/crawls/{id}/events"].get.responses["200"].content;
		const exportContent = spec.paths["/api/crawls/{id}/export"].get.responses["200"].content;
		const findParameter = (path: string, name: string) =>
			spec.paths[path].get.parameters.find(
				(parameter: { name?: string }) => parameter.name === name,
			);

		// Elysia's runtime schema tags are not JSON Schema and must not reach documentation readers.
		expect(JSON.stringify(spec)).not.toContain("~elyTyp");
		expect(findParameter("/api/crawls/{id}/events", "Last-Event-ID")).toBeUndefined();
		expect(findParameter("/api/crawls/", "limit")?.schema.default).toBe(25);
		expect(findParameter("/api/crawls/resumable", "limit")?.schema.default).toBe(25);
		expect(findParameter("/api/search", "limit")?.schema.default).toBe(20);
		expect(spec.tags.map(({ name }: { name: string }) => name)).not.toContain("Pages");
		expect(spec.paths["/api/crawls/{id}/pages/{pageId}/content"].get.tags).toEqual(["Crawls"]);
		const events = spec.paths["/api/crawls/{id}/events"].get.responses;
		expect(events).toHaveProperty("204");
		expect(events["204"]).not.toHaveProperty("content");
		expect(events["429"].content).toHaveProperty("application/json");
		for (const path of ["/api/crawls/{id}/events", "/api/crawls/{id}/export"]) {
			expect(findParameter(path, "id")).toMatchObject({ in: "path", required: true });
			for (const status of [404, 422]) {
				expect(spec.paths[path].get.responses[status].content).toHaveProperty("application/json");
			}
		}
		expect(findParameter("/api/crawls/{id}/export", "format")).toMatchObject({
			in: "query",
			required: false,
			schema: { type: "string", default: "json", enum: ["json", "csv"] },
		});
		expect(eventContent["text/event-stream"].schema).toEqual({ type: "string" });
		expect(exportContent["text/csv"].schema).toEqual({ type: "string" });
		expect(eventContent).not.toHaveProperty("text/plain");

		const referencedSchemas = new Set<string>();
		const collectSchemaReferences = (value: unknown): void => {
			if (!value || typeof value !== "object") return;
			if ("$ref" in value && typeof value.$ref === "string") {
				referencedSchemas.add(value.$ref);
			}
			for (const nested of Object.values(value)) collectSchemaReferences(nested);
		};
		collectSchemaReferences(spec);
		for (const reference of referencedSchemas) {
			const componentName = reference.match(/^#\/components\/schemas\/(.+)$/)?.[1];
			if (componentName) expect(spec.components?.schemas).toHaveProperty(componentName);
		}

		const crawl = storage.repos.crawlRuns.createRun("openapi-export", crawlBody);
		persistPageFixture(storage, {
			crawlId: crawl.id,
			url: "https://example.com/nullable",
			content: null,
		});
		// The SQL contract permits absent metadata, including data not produced by today's extractor.
		getTestDatabase(storage).run(
			"UPDATE pages SET title = NULL, description = NULL, content_type = NULL WHERE crawl_id = ?",
			[crawl.id],
		);

		const download = await app.handle(
			new Request(`http://localhost/api/crawls/${crawl.id}/export`),
		);
		const rows = await download.json();
		const responseSchema = exportContent["application/json"].schema;
		const exportSchema = responseSchema.$ref
			? spec.components.schemas[responseSchema.$ref.split("/").at(-1)]
			: responseSchema;
		expect(Value.Check(exportSchema, rows)).toBe(true);
		expect(rows[0]).toMatchObject({
			title: null,
			description: null,
			contentType: null,
			content: null,
		});
		// A client must be able to rely on every column, its type, and its nullability.
		expect(exportSchema.items.required).toEqual([
			"id",
			"url",
			"title",
			"description",
			"contentType",
			"domain",
			"content",
			"crawledAt",
		]);
		for (const field of exportSchema.items.required) {
			const missing = { ...rows[0] };
			delete missing[field];
			expect(Value.Check(exportSchema, [missing])).toBe(false);
			expect(Value.Check(exportSchema, [{ ...rows[0], [field]: false }])).toBe(false);
		}
		expect(Value.Check(exportSchema, [{ ...rows[0], unexpected: "column" }])).toBe(false);

		expect(exportSchema.type).toBe("array");
		expect(spec.openapi).toBe("3.1.0");
		expect(exportContent).toHaveProperty("application/json");
		expect(exportContent).toHaveProperty("text/csv");
		expect(exportContent).not.toHaveProperty("text/plain");
	});

	test("caller-owned crawl identities make create retries idempotent", async () => {
		const { app, storage } = buildApp({
			fetch: async () => htmlResponse("idempotent"),
		});
		const crawlId = crypto.randomUUID();
		const requestBody = createCrawlRequestBody(crawlBody, crawlId);
		const createRequest = () => app.handle(postCrawl(requestBody));

		const first = await createRequest();
		const retry = await createRequest();
		expect(first.status).toBe(200);
		expect(retry.status).toBe(200);
		expect((await first.json()).id).toBe(crawlId);
		expect((await retry.json()).id).toBe(crawlId);
		expect(storage.repos.crawlRuns.list({ limit: 25 })).toHaveLength(1);

		const conflict = await app.handle(
			postCrawl(
				createCrawlRequestBody({ ...crawlBody, maxPages: crawlBody.maxPages + 1 }, crawlId),
			),
		);
		expect(conflict.status).toBe(409);
	});

	test("multi-term search matches pages containing all terms without requiring an exact phrase", async () => {
		const { app, storage } = buildApp();
		const crawl = storage.repos.crawlRuns.createRun("crawl-search-terms", crawlBody);

		for (const [slug, mainContent] of [
			["phrase", "alpha beta"],
			["separated", "alpha gamma beta"],
			["partial", "alpha only"],
		] as const) {
			persistPageFixture(storage, {
				crawlId: crawl.id,
				url: `https://example.com/${slug}`,
				title: slug,
				description: "Search term contract",
				content: `<main>${mainContent}</main>`,
				mainContent,
			});
		}

		const response = await app.handle(
			new Request(`http://localhost/api/search?crawlId=${crawl.id}&q=alpha%20beta`),
		);

		expect(response.status).toBe(200);
		const search = await response.json();
		expect(search.count).toBe(2);
		expect(search.results.map((result: { url: string }) => result.url).sort()).toEqual([
			"https://example.com/phrase",
			"https://example.com/separated",
		]);
	});

	test("search returns string snippets for content-only pages", async () => {
		const { app, storage } = buildApp();
		const crawl = storage.repos.crawlRuns.createRun("crawl-content-only-api-search", {
			...crawlBody,
			target: "https://content-only.example",
			contentOnly: true,
		});
		persistPageFixture(storage, {
			crawlId: crawl.id,
			url: "https://content-only.example/page",
			title: "Stored without source",
			content: null,
			mainContent: "uniquecontentonlyneedle body",
		});

		const response = await app.handle(
			new Request(`http://localhost/api/search?crawlId=${crawl.id}&q=uniquecontentonlyneedle`),
		);

		expect(response.status).toBe(200);
		const search = await response.json();
		expect(search.results[0].snippet).toContain("uniquecontentonlyneedle");
	});

	test("resume returns the backend-owned recovery snapshot before the new SSE generation", async () => {
		const { app, storage } = buildApp({
			fetch: async () => htmlResponse("resumed target"),
		});
		const crawl = storage.repos.crawlRuns.createRun("crawl-resume-snapshot", crawlBody);
		persistPageFixture(storage, {
			crawlId: crawl.id,
			url: "https://example.com/prior",
			title: "Prior durable page",
			description: "Stored before pause",
			content: "<main>prior</main>",
			mainContent: "prior",
		});
		storage.repos.crawlRuns.transition(crawl.id, "paused", {
			stopReason: "Paused",
			eventSequence: 7,
		});

		const response = await app.handle(
			new Request(`http://localhost/api/crawls/${crawl.id}/resume`, { method: "POST" }),
		);
		expect(response.status).toBe(200);
		const resumed = await response.json();
		expect(resumed.crawl.id).toBe(crawl.id);
		expect(resumed.pageCount).toBe(1);
		expect(resumed.pages).toEqual([
			expect.objectContaining({
				url: "https://example.com/prior",
				title: "Prior durable page",
			}),
		]);
	});

	test("resume rejects terminal crawls", async () => {
		const { app, created } = await completedCrawl();
		const resumeResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${created.id}/resume`, {
				method: "POST",
			}),
		);

		expect(resumeResponse.status).toBe(409);
	});

	test("stop returns the current snapshot for terminal crawls", async () => {
		const { app, created } = await completedCrawl();
		const stopResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${created.id}/stop`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode: "pause" }),
			}),
		);

		expect(stopResponse.status).toBe(200);
		expect(await stopResponse.json()).toMatchObject({
			crawl: { id: created.id, status: "completed" },
			pageCount: 1,
			pages: [expect.objectContaining({ url: created.target })],
			results: [expect.objectContaining({ url: created.target, outcome: "success" })],
		});
	});

	test("resume rejects an active runtime", async () => {
		const { app, crawlManager } = buildApp({
			fetch: ({ signal }) =>
				new Promise<Response>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		});
		const crawlId = crypto.randomUUID();
		const createResponse = await app.handle(postCrawl(createCrawlRequestBody(crawlBody, crawlId)));
		expect(createResponse.status).toBe(200);

		const response = await app.handle(
			new Request(`http://localhost/api/crawls/${crawlId}/resume`, { method: "POST" }),
		);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "Crawl is already running" });
		await crawlManager.shutdownAll();
	});

	test("delete rejects persisted active crawl records without a live runtime", async () => {
		const { app, storage } = buildApp();

		const active = storage.repos.crawlRuns.createRun("orphan-running-crawl", {
			...crawlBody,
			target: "https://running.example",
		});
		storage.repos.crawlRuns.transition(active.id, "running", {
			stopReason: null,
			eventSequence: 0,
		});

		const deleteResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${active.id}`, {
				method: "DELETE",
			}),
		);

		expect(deleteResponse.status).toBe(409);
		expect(await deleteResponse.json()).toEqual({
			error: "Active crawls cannot be deleted",
		});
		expect(storage.repos.crawlRuns.getById(active.id)?.status).toBe("running");
	});

	test("delete retries report the already-absent outcome as success", async () => {
		const { app, storage } = buildApp();
		const paused = storage.repos.crawlRuns.createRun("delete-idempotent", {
			...crawlBody,
			target: "https://delete.example",
		});
		storage.repos.crawlRuns.transition(paused.id, "paused", {
			stopReason: "Paused",
			eventSequence: 0,
		});

		const remove = () =>
			app.handle(
				new Request(`http://localhost/api/crawls/${paused.id}`, {
					method: "DELETE",
				}),
			);
		const first = await remove();
		const retry = await remove();

		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({ status: "ok", outcome: "deleted" });
		expect(retry.status).toBe(200);
		expect(await retry.json()).toEqual({ status: "ok", outcome: "already-absent" });
	});

	test("resumable crawl endpoint returns only paused and interrupted runs", async () => {
		const { app, storage } = buildApp();

		const paused = storage.repos.crawlRuns.createRun("paused-crawl", {
			...crawlBody,
			target: "https://paused.example",
		});
		const pausing = storage.repos.crawlRuns.createRun("pausing-crawl", {
			...crawlBody,
			target: "https://pausing.example",
		});
		const interrupted = storage.repos.crawlRuns.createRun("interrupted-crawl", {
			...crawlBody,
			target: "https://interrupted.example",
		});
		const completed = storage.repos.crawlRuns.createRun("completed-crawl", {
			...crawlBody,
			target: "https://completed.example",
		});
		storage.repos.crawlRuns.transition(paused.id, "paused", {
			stopReason: "Paused",
			eventSequence: 0,
		});
		storage.repos.crawlRuns.transition(pausing.id, "pausing", {
			stopReason: "Pause requested",
			eventSequence: 0,
		});
		storage.repos.crawlRuns.transition(interrupted.id, "interrupted", {
			stopReason: "Shutdown",
			eventSequence: 0,
		});
		storage.repos.crawlRuns.transition(completed.id, "completed", {
			stopReason: null,
			eventSequence: 0,
		});

		for (const path of ["crawls", "crawls/resumable"]) {
			const limited = await app.handle(new Request(`http://localhost/api/${path}?limit=1`));
			expect((await limited.json()).crawls).toHaveLength(1);
		}
		for (const bound of ["from", "to"])
			await expectValidationError(
				await app.handle(new Request(`http://localhost/api/crawls?${bound}=yesterday`)),
			);
		const response = await app.handle(new Request("http://localhost/api/crawls/resumable"));

		expect(response.status).toBe(200);
		const listed = await response.json();
		expect(listed.crawls.map((crawl: { id: string }) => crawl.id).sort()).toEqual([
			"interrupted-crawl",
			"paused-crawl",
		]);
	});

	test("a stop request holds its connection open only while the active page finishes", async () => {
		const { held, transport } = trackHeldConnections();
		const requested = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Response>();
		const { app } = buildApp(
			{
				fetch: () => {
					requested.resolve();
					return answer.promise;
				},
			},
			undefined,
			{},
			transport,
		);
		const { id } = await (await app.handle(postCrawl(createCrawlRequestBody()))).json();
		await requested.promise;

		// The body is optional. Bun drops an idle request without one after ten seconds.
		const url = `http://localhost/api/crawls/${id}/stop`;
		const stopped = Promise.resolve(app.handle(new Request(url, { method: "POST" })));
		await waitFor(
			() => held,
			(urls) => urls.includes(url),
			500,
		);
		answer.resolve(htmlResponse("finished"));
		expect(await (await stopped).json()).toMatchObject({ crawl: { status: "paused" } });
		// An answered client can leave its connection open. Only the idle timeout ends it.
		expect(held).toEqual([]);

		const unknown = `http://localhost/api/crawls/${crypto.randomUUID()}/stop`;
		expect((await app.handle(new Request(unknown, { method: "POST" }))).status).toBe(404);
		expect(held).toEqual([]);
	});

	test("sse delivers ordered events and disconnect does not stop the crawl", async () => {
		const { held, transport } = trackHeldConnections();
		let releaseFetch!: () => void;
		const { app, storage } = buildApp(
			{
				fetch: () =>
					new Promise<Response>((resolve) => {
						releaseFetch = () => resolve(htmlResponse("stream"));
					}),
			},
			undefined,
			{},
			transport,
		);

		const createResponse = await app.handle(
			postCrawl(createCrawlRequestBody({ ...crawlBody, maxPages: 1 })),
		);
		const created = await createResponse.json();

		const sseResponse = await app.handle(
			new Request(`http://localhost/api/crawls/${created.id}/events`),
		);
		expect(held).toEqual([`http://localhost/api/crawls/${created.id}/events`]);
		const reader = sseResponse.body?.getReader();
		expect(reader).toBeTruthy();
		expect(sseResponse.headers.get("cache-control")).toBe("no-cache, no-transform");
		expect(sseResponse.headers.get("x-accel-buffering")).toBe("no");
		if (!reader) {
			throw new Error("Expected SSE reader to be available");
		}

		releaseFetch();
		// Live-only delivery: the first frame is whichever event follows the subscription.
		let wire = "";
		while (!wire.includes("data: ")) {
			const chunk = await reader.read();
			expect(chunk.done).toBe(false);
			wire += decodeSseChunk(chunk.value);
		}
		expect(wire).toMatch(/event: crawl\.[a-z]+/);
		await reader.cancel();
		expect(held).toEqual([]);

		const completed = await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(run) => run?.status === "completed",
		);
		expect(completed?.status).toBe("completed");
	});

	test("one client cannot occupy every SSE slot for a crawl", async () => {
		let releaseFetch!: () => void;
		const { app, storage } = buildApp({
			fetch: () =>
				new Promise<Response>((resolve) => {
					releaseFetch = () =>
						resolve(htmlDocumentResponse("<html><body><main>stream</main></body></html>"));
				}),
		});
		const createdResponse = await app.handle(
			postCrawl(createCrawlRequestBody({ ...crawlBody, maxPages: 1 })),
		);
		const created = await createdResponse.json();
		const url = `http://localhost/api/crawls/${created.id}/events`;
		const first = await app.handle(new Request(url));
		const second = await app.handle(new Request(url));
		const rejected = await app.handle(new Request(url));

		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(rejected.status).toBe(429);
		expect(await rejected.json()).toEqual({
			error: "SSE subscriber capacity reached",
			code: "SSE_CAPACITY_REACHED",
		});

		await first.body?.cancel();
		await second.body?.cancel();
		releaseFetch();
		await waitFor(
			() => storage.repos.crawlRuns.getById(created.id),
			(crawl) => crawl?.status === "completed",
		);
	});
});

test("missing crawl endpoints return consistent errors and stop rejects paused work", async () => {
	const { app, storage } = buildApp();
	try {
		for (const [suffix, method] of [
			["", "GET"],
			["/events", "GET"],
			["/snapshot", "GET"],
			["/pages", "GET"],
			["/stop", "POST"],
			["/resume", "POST"],
		] as const) {
			const response = await app.handle(
				new Request(`http://localhost/api/crawls/missing${suffix}`, { method }),
			);
			expect(response.status, suffix).toBe(404);
			expect(await response.json()).toEqual({ error: "Crawl not found" });
		}
		storage.repos.crawlRuns.createRun("held", crawlBody);
		storage.repos.crawlRuns.transition("held", "paused", { stopReason: null, eventSequence: 0 });
		const stopped = await app.handle(
			new Request("http://localhost/api/crawls/held/stop", { method: "POST" }),
		);
		expect(stopped.status).toBe(409);
		expect(await stopped.json()).toEqual({ error: "Only active crawls can be stopped" });
	} finally {
		storage.close();
	}
});

test("list bounds compare UTC instants even when offsets cross a four-digit year", async () => {
	const { app, storage } = buildApp();
	try {
		storage.repos.crawlRuns.createRun("dates", crawlBody);
		for (const [key, bound, count] of [
			["to", "9999-12-31T23:59:59-01:00", 1],
			["from", "9999-12-31T23:59:59.1Z", 0],
			["from", "0000-01-01T00:00:00+01:00", 1],
			["to", "0000-01-01T00:00:00+01:00", 0],
		] as const) {
			const query = new URLSearchParams({ [key]: bound });
			const response = await app.handle(new Request(`http://localhost/api/crawls?${query}`));
			expect(response.status, bound).toBe(200);
			expect((await response.json()).crawls, bound).toHaveLength(count);
		}
	} finally {
		storage.close();
	}
});

test("search rejects absent identities, blank values and overlong queries", async () => {
	const { app, storage } = buildApp();
	try {
		for (const query of ["crawlId=&q=term", "crawlId=run&q=", `crawlId=run&q=${"a".repeat(257)}`]) {
			await expectValidationError(
				await app.handle(new Request(`http://localhost/api/search?${query}`)),
			);
		}
	} finally {
		storage.close();
	}
});

test.each(["create", "resume"] as const)(
	"unexpected %s persistence failures stay internal",
	async (command) => {
		const { app, storage } = buildApp();
		try {
			const id = crypto.randomUUID();
			if (command === "resume") {
				storage.repos.crawlRuns.createRun(id, crawlBody);
				storage.repos.crawlRuns.transition(id, "paused", { stopReason: null, eventSequence: 0 });
			}
			storage.budget.reserve = () => {
				throw new Error("reservation writer failed");
			};
			const request =
				command === "create"
					? postCrawl(createCrawlRequestBody(crawlBody, id))
					: new Request(`http://localhost/api/crawls/${id}/resume`, { method: "POST" });
			const response = await app.handle(request);
			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({ error: "Internal Server Error" });
			expect(storage.repos.crawlRuns.getById(id)?.status).toBe(
				command === "resume" ? "paused" : undefined,
			);
		} finally {
			storage.close();
		}
	},
);
