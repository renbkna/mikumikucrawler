import { describe, expect, expectTypeOf, test } from "bun:test";
import {
	type CrawlPageData,
	isCrawlPageDetails,
	PAGE_TEXT_LIMITS,
	parseCrawlEventEnvelope,
} from "../../../../shared/contracts/index.js";
import { MAX_URL_LENGTH } from "../../../../shared/url.js";
import { SITE } from "../../../__tests__/crawlFixture.js";
import { queueItem } from "../../../__tests__/runtimeFixture.js";
import { analyzeContent } from "../../../processors/analysisUtils.js";
import type { ProcessedContent } from "../../../types.js";
import type { CompletedPageData } from "../completion.js";
import type { FetchResult } from "../FetchService.js";
import { buildPageResult } from "../PageResultBuilder.js";

const options = { contentOnly: false };
const item = queueItem("https://example.com/post");

const fetchResult: Extract<FetchResult, { type: "success" }> = {
	type: "success",
	content: "<main>Body</main>",
	effectiveUrl: item.url,
	statusCode: 200,
	contentType: "text/html",
	contentLength: 4096,
	xRobotsTag: null,
};

function processed(overrides: Partial<ProcessedContent> = {}): ProcessedContent {
	return {
		mainContent: "Processed body",
		metadata: { title: "Metadata title", description: "Metadata description" },
		analysis: { wordCount: 2, readingTime: 1, language: "en" },
		mediaCount: 1,
		links: [],
		...overrides,
	};
}

describe("page result projection", () => {
	test("binary input retains extracted text and discovery provenance without inventing metadata", () => {
		const parentUrl = "https://example.com/start";
		const result = buildPageResult(
			options,
			{ ...item, parentUrl },
			{ ...fetchResult, contentType: "application/pdf", content: Buffer.from("%PDF") },
			processed({ metadata: {} }),
		);
		expect(result.pageData).toMatchObject({
			content: null,
			mainContent: "Processed body",
			title: "",
			description: "",
		});
		expect(result.eventPayload).toMatchObject({ parentUrl, title: "", description: "" });
	});

	const longest = (text: string) => `${SITE}/${text.repeat(2000)}`.slice(0, MAX_URL_LENGTH);
	test.each([
		["nothing", "", "", ""],
		["more ASCII than fits", "x".repeat(5000), "x".repeat(5000), "word ".repeat(5000)],
		["quotes and control characters", '"\u0001\n'.repeat(2000), "\0", '"\u0001 '.repeat(500)],
		["characters of four bytes", "😀".repeat(3000), "𠮷".repeat(3000), "𠮷".repeat(3000)],
		["halves of characters", "\ud83d".repeat(3000), "\ude00".repeat(3000), "\ud83d ".repeat(500)],
	])("a client accepts and storage can return a page with %s", (_, title, description, text) => {
		const { eventPayload } = buildPageResult(
			options,
			{ ...item, url: longest("u"), parentUrl: longest("p") },
			{ ...fetchResult, contentType: `text/html; charset=${"c".repeat(5000)}` },
			processed({ metadata: { title, description }, analysis: analyzeContent(text) }),
		);
		const event = {
			type: "crawl.page",
			crawlId: "crawl",
			sequence: 1,
			timestamp: new Date(0).toISOString(),
			payload: { ...eventPayload, id: 1, pageCount: 1 },
		};
		expect<unknown>(parseCrawlEventEnvelope(JSON.stringify(event))).toEqual(event);
		expect(isCrawlPageDetails(eventPayload.details)).toBe(true);
	});

	test.each([
		[{ contentOnly: true }, null, 1],
		[{ contentOnly: false }, "<main>Body</main>", 1],
	] as const)("applies storage options %o", (override, expectedContent, expectedMedia) => {
		const result = buildPageResult({ ...options, ...override }, item, fetchResult, processed());
		expect(result.pageData.content).toBe(expectedContent);
		expect(result.pageData.mediaCount).toBe(expectedMedia);
	});

	test("publishes the bounded consumer-backed page projection", () => {
		const result = buildPageResult(
			options,
			item,
			fetchResult,
			processed({
				analysis: { wordCount: 2, readingTime: 1, language: "x".repeat(100) },
			}),
		);

		expect(result.eventPayload).toMatchObject({
			url: item.url,
			title: "Metadata title",
			description: "Metadata description",
			details: { wordCount: 2, readingTime: 1 },
		});
		expect(
			new TextEncoder().encode(result.eventPayload.details.language ?? "").byteLength,
		).toBeLessThanOrEqual(PAGE_TEXT_LIMITS.languageBytes);
		expectTypeOf(result.eventPayload).toEqualTypeOf<CrawlPageData>();
		expectTypeOf(result.pageData).toEqualTypeOf<CompletedPageData>();
		expect(result.eventPayload).not.toHaveProperty("id");
		expect(result.pageData).not.toHaveProperty("crawlId");
	});

	test("preserves page-level nofollow for link admission", () => {
		const result = buildPageResult(
			options,
			item,
			fetchResult,
			processed({
				metadata: { robots: "nofollow" },
				links: [{ url: "https://example.com/blocked", nofollow: false }],
			}),
		);

		expect(result.robotsDirectives.nofollow).toBe(true);
		expect(result.pageData.discoveredLinkCount).toBe(1);
	});
});
