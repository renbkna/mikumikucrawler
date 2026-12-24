import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import { Check } from "typebox/value";
import { buildCrawlExportPath, isServerOwnedPath } from "../contracts/api";
import {
	type CrawlSummary,
	createEmptyCrawlCounters,
	isActiveCrawlStatus,
	isResumableCrawlStatus,
	isTerminalCrawlStatus,
} from "../contracts/crawl";
import { CSV_EXPORT_PAGE_FIELDS, ExportPageRowSchema } from "../contracts/export";
import {
	CrawlIdParamsSchema,
	CrawlListResponseSchema,
	CrawlPagesResponseSchema,
	CreateCrawlBodySchema,
	ExportQuerySchema,
	StopCrawlBodySchema,
} from "../contracts/schemas";
import { SearchResponseSchema } from "../contracts/search";
import {
	isCrawlEventEnvelope,
	isCrawlOptions,
	isCrawlRecoverySnapshot,
	isCrawlSummary,
	isSearchResponse,
} from "../contracts/validation";
import { resolveBackendPort } from "../deploymentDefaults";

test("the SPA leaves server routes and their descendants alone, without matching lookalikes", () => {
	for (const prefix of ["/api", "/health", "/openapi"]) {
		expect(isServerOwnedPath(prefix)).toBe(true);
		expect(isServerOwnedPath(`${prefix}/nested`)).toBe(true);
		expect(isServerOwnedPath(`${prefix}-guide`)).toBe(false);
		expect(isServerOwnedPath(`/docs${prefix}/`)).toBe(false);
	}
});

test("backend port defaults only for omitted values and accepts both boundaries", () => {
	expect(resolveBackendPort(undefined)).toBe(3000);
	expect(resolveBackendPort("")).toBe(3000);
	expect(resolveBackendPort(" 1 ")).toBe(1);
	expect(resolveBackendPort("65535")).toBe(65535);
	for (const port of ["0", "65536", "1.5", "  "])
		expect(() => resolveBackendPort(port)).toThrow(/PORT/);
});

test("export uses encoded crawl paths, JSON by default and CSV without content", () => {
	expect(buildCrawlExportPath("run/a")).toBe("/api/crawls/run%2Fa/export?format=json");
	expect(buildCrawlExportPath("run/a", "csv")).toBe("/api/crawls/run%2Fa/export?format=csv");
	expect(Check(ExportQuerySchema, { format: "other" })).toBe(false);
	const row = {
		id: 1,
		url: "https://example.com/",
		domain: "example.com",
		title: null,
		description: null,
		contentType: "text/html",
		content: "Saved",
		crawledAt: "2026-03-21T12:00:00Z",
	};
	expect(Check(ExportPageRowSchema, row)).toBe(true);
	expect(Check(ExportPageRowSchema, { ...row, extra: 1 })).toBe(false);
	expect(CSV_EXPORT_PAGE_FIELDS).toEqual([
		"id",
		"url",
		"title",
		"description",
		"contentType",
		"domain",
		"crawledAt",
	]);
});

const target = "https://example.com/";
const options = {
	target,
	followExternalLinks: false,
	crawlDepth: 1,
	crawlDelay: 200,
	maxPages: 200,
	maxPagesPerDomain: 0,
	maxConcurrentRequests: 1,
	retryLimit: 0,
	dynamic: false,
	respectRobots: true,
	contentOnly: false,
	countMedia: false,
};
const id = "166ea0f8-570c-4a71-8d7d-39b09734e99b";
const now = "2026-03-21T12:00:00Z";
const crawl: CrawlSummary = {
	id,
	target,
	options,
	status: "starting",
	resumable: false,
	eventSequence: 0,
	createdAt: now,
	startedAt: now,
	updatedAt: now,
	completedAt: null,
	stopReason: null,
	counters: createEmptyCrawlCounters(),
};

test("a create requires a UUID v4 and bounded integer options, and a stop requires a known mode", () => {
	expect(Check(CreateCrawlBodySchema, { id, options })).toBe(true);
	for (const invalid of [
		"",
		id.toUpperCase(),
		id.replace("-4a71", "-1a71"),
		id.replace("-8d7d", "-4d7d"),
	]) {
		expect(Check(CreateCrawlBodySchema, { id: invalid, options })).toBe(false);
	}
	for (const patch of [
		{ target: "" },
		{ target: "x".repeat(2001) },
		{ crawlDepth: 0 },
		{ crawlDelay: 199 },
		{ maxPages: 201 },
		{ maxPagesPerDomain: -1 },
		{ maxConcurrentRequests: 11 },
		{ retryLimit: 1.5 },
	]) {
		expect(isCrawlOptions({ ...options, ...patch })).toBe(false);
	}
	expect(Check(CrawlIdParamsSchema, {})).toBe(false);
	expect(Check(StopCrawlBodySchema, { mode: "stop" })).toBe(false);
	expect(Check(StopCrawlBodySchema, {})).toBe(true);
});

test("new runs start with zero counters and exactly one lifecycle category per status", () => {
	expect(createEmptyCrawlCounters()).toEqual({
		pagesScanned: 0,
		successCount: 0,
		failureCount: 0,
		skippedCount: 0,
		linksFound: 0,
		mediaFiles: 0,
		totalDataKb: 0,
	});
	for (const [category, statuses] of [
		["active", ["pending", "starting", "running", "pausing", "stopping"]],
		["resumable", ["paused", "interrupted"]],
		["terminal", ["completed", "failed", "stopped"]],
	] as const) {
		for (const status of statuses) {
			expect(isActiveCrawlStatus(status), status).toBe(category === "active");
			expect(isResumableCrawlStatus(status), status).toBe(category === "resumable");
			expect(isTerminalCrawlStatus(status), status).toBe(category === "terminal");
		}
	}
});

test("recovery requires valid timestamps, a nonnegative sequence and a coherent summary", () => {
	expect(isCrawlSummary(crawl)).toBe(true);
	expect(Check(CrawlListResponseSchema, { crawls: [{}] })).toBe(false);
	for (const patch of [
		{ createdAt: "bad" },
		{ startedAt: "bad" },
		{ updatedAt: "bad" },
		{ completedAt: "bad" },
		{ eventSequence: -1 },
		{ eventSequence: 0.1 },
		{ target: "https://stale.example/" },
	]) {
		expect(isCrawlSummary({ ...crawl, ...patch })).toBe(false);
		expect(
			isCrawlRecoverySnapshot({
				crawl: { ...crawl, ...patch },
				pageCount: 0,
				results: [],
				pages: [],
				dynamicRendering: true,
			}),
		).toBe(false);
	}
});

const page = { id: 1, url: target, domain: "example.com", details: {} };
const result = {
	url: target,
	parentUrl: null,
	effectiveUrl: target,
	redirectUrl: null,
	statusCode: 200,
	responseMs: 8,
	linksFound: 1,
	retries: 0,
	reason: null,
	depth: 0,
	outcome: "success",
};

const recoverySnapshot = {
	crawl: {
		...crawl,
		status: "running",
		eventSequence: 2,
		counters: { ...crawl.counters, pagesScanned: 1, successCount: 1 },
	},
	pageCount: 1,
	pages: [page],
	results: [result],
	dynamicRendering: true,
};

test("recovery preserves complete page projections and rejects impossible counts or outcomes", () => {
	const snapshot = recoverySnapshot;
	expect(isCrawlRecoverySnapshot(snapshot)).toBe(true);
	expect(isCrawlRecoverySnapshot({ ...snapshot, pageCount: 0 })).toBe(false);
	for (const patch of [
		{ url: "" },
		{ statusCode: 99 },
		{ statusCode: 600 },
		{ responseMs: -1 },
		{ outcome: "other" },
	]) {
		expect(isCrawlRecoverySnapshot({ ...snapshot, results: [{ ...result, ...patch }] })).toBe(
			false,
		);
	}
	for (const field of ["title", "description"]) {
		for (const n of [512, 513])
			expect(
				isCrawlRecoverySnapshot({ ...snapshot, pages: [{ ...page, [field]: "😀".repeat(n) }] }),
			).toBe(n === 512);
	}
	const pages = Array.from({ length: 201 }, (_, i) => ({
		...page,
		id: i + 1,
		url: `${target}${i}`,
	}));
	expect(Check(CrawlPagesResponseSchema, { pages, count: 201 })).toBe(false);
	expect(isCrawlRecoverySnapshot({ ...snapshot, pageCount: 201, pages })).toBe(false);
	expect(
		isCrawlRecoverySnapshot({ ...snapshot, results: pages.map(({ url }) => ({ ...result, url })) }),
	).toBe(false);
});

// The live demo and its API are deployed apart, so a new frontend meets an older API for a while.
test("a snapshot and a page event of a 2.0.0 API are read", () => {
	const { dynamicRendering, ...snapshot } = recoverySnapshot;
	expect(dynamicRendering).toBe(true);
	expect(isCrawlRecoverySnapshot(snapshot)).toBe(true);
	expect(
		isCrawlEventEnvelope({
			type: "crawl.page",
			crawlId: "live",
			sequence: 1,
			timestamp: new Date(0).toISOString(),
			payload: { ...page, pageCount: 1, parentUrl: target },
		}),
	).toBe(true);
});

test("live page data cannot carry original source or exceed the compact metadata limits", () => {
	const live = {
		id: 1,
		pageCount: 1,
		url: target,
		details: { language: "English", wordCount: 60, readingTime: 1 },
	};
	const isPageEvent = (payload: object) =>
		isCrawlEventEnvelope({
			type: "crawl.page",
			crawlId: "live",
			sequence: 1,
			timestamp: new Date(0).toISOString(),
			payload,
		});
	expect(isPageEvent(live)).toBe(true);
	for (const patch of [
		{ content: "source" },
		{ title: "x".repeat(2049) },
		{ description: "x".repeat(2049) },
		{ parentUrl: "x".repeat(2001) },
	]) {
		expect(isPageEvent({ ...live, ...patch })).toBe(false);
	}
});

test("search can report more than 100 matches but returns only bounded result cards", () => {
	const hit = {
		id: 1,
		url: target,
		domain: "example.com",
		title: "heading",
		description: "description",
		snippet: "needle",
	};
	const response = { crawlId: id, query: "needle", count: 101, results: [hit] };
	expect(isSearchResponse(response)).toBe(true);
	for (const patch of [
		{ query: "" },
		{ query: "x".repeat(257) },
		{ count: 1.5 },
		{ results: Array.from({ length: 101 }, (_, i) => ({ ...hit, id: i + 1 })) },
	]) {
		expect(isSearchResponse({ ...response, ...patch })).toBe(false);
	}
	for (const field of ["title", "description", "snippet"]) {
		for (const n of [512, 513])
			expect(
				isSearchResponse({ ...response, results: [{ ...hit, [field]: "😀".repeat(n) }] }),
			).toBe(n === 512);
	}
});

test("HTTP response validation counts SQLite projections in Unicode code points", async () => {
	const title = "😀".repeat(512);
	const response = {
		crawlId: id,
		query: "needle",
		count: 1,
		results: [
			{ id: 1, url: target, title, description: title, domain: "example.com", snippet: title },
		],
	};
	const app = new Elysia({ normalize: false }).get(
		"/search",
		{ response: { 200: SearchResponseSchema } },
		() => response,
	);
	const received = await app.handle(new Request("http://localhost/search"));
	expect(received.status).toBe(200);
	expect(await received.json()).toEqual(response);
});
