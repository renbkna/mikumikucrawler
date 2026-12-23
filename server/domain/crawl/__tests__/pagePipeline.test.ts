import { describe, expect, mock, test, vi } from "bun:test";
import type { CrawlOptions } from "../../../../shared/contracts/index.js";
import {
	createCrawlOptionsFixture,
	queueItem,
	silentLogger,
} from "../../../__tests__/runtimeFixture.js";
import { OutboundPolicyError } from "../../../outbound/HttpClient.js";
import type { RobotsPolicyEvaluator } from "../CrawlAdmissionPolicy.js";
import { CrawlState } from "../CrawlState.js";
import { FetchService } from "../FetchService.js";
import { HostSchedule } from "../HostSchedule.js";
import { PagePipeline, type PagePipelineDependencies } from "../PagePipeline.js";
import type { DocumentNavigation } from "../rendering/contracts.js";

type PagePipelineState = PagePipelineDependencies["state"];
type PagePipelineQueue = PagePipelineDependencies["queue"];
type PageFetcher = PagePipelineDependencies["fetchService"];

const defaultState: PagePipelineState = {
	hasPageCapacity: () => true,
	hasVisited: () => false,
	isDomainBudgetExceeded: () => false,
	remainingAdmissionCapacity: () => 10,
	canAdmit: () => true,
	stopSignal: new AbortController().signal,
	tryDispatch: (_url, request, now) => request.tryLeave(now),
};

const defaultQueue: PagePipelineQueue = {
	enqueueNormalized: () => true,
	tryScheduleRetry: () => false,
	postpone: () => undefined,
};

const defaultRobots: RobotsPolicyEvaluator = {
	evaluateIdentity: async (identity) => ({
		type: "allowed",
		delayKey: identity.domainBudgetKey,
	}),
};

function htmlFetcher(effectiveUrl: string, content: string): PageFetcher {
	return {
		fetch: async () => ({
			type: "success",
			content,
			effectiveUrl,
			statusCode: 200,
			contentType: "text/html",
			contentLength: 1200,
			xRobotsTag: null,
		}),
	};
}
function noIndexPage() {
	return htmlFetcher(
		"https://example.com/noindex",
		'<html><head><meta name="robots" content="noindex"></head><body><main>Do not index this page.</main><a href="/next">next</a></body></html>',
	);
}

function createPipeline({
	options,
	state,
	queue,
	...services
}: {
	options?: Partial<CrawlOptions>;
	state?: Partial<PagePipelineState>;
	queue?: Partial<PagePipelineQueue>;
	hosts?: HostSchedule;
	fetchService: PageFetcher;
	robotsService?: RobotsPolicyEvaluator;
	eventSink?: PagePipelineDependencies["eventSink"];
	itemTimeoutMs?: number;
	localSeedUrl?: string;
}): PagePipeline {
	return new PagePipeline({
		options: createCrawlOptionsFixture({ maxPages: 10, ...options }),
		state: { ...defaultState, ...state },
		queue: { ...defaultQueue, ...queue },
		hosts: new HostSchedule(0),
		logger: silentLogger,
		eventSink: { log: () => {} },
		robotsService: defaultRobots,
		...services,
	});
}

describe("page pipeline contract", () => {
	test.each([
		["disallowed", "skip", "Disallowed"],
		["blocked", "failure", "denied"],
	] as const)(
		"a %s initial robots gate finishes without fetching or charging a hostname",
		async (type, outcome, message) => {
			const fetch = mock<PageFetcher["fetch"]>(async () => {
				throw new Error("unexpected fetch");
			});
			const log = mock<PagePipelineDependencies["eventSink"]["log"]>(() => {});
			const pipeline = createPipeline({
				options: { respectRobots: true },
				robotsService: {
					evaluateIdentity: async () => ({ type, delayKey: "example.com", reason: "denied" }),
				},
				fetchService: { fetch },
				eventSink: { log },
			});
			expect(await pipeline.process(queueItem("https://example.com/"))).toMatchObject({
				outcome,
				reason: expect.stringContaining(message),
				statusCode: null,
				responseMs: null,
				chargedDomain: null,
			});
			expect(fetch).not.toHaveBeenCalled();
			expect(log.mock.calls[0]?.[1]).toBe(outcome === "failure" ? "error" : undefined);
		},
	);

	test("initial robots checks distinguish the configured development seed from subsequent URLs", async () => {
		const localSeedUrl = "http://localhost:3000/";
		const checks: boolean[] = [];
		const log = mock(() => {});
		const pipeline = createPipeline({
			localSeedUrl,
			options: { respectRobots: true },
			robotsService: {
				evaluateIdentity: async (identity, _signal, options) => {
					checks.push(options?.allowLocalhostOnInitialRequest === true);
					return {
						type: "unavailable",
						delayKey: identity.domainBudgetKey,
						reason: "temporary outage",
					};
				},
			},
			fetchService: {
				fetch: async () => ({ type: "unsupported", statusCode: 200, contentType: "" }),
			},
			eventSink: { log },
		});
		for (const url of [localSeedUrl, "https://other.example/"]) {
			expect(await pipeline.process(queueItem(url))).toMatchObject({
				outcome: "skip",
				reason: "Unsupported content type (missing)",
			});
			expect(log).toHaveBeenCalledWith(expect.stringContaining(`${url}: temporary outage`));
		}
		expect(checks).toEqual([true, false]);
	});

	test.each([
		["https://other.example/", false, "allowed", "left", "skip", "Cross-origin"],
		["https://other.example/", true, "disallowed", "left", "skip", "disallowed by robots.txt"],
		["https://other.example/", true, "blocked", "left", "failure", "denied"],
		["https://other.example/", true, "allowed", "full", "skip", "budget exhausted"],
		["https://example.com/landing", false, "allowed", "left", "failure", "Page not found"],
		["https://other.example/", true, "unavailable", "left", "failure", "Page not found"],
	] as const)(
		"static redirect to %s (external %p, robots %s, budget %s)",
		async (destination, followExternalLinks, robots, budget, outcome, reason) => {
			const item = queueItem("https://example.com/");
			const log = mock<PagePipelineDependencies["eventSink"]["log"]>(() => {});
			const dispatched: string[] = [];
			const fetchService = new FetchService({
				logger: silentLogger,
				dynamicRenderer: {
					isEnabled: () => false,
					render: async () => {
						throw new Error("Unexpected browser");
					},
				},
				httpClient: {
					fetch: async ({ authorize, onRedirect, signal }) => {
						await authorize?.(item.url, signal);
						onRedirect?.(destination);
						await authorize?.(destination, signal);
						return new Response(null, { status: 404 });
					},
				},
			});
			const pipeline = createPipeline({
				options: { followExternalLinks, respectRobots: true },
				state: {
					tryDispatch: (url, { host }) => {
						expect(url).toBe(item.url);
						dispatched.push(host);
						return { type: dispatched.length > 1 ? budget : "left" };
					},
				},
				fetchService,
				eventSink: { log },
				robotsService: {
					evaluateIdentity: async (identity) => ({
						type: identity.canonicalUrl === item.url ? "allowed" : robots,
						delayKey: identity.domainBudgetKey,
						reason: "denied",
					}),
				},
			});
			const contacted = reason === "Page not found";
			expect(await pipeline.process(item)).toMatchObject({
				outcome,
				reason: expect.stringContaining(reason),
				redirectUrl: destination,
				statusCode: contacted ? 404 : null,
				effectiveUrl: contacted ? destination : null,
				chargedDomain: contacted ? new URL(destination).hostname : item.domain,
			});
			// A destination that a filter refuses never gets in line.
			const lined = contacted || budget === "full" ? [new URL(destination).hostname] : [];
			expect(dispatched).toEqual([item.domain, ...lined]);
			const notices = log.mock.calls.filter(([message]) => message.startsWith("[Robots]"));
			expect(notices).toHaveLength(robots === "unavailable" ? 1 : 0);
			if (robots === "unavailable") expect(notices[0]?.[0]).toContain(`${destination}: denied`);
		},
	);

	test("a page that was already fetched is kept when its script still wants to go elsewhere", async () => {
		const robots = Promise.withResolvers<void>();
		const item = queueItem("https://example.com/");
		let late: Promise<unknown> | undefined;
		const pipeline = createPipeline({
			options: { respectRobots: true },
			robotsService: {
				evaluateIdentity: async ({ canonicalUrl, domainBudgetKey: delayKey }) => {
					if (canonicalUrl === item.url) return { type: "allowed", delayKey };
					await robots.promise;
					return { type: "disallowed", delayKey };
				},
			},
			fetchService: {
				fetch: async (_url, _signal, navigation) => {
					await navigation?.authorize(item.url);
					late = Promise.resolve(navigation?.authorize("https://example.com/login"));
					late.catch(() => {});
					setImmediate(robots.resolve);
					return {
						type: "success",
						content: "<title>Kept</title><main>Something worth reading here.</main>",
						effectiveUrl: item.url,
						statusCode: 200,
						contentType: "text/html",
						contentLength: 70,
						title: "",
						description: "",
						xRobotsTag: null,
					};
				},
			},
		});
		expect(await pipeline.process(item)).toMatchObject({ outcome: "success", statusCode: 200 });
		await expect(late).rejects.toThrow();
	});

	test("a malformed queued URL or broken fetcher fails visibly without spending a retry", async () => {
		const tryScheduleRetry = mock(() => true);
		const fetch = mock<PageFetcher["fetch"]>(async () => {
			throw new Error("fetch invariant");
		});
		const pipeline = createPipeline({ fetchService: { fetch }, queue: { tryScheduleRetry } });
		const item = queueItem("https://example.com/");
		await expect(pipeline.process({ ...item, url: "http://[" })).rejects.toThrow("Invalid URL");
		expect(fetch).not.toHaveBeenCalled();
		await expect(pipeline.process(item)).rejects.toThrow("fetch invariant");
		expect(tryScheduleRetry).not.toHaveBeenCalled();
	});

	test.serial(
		"retry labels, terminal reasons and fetch duration reflect the final response",
		async () => {
			vi.useFakeTimers();
			try {
				vi.advanceTimersByTime(900);
				const item = queueItem("https://example.com/");
				for (const [type, statusCode, reason] of [
					["rateLimited", 429, "Rate limited (HTTP 429)"],
					["transientFailure", 200, "Response interrupted (HTTP 200)"],
					["transientFailure", 500, "Transient failure (HTTP 500)"],
					["transientFailure", 0, "Document request failed"],
					["permanentFailure", 404, "Page not found (HTTP 404)"],
					["permanentFailure", 410, "Server returned HTTP 410"],
				] as const) {
					const pipeline = createPipeline({
						fetchService: {
							fetch: async () => {
								vi.advanceTimersByTime(17);
								return { type, statusCode };
							},
						},
					});
					expect(await pipeline.process(item)).toMatchObject({
						outcome: "failure",
						reason,
						statusCode: statusCode || null,
						responseMs: 17,
						effectiveUrl: statusCode ? item.url : null,
					});
				}
			} finally {
				vi.useRealTimers();
			}
		},
	);

	test.serial(
		"exhausted item timeouts charge the current host and report terminal failure",
		async () => {
			vi.useFakeTimers();
			try {
				const log = mock(() => {});
				const item = queueItem("https://example.com/");
				const pipeline = createPipeline({
					eventSink: { log },
					itemTimeoutMs: 500,
					fetchService: {
						fetch: async (_url, signal) => {
							vi.advanceTimersByTime(500);
							signal?.throwIfAborted();
							throw new Error("item deadline missing");
						},
					},
				});
				expect(await pipeline.process(item)).toMatchObject({
					outcome: "failure",
					chargedDomain: item.domain,
					reason: expect.stringContaining("Processing timeout"),
				});
				expect(log).toHaveBeenCalledWith(expect.stringContaining(item.url), "error");
			} finally {
				vi.useRealTimers();
			}
		},
	);

	test.each([
		["<main>Loading...</main>", "failure", "No usable page content"],
		["<main>404</main>", "skip", "Soft 404 skipped"],
		['<meta name="robots" content="noindex"><main>404</main>', "skip", "Page requested noindex"],
	] as const)("classifies an HTML shell %s", async (content, outcome, reason) => {
		const item = queueItem("https://example.com/");
		const effectiveUrl = "https://example.com/landing";
		const pipeline = createPipeline({ fetchService: htmlFetcher(effectiveUrl, content) });
		expect(await pipeline.process(item)).toMatchObject({ outcome, reason, effectiveUrl });
	});
	test("JSON with a 404-like payload is data rather than an HTML error page", async () => {
		const item = queueItem("https://example.com/");
		const pipeline = createPipeline({
			fetchService: {
				fetch: async () => ({
					type: "success",
					statusCode: 200,
					effectiveUrl: item.url,
					contentType: "application/json",
					contentLength: 3,
					content: "404",
					xRobotsTag: null,
				}),
			},
		});
		expect(await pipeline.process(item)).toMatchObject({
			outcome: "success",
			page: { mainContent: "404" },
		});
	});

	test("records unsupported response types as skipped pages", async () => {
		const eventSink = {
			log: mock(() => undefined),
		};
		const pipeline = createPipeline({
			fetchService: {
				fetch: async () => ({
					type: "unsupported",
					statusCode: 200,
					contentType: "application/x-apple-diskimage",
				}),
			},
			eventSink,
		});

		const result = await pipeline.process(queueItem("https://example.com/download"));

		expect(result).toMatchObject({ outcome: "skip" });
		expect(eventSink.log).toHaveBeenCalledWith(
			"[Crawler] Unsupported content type application/x-apple-diskimage: https://example.com/download",
		);
	});

	test("surfaces blocked fetch reasons to the event sink", async () => {
		const eventSink = {
			log: mock(() => undefined),
		};
		const hosts = new HostSchedule(200);
		const pipeline = createPipeline({
			hosts,
			fetchService: {
				fetch: async () => ({
					type: "blocked",
					statusCode: 403,
					reason: "Consent wall could not be bypassed for https://www.youtube.com/watch?v=test",
				}),
			},
			eventSink,
		});

		const result = await pipeline.process(queueItem("https://www.youtube.com/watch?v=test"));

		expect(hosts.getDelay("www.youtube.com")).toBe(400);
		expect(result).toMatchObject({
			outcome: "failure",
			chargedDomain: "www.youtube.com",
		});
		expect(eventSink.log).toHaveBeenCalledWith(
			"[Crawler] Consent wall could not be bypassed for https://www.youtube.com/watch?v=test",
			"error",
		);
	});

	test("records a skipped terminal outcome when max pages has already been reached", async () => {
		const eventSink = {
			log: mock(() => undefined),
		};
		const pipeline = createPipeline({
			state: {
				hasPageCapacity: () => false,
			},
			fetchService: {
				fetch: mock(async () => {
					throw new Error("fetch should not be called");
				}),
			},
			eventSink,
		});

		const result = await pipeline.process(queueItem("https://example.com/overflow", { depth: 1 }));

		expect(result).toEqual({
			outcome: "skip",
			redirectUrl: null,
			responseMs: null,
			statusCode: null,
			reason: expect.any(String),
			effectiveUrl: null,
			chargedDomain: null,
		});
		expect(eventSink.log).toHaveBeenCalledWith(
			"[Limit] Max pages reached: https://example.com/overflow",
		);
	});

	test("contains restored work beyond the domain budget as an observable uncharged skip", async () => {
		const eventSink = { log: mock(() => undefined) };
		const fetch = mock(async () => {
			throw new Error("fetch should not be called");
		});
		const pipeline = createPipeline({
			state: {
				isDomainBudgetExceeded: () => true,
			},
			fetchService: { fetch },
			eventSink,
		});
		const item = queueItem("https://example.com/restored-excess", { depth: 1 });

		await expect(pipeline.process(item)).resolves.toEqual({
			outcome: "skip",
			redirectUrl: null,
			responseMs: null,
			statusCode: null,
			reason: expect.any(String),
			effectiveUrl: null,
			chargedDomain: null,
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(eventSink.log).toHaveBeenCalledWith(
			"[Budget] Domain budget exceeded: https://example.com/restored-excess",
		);
	});

	test("rejects a terminal URL that re-enters the runtime queue", async () => {
		const fetch = mock(async () => {
			throw new Error("fetch should not be called");
		});
		const pipeline = createPipeline({
			state: {
				hasVisited: () => true,
			},
			fetchService: { fetch },
		});
		const item = queueItem("https://example.com/already-terminal");

		await expect(pipeline.process(item)).rejects.toThrow(
			"Queued URL is already terminal: https://example.com/already-terminal",
		);
		expect(fetch).not.toHaveBeenCalled();
	});

	test("XHTML responses admit discovered links through the HTML pipeline", async () => {
		const enqueueNormalized = mock(() => true);
		const pipeline = createPipeline({
			queue: {
				enqueueNormalized,
			},
			fetchService: {
				fetch: async () => ({
					type: "success",
					content: '<html><body><main>XHTML</main><a href="/next">Next</a></body></html>',
					effectiveUrl: "https://example.com/page",
					statusCode: 200,
					contentType: "application/xhtml+xml; charset=utf-8",
					contentLength: 75,
					xRobotsTag: null,
				}),
			},
		});

		const result = await pipeline.process(queueItem("https://example.com/page"));

		expect(enqueueNormalized).toHaveBeenCalledWith(
			expect.objectContaining({
				url: "https://example.com/next",
				domain: "example.com",
				depth: 1,
			}),
		);
		expect(result).toMatchObject({
			outcome: "success",
			chargedDomain: "example.com",
		});
	});

	test("aborted processing rejects before returning a late success", async () => {
		const controller = new AbortController();
		const pipeline = createPipeline({
			fetchService: {
				fetch: async (_url: string, signal?: AbortSignal) => {
					expect(signal).toBeDefined();
					controller.abort(new Error("timeout"));
					expect(signal?.aborted).toBe(true);
					return {
						type: "success",
						content: "<html><body><main>late</main></body></html>",
						effectiveUrl: "https://example.com/late",
						statusCode: 200,
						contentType: "text/html",
						contentLength: 44,
						xRobotsTag: null,
					} as const;
				},
			},
		});

		await expect(
			pipeline.process(queueItem("https://example.com/late"), controller.signal),
		).rejects.toThrow("timeout");
	});

	test("persists a substantial 404 error-handling guide as ordinary content", async () => {
		const eventSink = {
			log: mock(() => undefined),
		};
		const content = `<html><head><title>404 Error Handling Guide</title></head><body><main>${"Substantial error-handling guidance. ".repeat(120)}</main></body></html>`;
		const pipeline = createPipeline({
			fetchService: {
				fetch: async () => ({
					type: "success",
					content,
					effectiveUrl: "https://example.com/",
					statusCode: 200,
					contentType: "text/html",
					contentLength: Buffer.byteLength(content),
					xRobotsTag: null,
				}),
			},
			eventSink,
		});

		const result = await pipeline.process(queueItem("https://example.com/"));

		if (result.outcome !== "success") throw new Error("Expected a page");
		expect(result.eventPayload.url).toBe("https://example.com/");
		expect(result.eventPayload).not.toHaveProperty("id");
		expect(result).toMatchObject({
			outcome: "success",
			chargedDomain: "example.com",
		});
		expect(eventSink.log).toHaveBeenCalledWith("[Crawler] Crawled https://example.com/", "success");
	});

	test("rendered client error shells return terminal failure without page data", async () => {
		const eventSink = {
			log: mock(() => undefined),
		};
		const pipeline = createPipeline({
			fetchService: {
				fetch: async () => ({
					type: "success",
					content:
						"<html><body><main>Oops! Something went wrong Application error: a client-side exception has occurred Try Again Reload Page</main></body></html>",
					effectiveUrl: "https://example.com/crashed-app",
					statusCode: 200,
					contentType: "text/html",
					contentLength: 270_622,
					xRobotsTag: null,
				}),
			},
			eventSink,
		});

		const result = await pipeline.process(queueItem("https://example.com/crashed-app"));

		expect(result).toEqual({
			outcome: "failure",
			redirectUrl: null,
			responseMs: expect.any(Number),
			statusCode: 200,
			reason: expect.any(String),
			effectiveUrl: expect.any(String),
			chargedDomain: "example.com",
		});
		expect(result).not.toHaveProperty("page");
		expect(eventSink.log).toHaveBeenCalledWith(
			"[Crawler] Client error shell detected: https://example.com/crashed-app",
			"error",
		);
	});

	test("noindex terminal pages count against the domain budget", async () => {
		const pipeline = createPipeline({
			fetchService: noIndexPage(),
		});

		const result = await pipeline.process(queueItem("https://example.com/noindex"));

		expect(result).toEqual({
			outcome: "skip",
			discoveredLinkCount: 1,
			redirectUrl: null,
			responseMs: expect.any(Number),
			statusCode: 200,
			reason: expect.any(String),
			effectiveUrl: expect.any(String),
			chargedDomain: "example.com",
		});
	});

	test("combines split mixed-case robots tags before terminal classification", async () => {
		const enqueueNormalized = mock(() => true);
		const pipeline = createPipeline({
			queue: { enqueueNormalized },
			fetchService: htmlFetcher(
				"https://example.com/split-robots",
				'<html><head><meta name="RoBoTs" content="NoIndex"><meta name="rObOtS" content="NoFoLlOw"></head><body><main>Split directives.</main><a href="/next">next</a></body></html>',
			),
		});

		const result = await pipeline.process(queueItem("https://example.com/split-robots"));

		expect(result).toEqual({
			outcome: "skip",
			discoveredLinkCount: 1,
			redirectUrl: null,
			responseMs: expect.any(Number),
			statusCode: 200,
			reason: expect.any(String),
			effectiveUrl: expect.any(String),
			chargedDomain: "example.com",
		});
		expect(result).not.toHaveProperty("page");
		expect(enqueueNormalized).not.toHaveBeenCalled();
	});

	test("abort during noindex link admission rejects before terminal classification", async () => {
		const controller = new AbortController();
		const evaluated: string[] = [];
		const enqueueNormalized = mock(() => true);
		const pipeline = createPipeline({
			queue: { enqueueNormalized },
			options: {
				target: "https://example.com",
				respectRobots: true,
			},
			fetchService: noIndexPage(),
			robotsService: {
				evaluateIdentity: async (identity) => {
					evaluated.push(identity.canonicalUrl);
					if (identity.canonicalUrl.endsWith("/next")) controller.abort(new Error("force stop"));
					return { type: "allowed", delayKey: identity.domainBudgetKey };
				},
			},
		});

		await expect(
			pipeline.process(queueItem("https://example.com/noindex"), controller.signal),
		).rejects.toThrow("force stop");
		expect(evaluated).toEqual(["https://example.com/noindex", "https://example.com/next"]);
		expect(enqueueNormalized).not.toHaveBeenCalled();
	});

	test.each([
		[false, false, 0],
		[false, true, 1],
		[true, false, 0],
		[true, true, 1],
	] as const)(
		"external links %p and media counting %p are independent",
		async (followExternalLinks, countMedia, expectedMedia) => {
			const enqueueNormalized = mock(() => true);
			const pipeline = createPipeline({
				options: { followExternalLinks, countMedia },
				queue: { enqueueNormalized },
				fetchService: {
					fetch: async () => ({
						type: "success",
						content:
							'<main>Article</main><img src="/image.png"><a href="https://other.example/next">Other</a>',
						effectiveUrl: "https://example.com/post",
						statusCode: 200,
						contentType: "text/html",
						contentLength: 4000,
						xRobotsTag: null,
					}),
				},
			});
			const result = await pipeline.process(queueItem("https://example.com/post"));
			expect(result).toMatchObject({
				outcome: "success",
				chargedDomain: "example.com",
				page: { mediaCount: expectedMedia, discoveredLinkCount: 1 },
			});
			expect(enqueueNormalized).toHaveBeenCalledTimes(followExternalLinks ? 1 : 0);
		},
	);

	test("preserves retryable active work after a graceful pause request", async () => {
		const tryScheduleRetry = mock(() => true);
		const item = queueItem("https://example.com/");
		const pipeline = createPipeline({
			options: {
				retryLimit: 1,
			},
			queue: {
				tryScheduleRetry,
			},
			fetchService: {
				fetch: async () => ({
					type: "transientFailure",
					statusCode: 500,
				}),
			},
		});

		await expect(pipeline.process(item)).resolves.toEqual({
			outcome: "rescheduled",
		});
		expect(tryScheduleRetry).toHaveBeenCalledWith(item, 1000, null);
	});

	test("queue refusal turns retryable fetch outcomes into terminal failures", async () => {
		for (const type of ["rateLimited", "transientFailure"] as const) {
			const tryScheduleRetry = mock(() => false);
			const pipeline = createPipeline({
				options: { retryLimit: 2 },
				queue: { tryScheduleRetry },
				fetchService: {
					fetch: async () => ({ type, statusCode: type === "rateLimited" ? 429 : 500 }),
				},
			});
			await expect(pipeline.process(queueItem("https://example.com/"))).resolves.toEqual({
				outcome: "failure",
				redirectUrl: null,
				responseMs: expect.any(Number),
				statusCode: type === "rateLimited" ? 429 : 500,
				reason: expect.any(String),
				effectiveUrl: expect.any(String),
				chargedDomain: "example.com",
			});
			expect(tryScheduleRetry).toHaveBeenCalledTimes(1);
		}
	});

	test("owns retry fallback timing for rate limits without retry-after", async () => {
		const tryScheduleRetry = mock(() => true);
		const hosts = new HostSchedule(200);
		const log = mock(() => {});
		const item = queueItem("https://example.com/", { retries: 1 });
		const pipeline = createPipeline({
			options: {
				retryLimit: 2,
			},
			eventSink: { log },
			hosts,
			queue: {
				tryScheduleRetry,
			},
			fetchService: {
				fetch: async () => ({
					type: "rateLimited",
					statusCode: 429,
				}),
			},
		});

		await expect(pipeline.process(item)).resolves.toEqual({
			outcome: "rescheduled",
		});
		expect(tryScheduleRetry).toHaveBeenCalledWith(item, 2000, null);
		// The host is slowed down as much, but it did not ask to be left alone.
		expect(hosts.getDelay("example.com")).toBe(2000);
		expect(hosts.closedUntil("example.com")).toBe(0);
		expect(log).toHaveBeenCalledWith(`[Crawler] Rate limited: ${item.url} — retrying in 2s`);
	});

	test("waits for timed-out attempt cleanup before handing work to the retry owner", async () => {
		const tryScheduleRetry = mock(() => true);
		let attemptSignal: AbortSignal | undefined;
		const log = mock(() => {});
		const attemptAborted = Promise.withResolvers<void>();
		const releaseCleanup = Promise.withResolvers<void>();
		const item = queueItem("https://example.com/stalled", { retries: 1 });
		const pipeline = createPipeline({
			options: {
				retryLimit: 2,
			},
			queue: { tryScheduleRetry },
			fetchService: {
				fetch: async (_url: string, signal: AbortSignal) => {
					attemptSignal = signal;
					await new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => resolve(), { once: true });
					});
					attemptAborted.resolve();
					await releaseCleanup.promise;
					signal.throwIfAborted();
					throw new Error("unreachable");
				},
			},
			itemTimeoutMs: 5,
			eventSink: { log },
		});

		const processing = pipeline.process(item);
		await attemptAborted.promise;
		expect(tryScheduleRetry).not.toHaveBeenCalled();
		releaseCleanup.resolve();
		await expect(processing).resolves.toEqual({ outcome: "rescheduled" });
		expect(attemptSignal?.aborted).toBe(true);
		expect(log).toHaveBeenCalledWith(`[Crawler] Processing timeout: ${item.url} — retrying in 2s`);
		expect(tryScheduleRetry).toHaveBeenCalledWith(item, 2000, null);
	});

	test("classifies redirected links against the effective document while preserving requested identity", async () => {
		const enqueueNormalized = mock(() => true);
		const pipeline = createPipeline({
			options: {
				followExternalLinks: true,
			},
			queue: {
				enqueueNormalized,
			},
			fetchService: {
				fetch: async (
					_url: string,
					signal: AbortSignal | undefined,
					navigation: DocumentNavigation,
				) => {
					await navigation.authorize("https://example.com/start", signal);
					navigation.onRedirect("https://final.example/docs/index.html");
					await navigation.authorize("https://final.example/docs/index.html", signal);
					return {
						type: "success",
						content: '<html><main>Redirected article</main><a href="child">child</a></html>',
						effectiveUrl: "https://final.example/docs/index.html",
						statusCode: 200,
						contentType: "text/html",
						contentLength: 2000,
						xRobotsTag: null,
					};
				},
			},
		});

		const result = await pipeline.process(queueItem("https://example.com/start"));

		expect(enqueueNormalized).toHaveBeenCalledWith(
			expect.objectContaining({ url: "https://final.example/docs/child" }),
		);
		if (result.outcome !== "success") throw new Error("Expected a page");
		expect(result.eventPayload.url).toBe("https://example.com/start");
		expect(result.page.effectiveUrl).toBe("https://final.example/docs/index.html");
		expect(result.redirectUrl).toBe("https://final.example/docs/index.html");
		expect(result).toMatchObject({
			chargedDomain: "final.example",
		});
	});

	test("a page that may not leave its document is still saved", async () => {
		const refusals: unknown[] = [];
		const pipeline = createPipeline({
			fetchService: {
				fetch: async (
					_url: string,
					signal: AbortSignal | undefined,
					navigation: DocumentNavigation,
				) => {
					await navigation.authorize("https://example.com/start", signal);
					try {
						await navigation.authorizeLeaving("https://other.example/", signal);
					} catch (error) {
						refusals.push(error);
					}
					signal?.throwIfAborted();
					return {
						type: "success",
						content: `<html><main>${"An article that stays. ".repeat(20)}</main></html>`,
						effectiveUrl: "https://example.com/start",
						statusCode: 200,
						contentType: "text/html",
						contentLength: 2000,
						xRobotsTag: null,
					};
				},
			},
		});
		const result = await pipeline.process(queueItem("https://example.com/start"));

		expect(refusals).toEqual([expect.any(OutboundPolicyError)]);
		expect(result).toMatchObject({
			outcome: "success",
			redirectUrl: null,
			chargedDomain: "example.com",
		});
	});

	test("serializes redirects that converge on one destination delay lane", async () => {
		const reserveTimes: number[] = [];
		const options = createCrawlOptionsFixture({ followExternalLinks: true });
		const state = new CrawlState(options);
		const hosts = new HostSchedule(options.crawlDelay, {
			onChanged: (record) => {
				if (record.delayKey === "shared.example") reserveTimes.push(record.nextAllowedAt);
			},
		});
		const sources = ["one", "two"].map((source) => queueItem(`https://${source}.example/`));
		for (const item of sources) state.recordAdmission(item.url, item.domain);
		const pipeline = new PagePipeline({
			options,
			state,
			hosts,
			logger: silentLogger,
			queue: defaultQueue,
			robotsService: defaultRobots,
			eventSink: { log: () => {} },
			fetchService: {
				fetch: async (url, signal, navigation) => {
					if (!navigation) throw new Error("destination authorizer missing");
					await navigation.authorize(url, signal);
					await navigation.authorize("https://shared.example/final", signal);
					return { type: "unsupported", statusCode: 200, contentType: "application/zip" };
				},
			},
		});

		await Promise.all(sources.map((item) => pipeline.process(item)));

		expect(reserveTimes).toHaveLength(2);
		expect((reserveTimes[1] ?? 0) - (reserveTimes[0] ?? 0)).toBeGreaterThanOrEqual(
			options.crawlDelay,
		);
	});

	const reopensAt = Date.now() + 30_000;
	test.each([
		["far back in line", { type: "wait", waitMs: 120_000 }, undefined],
		["at a host that is closed for a while", { type: "closed", until: reopensAt }, reopensAt],
	] as const)(
		"a page %s that sent nothing yet frees its job without using a retry",
		async (_, departure, availableAt) => {
			const item = queueItem("https://slow.example/");
			const postpone = mock<PagePipelineQueue["postpone"]>(() => {});
			const tryScheduleRetry = mock(() => true);
			const pipeline = createPipeline({
				hosts: new HostSchedule(60_000),
				queue: { postpone, tryScheduleRetry },
				state: { tryDispatch: () => departure },
				fetchService: {
					fetch: async (url, signal, navigation) => {
						await Promise.allSettled([navigation?.authorize(url, signal)]);
						// The transport can be busy with other parts of the page, so it is told as well.
						signal?.throwIfAborted();
						throw new Error("The attempt went on");
					},
				},
			});
			expect(await pipeline.process(item)).toEqual({ outcome: "rescheduled" });
			expect(postpone.mock.calls).toEqual([[item, availableAt]]);
			expect(tryScheduleRetry).not.toHaveBeenCalled();
		},
	);

	test("discovers links in navigation-only shells without saving an empty article", async () => {
		const enqueueNormalized = mock(() => true);
		const pipeline = createPipeline({
			queue: { enqueueNormalized },
			fetchService: {
				fetch: async () => ({
					type: "success",
					content: `<html><body><nav><a href="/shell-link">link</a></nav><script>${"x".repeat(2000)}</script></body></html>`,
					effectiveUrl: "https://example.com/shell",
					statusCode: 200,
					contentType: "text/html",
					contentLength: 2100,
					xRobotsTag: null,
				}),
			},
		});

		const result = await pipeline.process(queueItem("https://example.com/shell"));

		expect(result).toMatchObject({
			outcome: "skip",
			discoveredLinkCount: 1,
			reason: "Links only, no readable text",
		});
		expect(enqueueNormalized).toHaveBeenCalledWith(
			expect.objectContaining({
				url: "https://example.com/shell-link",
				depth: 1,
				parentUrl: "https://example.com/shell",
			}),
		);
		expect(result).not.toHaveProperty("page");
	});

	test("consumes structured processor errors as terminal failure", async () => {
		const releasePdfWork = mock(() => undefined);
		const pipeline = createPipeline({
			fetchService: {
				fetch: async () => ({
					type: "success",
					content: Buffer.from("not a pdf"),
					effectiveUrl: "https://example.com/broken.pdf",
					statusCode: 200,
					contentType: "application/pdf",
					contentLength: 1000,
					xRobotsTag: null,
					releasePdfWork,
				}),
			},
		});

		const result = await pipeline.process(queueItem("https://example.com/broken.pdf"));

		expect(result).toMatchObject({
			outcome: "failure",
			chargedDomain: "example.com",
			reason: "Content processing failed",
		});
		expect(result).not.toHaveProperty("page");
		expect(releasePdfWork).toHaveBeenCalledTimes(1);
	});

	test("releases PDF work when cancellation wins immediately after fetch", async () => {
		const controller = new AbortController();
		const releasePdfWork = mock(() => undefined);
		const pipeline = createPipeline({
			fetchService: {
				fetch: async () => {
					controller.abort(new Error("cancelled after PDF fetch"));
					return {
						type: "success",
						content: Buffer.from("unused"),
						effectiveUrl: "https://example.com/file.pdf",
						statusCode: 200,
						contentType: "application/pdf",
						contentLength: 6,
						xRobotsTag: null,
						releasePdfWork,
					};
				},
			},
		});

		await expect(
			pipeline.process(queueItem("https://example.com/file.pdf"), controller.signal),
		).rejects.toThrow("cancelled after PDF fetch");
		await Promise.resolve();
		expect(releasePdfWork).toHaveBeenCalledTimes(1);
	});
});
