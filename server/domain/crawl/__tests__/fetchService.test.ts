import { expect, mock, test, vi } from "bun:test";
import {
	htmlDocumentResponse,
	successfulHtmlHttpClient,
} from "../../../__tests__/runtimeFixture.js";
import { config } from "../../../config/env.js";
import { type HttpClient, OutboundPolicyError } from "../../../outbound/HttpClient.js";
import type { DynamicRenderAttempt } from "../rendering/contracts.js";
import { answering, fetchPage, rendering } from "./fetchFixture.js";

const url = "https://example.com/";
const STATIC: DynamicRenderAttempt = { type: "staticFallback", reason: "renderer-unavailable" };

test("static fetches ask the navigation owner about every request", async () => {
	const events: string[] = [];
	const next = "https://example.com/next";
	const result = await fetchPage(
		{
			onAcquisition: (mode, requested) => events.push(`${mode} ${requested}`),
			httpClient: {
				fetch: async (request) => {
					for (const hop of [url, next]) await request.authorize?.(hop, request.signal);
					return new Response("unexpected");
				},
			},
		},
		{
			navigation: {
				authorize: (destination) => {
					events.push(`permission ${destination}`);
					if (destination === url) return;
					throw new OutboundPolicyError("destination denied");
				},
			},
		},
	);
	expect(result).toEqual({ type: "blocked", statusCode: 0, reason: "destination denied" });
	expect(events).toEqual([`HTTP ${url}`, `permission ${url}`, `permission ${next}`]);
});

test.each([
	["was refused a browser", url, async () => STATIC],
	[
		"broke off after its headers",
		url,
		async (
			_url: string,
			_navigation: unknown,
			_signal: unknown,
			onStatus?: (n: number) => void,
		) => {
			onStatus?.(200);
			throw new Error("render failed after headers");
		},
	],
	[
		"ended elsewhere",
		"https://example.com/landing",
		async () =>
			({
				type: "staticFallback",
				reason: "content-unavailable",
				targetUrl: "https://example.com/landing",
			}) as const,
	],
])(
	"the static request after a render that %s waits for its own turn",
	async (_, target, render) => {
		const events: string[] = [];
		const result = await fetchPage(
			{
				...rendering(render),
				onAcquisition: (mode, requested) => events.push(`${mode} ${requested}`),
				httpClient: {
					fetch: async (request) => {
						await request.authorize?.(request.url, request.signal);
						events.push(`request ${request.url}`);
						return htmlDocumentResponse("<main>Static fallback</main>");
					},
				},
			},
			{
				navigation: {
					authorize: async (destination) => {
						await Promise.resolve();
						events.push(`permission ${destination}`);
					},
				},
			},
		);
		expect(result).toMatchObject({
			type: "success",
			document: { kind: "html", source: "<main>Static fallback</main>" },
		});
		expect(events).toEqual([
			`Browser ${url}`,
			`HTTP ${target}`,
			`permission ${target}`,
			`request ${target}`,
		]);
	},
);

test.each([
	[
		{ type: "consentBlocked", message: "Consent wall could not be bypassed", statusCode: 403 },
		{ type: "blocked", statusCode: 403, reason: "Consent wall could not be bypassed" },
	],
	[
		{ type: "transportFailure", message: "connection reset" },
		{ type: "transientFailure", statusCode: 0 },
	],
	[
		{ type: "policyBlocked", message: "destination denied" },
		{ type: "blocked", statusCode: 0, reason: "destination denied" },
	],
	[
		{ type: "tooLarge", statusCode: 200 },
		{ type: "blocked", statusCode: 200, reason: `Response too large for ${url}` },
	],
	[
		{ type: "unsupported", statusCode: 200, contentType: "application/octet-stream" },
		{ type: "unsupported", statusCode: 200, contentType: "application/octet-stream" },
	],
] as const)(
	"a page that the browser settles as %o is not requested again",
	async (attempt, result) => {
		expect(await fetchPage(rendering(attempt))).toEqual(result);
	},
);

test("uses the configured crawler user-agent for static fetches", async () => {
	const fetch = mock<HttpClient["fetch"]>(successfulHtmlHttpClient.fetch);
	await fetchPage({ httpClient: { fetch } });
	expect(fetch.mock.calls[0]?.[0].headers?.["User-Agent"]).toBe(config.userAgent);
});

test("classifies thrown static fetches as retryable transient failures", async () => {
	const failing = answering(() => {
		throw new Error("socket reset");
	});
	expect(await fetchPage(failing)).toEqual({ type: "transientFailure", statusCode: 0 });
});

test("carries the effective URL from static and dynamic acquisition", async () => {
	const staticResponse = htmlDocumentResponse("<main>redirected</main>");
	Object.defineProperty(staticResponse, "url", { value: "https://final.example/docs/" });
	expect(await fetchPage(answering(() => staticResponse))).toMatchObject({
		type: "success",
		effectiveUrl: "https://final.example/docs/",
	});
	const result = {
		content: "<main>dynamic</main>",
		effectiveUrl: "https://dynamic.example/final/",
		statusCode: 200,
		contentType: "text/html",
		xRobotsTag: null,
		retryAfter: null,
	};
	expect(await fetchPage(rendering({ type: "success", result }))).toMatchObject({
		type: "success",
		effectiveUrl: "https://dynamic.example/final/",
	});
});

test.each([
	["for the queued page", true, null, true],
	["for no page of a public crawl", false, null, false],
	["for nothing where the browser ended up instead", true, "http://localhost:3000/admin", false],
])("localhost is granted %s", async (_, allowLocalhost, targetUrl, granted) => {
	const queued = "http://localhost:3000/";
	const grants: unknown[] = [];
	const parts = targetUrl
		? rendering({ type: "staticFallback", reason: "content-unavailable", targetUrl })
		: {};
	const httpClient: HttpClient = {
		fetch: async ({ url, allowLocalhostOnInitialRequest }) => {
			grants.push([url, allowLocalhostOnInitialRequest]);
			return htmlDocumentResponse("<main>local</main>");
		},
	};
	await fetchPage({ ...parts, httpClient }, { url: queued, navigation: { allowLocalhost } });
	expect(grants).toEqual([[targetUrl ?? queued, granted]]);
});

test("hostname scheduling waits do not consume the document deadline", async () => {
	const result = await fetchPage(
		{
			deadlines: { renderMs: 30, documentMs: 30 },
			httpClient: {
				fetch: async (request) => {
					if (!request.authorize) throw new Error("Missing authorization");
					await request.authorize(request.url, request.signal);
					request.signal?.throwIfAborted();
					return new Response("{}", { headers: { "content-type": "application/json" } });
				},
			},
		},
		{ navigation: { authorize: () => Bun.sleep(70) } },
	);
	expect(result).toMatchObject({ type: "success" });
});

test.serial("rendering and static fallback have independent acquisition deadlines", async () => {
	vi.useFakeTimers();
	try {
		const acquire = (renderMs: number, fetchMs: number) =>
			fetchPage({
				...rendering(async (_url, _navigation, signal) => {
					vi.advanceTimersByTime(renderMs);
					signal?.throwIfAborted();
					return STATIC;
				}),
				deadlines: { renderMs: 20, documentMs: 20 },
				httpClient: {
					fetch: async (request) => {
						vi.advanceTimersByTime(fetchMs);
						request.signal?.throwIfAborted();
						return successfulHtmlHttpClient.fetch(request);
					},
				},
			});
		const timedOut = { type: "transientFailure", statusCode: 0 } as const;
		expect(await acquire(20, 0)).toEqual(timedOut);
		expect(await acquire(19, 19)).toMatchObject({ type: "success" });
		expect(await acquire(19, 20)).toEqual(timedOut);
	} finally {
		vi.useRealTimers();
	}
});

test.serial(
	"a render or a body that comes too late keeps its status and is not requested again",
	async () => {
		vi.useFakeTimers();
		try {
			const lateRender = rendering(async (_url, _navigation, _signal, onStatus) => {
				onStatus?.(206);
				vi.advanceTimersByTime(48000);
				return STATIC;
			});
			expect(await fetchPage(lateRender)).toEqual({ type: "transientFailure", statusCode: 206 });

			const cancel = mock(() => {});
			const lateBody = answering(() => {
				vi.advanceTimersByTime(10000);
				return new Response(new ReadableStream({ cancel }), { status: 404 });
			});
			expect(await fetchPage(lateBody)).toEqual({ type: "transientFailure", statusCode: 404 });
			expect(cancel).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	},
);

test("a render timeout retains the last document status received before its body stalled", async () => {
	const stalled = rendering((_url, _navigation, signal, onStatus) => {
		if (!signal || !onStatus) throw new Error("Missing render lifetime or status observer");
		onStatus(206);
		return new Promise((_, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	});
	const deadlines = { renderMs: 20, documentMs: 100 };
	expect(await fetchPage({ ...stalled, deadlines })).toEqual({
		type: "transientFailure",
		statusCode: 206,
	});
});

test("the document deadline cancels a stalled response body", async () => {
	const cancel = mock(() => {});
	const stalled = answering(
		() =>
			new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel }), {
				headers: { "content-type": "text/html" },
			}),
	);
	const deadlines = { renderMs: 5, documentMs: 5 };
	expect(await fetchPage({ ...stalled, deadlines })).toEqual({
		type: "transientFailure",
		statusCode: 200,
	});
	expect(cancel).toHaveBeenCalledTimes(1);
});
