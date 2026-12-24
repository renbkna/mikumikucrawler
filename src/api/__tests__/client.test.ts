import { afterEach, describe, expect, mock, test, vi } from "bun:test";
import { buildCrawlEventsPath, type CrawlOptions } from "../../../shared/contracts/index.js";
import { resolveBackendTransportPolicy, resolveBackendUrl } from "../backendUrl";
import { backendUrl, getCrawlExportUrl } from "../client";
import {
	createCrawl,
	deleteCrawl,
	downloadCrawlExport,
	getCrawlRecoverySnapshot,
	listResumableCrawls,
	resumeCrawl,
	stopCrawl,
	subscribeToCrawlEvents,
} from "../crawls";
import { getApiErrorMessage } from "../errors";
import { onCrawlMissing } from "../missingCrawls";
import { getPageContent } from "../pages";
import { searchStoredPages } from "../search";

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;

afterEach(() => {
	globalThis.fetch = originalFetch;
	globalThis.EventSource = originalEventSource;
});

function respondWith(response: Response) {
	globalThis.fetch = mock(async () => response.clone()) as unknown as typeof fetch;
}
const id = "166ea0f8-570c-4a71-8d7d-39b09734e99b";
const options: CrawlOptions = {
	target: "https://example.com/",
	followExternalLinks: false,
	crawlDepth: 1,
	crawlDelay: 200,
	maxPages: 1,
	maxPagesPerDomain: 0,
	maxConcurrentRequests: 1,
	retryLimit: 0,
	dynamic: false,
	respectRobots: false,
	contentOnly: false,
	countMedia: false,
};
const createdAt = "2026-07-13T10:15:24.000Z";
const crawl = {
	id,
	target: options.target,
	options,
	status: "starting",
	resumable: false,
	eventSequence: 0,
	stopReason: null,
	createdAt,
	startedAt: createdAt,
	updatedAt: createdAt,
	completedAt: null,
	counters: {
		pagesScanned: 0,
		successCount: 0,
		failureCount: 0,
		skippedCount: 0,
		linksFound: 0,
		mediaFiles: 0,
		totalDataKb: 0,
	},
} as const;

describe("API client", () => {
	test("normalizes one explicit backend endpoint for every transport", () => {
		expect(resolveBackendUrl("https://api.example.test/base///", "http://localhost:5173")).toBe(
			"https://api.example.test/base",
		);
		expect(`https://api.example.test/base${buildCrawlEventsPath("crawl-1")}`).toBe(
			"https://api.example.test/base/api/crawls/crawl-1/events",
		);
	});

	test("uses the browser origin when no cross-origin backend is configured", () => {
		expect(resolveBackendUrl(undefined, "http://localhost:5173")).toBe("http://localhost:5173");
	});

	test("projects only the configured HTTP origin into the document CSP", () => {
		expect(resolveBackendTransportPolicy("http://api.example.test/base/path")).toEqual({
			type: "cross-origin",
			connectSource: "http://api.example.test",
		});
		expect(resolveBackendTransportPolicy(undefined).connectSource).toBe("");
	});

	test("rejects backend URLs that cannot be represented as HTTP CSP sources", () => {
		expect(() => resolveBackendTransportPolicy("not a URL")).toThrow(
			expect.objectContaining({
				message: "VITE_BACKEND_URL must be an absolute HTTP(S) URL",
				cause: expect.any(TypeError),
			}),
		);
		expect(() => resolveBackendTransportPolicy("file:///tmp/backend")).toThrow(
			"VITE_BACKEND_URL must use HTTP or HTTPS",
		);
		expect(() => resolveBackendUrl("https://user@api.example.test")).toThrow(
			"VITE_BACKEND_URL must not include credentials",
		);
		expect(() => resolveBackendUrl("https://api.example.test/base?mode=direct")).toThrow(
			"VITE_BACKEND_URL must not include a query or fragment",
		);
	});

	test("derives local proxy and explicit cross-origin transport as exclusive policies", () => {
		expect(resolveBackendTransportPolicy(undefined, { rawPort: "4312" })).toEqual({
			type: "same-origin-proxy",
			connectSource: "",
			proxyTarget: "http://localhost:4312",
		});
		expect(
			resolveBackendTransportPolicy("https://api.example.test/base", {
				rawPort: "invalid-but-unused",
			}),
		).toEqual({
			type: "cross-origin",
			connectSource: "https://api.example.test",
		});
		expect(resolveBackendTransportPolicy(undefined)).toEqual({
			type: "same-origin",
			connectSource: "",
		});
	});

	test("builds the export URL from the resolved backend API URL", () => {
		expect(getCrawlExportUrl("crawl-1", "json")).toBe(
			`${backendUrl}/api/crawls/crawl-1/export?format=json`,
		);
	});

	test("returns export errors instead of navigating the SPA to an API response", async () => {
		respondWith(Response.json({ error: "Crawl not found" }, { status: 404 }));

		await expect(downloadCrawlExport("missing-crawl", "json")).resolves.toEqual({
			ok: false,
			error: "Crawl not found",
			status: 404,
		});

		respondWith(
			new Response("crawl data", {
				headers: { "Content-Disposition": 'attachment; filename="crawl_safe.json"' },
			}),
		);
		const result = await downloadCrawlExport("crawl-1", "json");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data.filename).toBe("crawl_safe.json");
			expect(await result.data.blob.text()).toBe("crawl data");
		}
	});

	test("the event subscription delivers valid frames, reports malformed frames and closes", () => {
		const source = new EventTarget();
		const close = mock(() => {});
		const urls: string[] = [];
		globalThis.EventSource = class {
			static readonly CLOSED = 2;
			readyState = 0;
			constructor(url: string) {
				urls.push(url);
			}
			addEventListener = source.addEventListener.bind(source);
			close = close;
		} as unknown as typeof EventSource;
		const onOpen = mock(() => {});
		const onError = mock(() => {});
		const onEvent = mock(() => {});
		const onInvalidEvent = mock(() => {});
		const sub = subscribeToCrawlEvents("crawl-2", { onOpen, onError, onInvalidEvent, onEvent });
		source.dispatchEvent(new Event("open"));
		source.dispatchEvent(new Event("error"));
		expect(onOpen).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(urls).toEqual([`${backendUrl}/api/crawls/crawl-2/events`]);
		const event = {
			type: "crawl.log",
			crawlId: "crawl-2",
			sequence: 1,
			timestamp: "2026-07-13T10:15:24.000Z",
			payload: { level: "info", message: "ready" },
		};
		source.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) }));
		expect(onEvent).toHaveBeenCalledWith(event);
		expect(onInvalidEvent).not.toHaveBeenCalled();
		for (const type of [
			"crawl.completed",
			"crawl.failed",
			"crawl.log",
			"crawl.page",
			"crawl.paused",
			"crawl.progress",
			"crawl.started",
			"crawl.stopped",
		]) {
			source.dispatchEvent(new MessageEvent(type, { data: '{"type":"crawl.page"}' }));
		}
		source.dispatchEvent(new Event("crawl.page"));
		// Even a non-string value that JSON.parse could coerce to a valid envelope is invalid.
		source.dispatchEvent(new MessageEvent("crawl.log", { data: [JSON.stringify(event)] }));
		expect(onInvalidEvent).toHaveBeenCalledTimes(10);
		expect(onEvent).toHaveBeenCalledTimes(1);
		sub.close();
		expect(close).toHaveBeenCalledTimes(1);
	});

	test("a refused stream opens again, a dropped one is left to the browser and closing ends both", () => {
		vi.useFakeTimers();
		try {
			const sources: (EventTarget & { readyState: number; fail(readyState: number): void })[] = [];
			globalThis.EventSource = class extends EventTarget {
				static readonly CLOSED = 2;
				readyState = 0;
				constructor() {
					super();
					sources.push(this);
				}
				fail(readyState: number) {
					this.readyState = readyState;
					this.dispatchEvent(new Event("error"));
				}
				close() {
					this.readyState = 2;
				}
			} as unknown as typeof EventSource;
			const onOpen = mock(() => {});
			const onError = mock(() => {});
			const ignore = () => {};
			const handlers = { onOpen, onError, onInvalidEvent: ignore, onEvent: ignore };
			const stream = subscribeToCrawlEvents("crawl-2", handlers);

			// The browser is still connecting: it retries by itself.
			sources[0]?.fail(0);
			vi.advanceTimersByTime(60_000);
			expect(sources).toHaveLength(1);

			// Any answer that is not a stream is final for its EventSource.
			sources[0]?.fail(2);
			vi.advanceTimersByTime(14_999);
			expect(sources).toHaveLength(1);
			vi.advanceTimersByTime(1);
			expect(sources).toHaveLength(2);
			sources[1]?.dispatchEvent(new Event("open"));
			expect(onOpen).toHaveBeenCalledTimes(1);

			sources[1]?.fail(2);
			expect(onError).toHaveBeenCalledTimes(3);
			stream.close();
			vi.advanceTimersByTime(60_000);
			expect(sources).toHaveLength(2);
			expect(sources[1]?.readyState).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	test("Eden routes commands with the requested payload and forwards cancellation to every fetch", async () => {
		const requests: Request[] = [];
		globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return Response.json({ error: "unavailable" }, { status: 503 });
		}) as unknown as typeof fetch;
		const lifetime = new AbortController();
		const { signal } = lifetime;

		await createCrawl(id, options, signal);
		await getCrawlRecoverySnapshot(id, signal);
		await stopCrawl(id, undefined, signal);
		await stopCrawl(id, "force", signal);
		await resumeCrawl(id, signal);
		await listResumableCrawls(signal);
		await getPageContent(id, 42, signal);
		await downloadCrawlExport(id, "csv", signal);
		await deleteCrawl(id, signal);
		const base = `${backendUrl}/api/crawls`;
		const url = `${base}/${id}`;
		expect(
			await Promise.all(
				requests.map(async (request) => [
					request.method,
					request.url,
					request.body ? await request.json() : null,
				]),
			),
		).toEqual([
			["POST", base, { id, options }],
			["GET", `${url}/snapshot`, null],
			["POST", `${url}/stop`, { mode: "pause" }],
			["POST", `${url}/stop`, { mode: "force" }],
			["POST", `${url}/resume`, null],
			["GET", `${base}/resumable`, null],
			["GET", `${url}/pages/42/content`, null],
			["GET", `${url}/export?format=csv`, null],
			["DELETE", url, null],
		]);
		for (const request of requests) expect(request.signal.aborted).toBe(false);
		lifetime.abort();
		for (const request of requests)
			expect(request.signal.aborted, `${request.method} ${request.url}`).toBe(true);
	});

	const requests: [string, (signal?: AbortSignal) => Promise<unknown>][] = [
		["create", (signal) => createCrawl(id, options, signal)],
		["snapshot", (signal) => getCrawlRecoverySnapshot(id, signal)],
		["pause", (signal) => stopCrawl(id, "pause", signal)],
		["force stop", (signal) => stopCrawl(id, "force", signal)],
		["resume", (signal) => resumeCrawl(id, signal)],
		["saved list", (signal) => listResumableCrawls(signal)],
		["deletion", (signal) => deleteCrawl(id, signal)],
		["page content", (signal) => getPageContent(id, 42, signal)],
		["search", (signal) => searchStoredPages(id, "needle", signal)],
		["export", (signal) => downloadCrawlExport(id, "json", signal)],
	];

	test.each(requests)("a refused %s request keeps the status and the message", async (_, send) => {
		for (const [status, body] of [
			[404, { error: "Crawl not found" }],
			[
				422,
				{ error: "Expected number", details: [{ path: "/limit", message: "Expected number" }] },
			],
			[503, { error: "Server is full", code: "RUNTIME_CAPACITY_REACHED" }],
		] as const) {
			respondWith(Response.json(body, { status }));
			expect(await send()).toStrictEqual({ ok: false, error: body.error, status });
		}
	});

	test.each(requests.filter(([name]) => !["create", "saved list", "deletion"].includes(name)))(
		"a %s request passes on that the API does not have its crawl, and no other failure",
		async (_, send) => {
			const heard = mock((_crawlId: string, _reason: string) => {});
			const stopListening = onCrawlMissing(heard);
			for (const other of [
				Response.json({ error: "Page not found for crawl" }, { status: 404 }),
				Response.json({ error: "Not Found" }, { status: 404 }),
				new Response("404 page not found", { status: 404 }),
				Response.json({ error: "Crawl is already running" }, { status: 409 }),
			]) {
				respondWith(other);
				await send();
			}
			expect(heard).not.toHaveBeenCalled();
			respondWith(Response.json({ error: "Crawl not found" }, { status: 404 }));
			await send();
			expect(heard.mock.calls).toEqual([[id, "Crawl not found"]]);
			stopListening();
			await send();
			expect(heard).toHaveBeenCalledTimes(1);
		},
	);

	// A caller may only read an answer of the API from `status`: a request that got none can still have been accepted.
	test.each(requests)(
		"an error page in front of the API is no answer to a %s request",
		async (_, send) => {
			const type = (contentType: string) => ({ "Content-Type": contentType });
			for (const page of [
				new Response("404 page not found\n", { status: 404, headers: type("text/plain") }),
				new Response("<h1>Bad Gateway</h1>", { status: 502, headers: type("text/html") }),
				new Response("{oops", { status: 503, headers: type("application/json") }),
				Response.json({ message: "no Route matched with those values" }, { status: 404 }),
				Response.json({ error: { code: "429", message: "Slow down" } }, { status: 429 }),
				Response.json({ code: 507, error: "Application failed to respond" }, { status: 507 }),
				Response.json(
					{ timestamp: 1, status: 503, error: "Service Unavailable", path: "/api" },
					{ status: 503 },
				),
				new Response(null, { status: 409 }),
			]) {
				respondWith(page);
				expect(await send()).toStrictEqual({ ok: false, error: expect.any(String) });
			}
		},
	);

	describe.each(requests)(
		"a %s request without a complete answer resolves to a failure without a status",
		(_, send) => {
			test("when the connection drops", async () => {
				globalThis.fetch = mock(async () => {
					throw new TypeError("Failed to fetch");
				}) as unknown as typeof fetch;
				expect(await send()).toStrictEqual({ ok: false, error: "Failed to fetch" });
			});

			test("when the request times out", async () => {
				globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
					const signal = init?.signal;
					if (!signal) throw new Error("The request has no signal");
					const aborted = Promise.withResolvers<never>();
					signal.addEventListener("abort", () => aborted.reject(signal.reason));
					return aborted.promise;
				}) as unknown as typeof fetch;
				const timeout = new AbortController();
				const result = send(timeout.signal);
				setTimeout(() => timeout.abort(new DOMException("The request timed out", "TimeoutError")));
				expect(await result).toStrictEqual({ ok: false, error: "The request timed out" });
			});

			test("when the body breaks off", async () => {
				globalThis.fetch = mock(
					async () =>
						new Response(
							new ReadableStream({
								pull(controller) {
									controller.error(new TypeError("network error"));
								},
							}),
							{ headers: { "Content-Type": "application/json" } },
						),
				) as unknown as typeof fetch;
				expect(await send()).toStrictEqual({ ok: false, error: "network error" });
			});
		},
	);

	test("a body that is not JSON resolves to a failure without a status", async () => {
		respondWith(new Response("{oops", { headers: { "Content-Type": "application/json" } }));
		expect(await resumeCrawl(id)).toStrictEqual({ ok: false, error: expect.any(String) });
	});

	test("the page inspector distinguishes missing source, malformed content and request failures", async () => {
		for (const content of [null, "", "<main>Saved</main>"]) {
			const data = { status: "ok", effectiveUrl: "https://example.com/final", content } as const;
			respondWith(Response.json(data));
			await expect(getPageContent("crawl-1", 42)).resolves.toEqual({ ok: true, data });
		}
		for (const invalid of [
			{},
			{ status: "other", effectiveUrl: "https://example.com/", content: null },
			{ status: "ok", effectiveUrl: "", content: "body" },
		]) {
			respondWith(Response.json(invalid));
			await expect(getPageContent("crawl-1", 42)).resolves.toEqual({
				ok: false,
				error: "Invalid page content response",
			});
		}
		respondWith(new Response(null, { status: 503 }));
		await expect(getPageContent("crawl-1", 42)).resolves.toEqual({
			ok: false,
			error: "Failed to load",
		});
	});

	test("saved crawls require a consistent list and a recognized deletion outcome", async () => {
		const paused = { ...crawl, status: "paused", resumable: true, stopReason: "pause" } as const;
		respondWith(Response.json({ crawls: [paused] }));
		await expect(listResumableCrawls()).resolves.toEqual({ ok: true, data: [paused] });
		respondWith(
			Response.json({
				crawls: [paused, { ...paused, id: "crawl-2", target: "https://other.example/" }],
			}),
		);
		await expect(listResumableCrawls()).resolves.toEqual({
			ok: false,
			error: "Unexpected crawl list response",
		});
		for (const outcome of ["deleted", "already-absent"]) {
			respondWith(Response.json({ status: "ok", outcome }));
			await expect(deleteCrawl("crawl-1")).resolves.toEqual({ ok: true, data: undefined });
		}
	});

	test("empty successful HTTP responses are not accepted as a crawl or reported as definitive rejection", async () => {
		respondWith(new Response(null, { status: 204 }));
		await expect(createCrawl(id, options)).resolves.toStrictEqual({
			ok: false,
			error: "Request failed",
		});
	});

	test("request errors distinguish server messages from malformed or absent bodies", () => {
		expect(getApiErrorMessage({ error: "first", message: "second" })).toBe("first");
		expect(getApiErrorMessage(new Error("network"))).toBe("network");
		expect(getApiErrorMessage({ error: 42, message: "second" })).toBe("second");
		for (const body of [null, "offline", { message: 42 }, {}])
			expect(getApiErrorMessage(body)).toBe("Request failed");
	});

	test("a disposition without a quoted filename falls back to the requested export format", async () => {
		respondWith(new Response("contents", { headers: { "Content-Disposition": "attachment" } }));
		expect(await downloadCrawlExport("example", "csv")).toMatchObject({
			ok: true,
			data: { filename: "crawl-export.csv" },
		});
	});

	test("export preserves useful defaults when response headers or error bodies are missing", async () => {
		respondWith(new Response("header"));
		const result = await downloadCrawlExport("example", "csv");
		expect(result).toMatchObject({ ok: true, data: { filename: "crawl-export.csv" } });
		respondWith(new Response("offline", { status: 503 }));
		await expect(downloadCrawlExport("example", "csv")).resolves.toEqual({
			ok: false,
			error: "Export failed (503)",
		});
	});

	test("rejects malformed or mismatched create responses", async () => {
		respondWith(Response.json({}));
		await expect(createCrawl(id, options)).resolves.toEqual({
			ok: false,
			error: "Unexpected crawl response",
		});
		respondWith(Response.json(crawl));
		await expect(createCrawl("different-crawl", options)).resolves.toEqual({
			ok: false,
			error: "Crawl response identity mismatch",
		});
	});
	test("preserves API timestamp strings when Eden parses crawl responses", async () => {
		respondWith(Response.json(crawl));
		const result = await createCrawl(id, options);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data.createdAt).toBe(createdAt);
			expect(result.data.createdAt).not.toBeInstanceOf(Date);
		}

		respondWith(
			Response.json({
				crawl,
				pages: [],
				results: [],
				pageCount: 0,
				dynamicRendering: false,
			}),
		);
		const durableSnapshot = await getCrawlRecoverySnapshot(id);
		expect(durableSnapshot.ok).toBe(true);
		if (durableSnapshot.ok) {
			expect(durableSnapshot.data.crawl.createdAt).toBe(createdAt);
		}
	});
	test("snapshot, resume and stop cannot apply a different crawl's data", async () => {
		respondWith(
			Response.json({ crawl, pages: [], results: [], pageCount: 0, dynamicRendering: false }),
		);
		await expect(getCrawlRecoverySnapshot("different-crawl")).resolves.toEqual({
			ok: false,
			error: "Crawl recovery response identity mismatch",
		});
		await expect(resumeCrawl("different-crawl")).resolves.toEqual({
			ok: false,
			error: "Crawl response identity mismatch",
		});

		await expect(stopCrawl("different-crawl")).resolves.toEqual({
			ok: false,
			error: "Crawl response identity mismatch",
		});
	});
	test("deletion and recovery require complete response contracts", async () => {
		respondWith(Response.json({ status: "ok" }));
		await expect(deleteCrawl(id)).resolves.toEqual({
			ok: false,
			error: "Unexpected delete response",
		});

		const page = { id: 1, url: "https://example.com/", domain: "example.com" };
		for (const invalid of [
			{ pages: [page], pageCount: 1 },
			{ pages: [{ ...page, details: {} }], pageCount: 0 },
		]) {
			respondWith(Response.json({ crawl, results: [], dynamicRendering: false, ...invalid }));
			await expect(getCrawlRecoverySnapshot(id)).resolves.toEqual({
				ok: false,
				error: "Unexpected crawl recovery response",
			});
		}
	});
});
