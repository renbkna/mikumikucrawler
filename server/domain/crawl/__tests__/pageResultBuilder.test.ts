import { describe, expect, expectTypeOf, test } from "bun:test";
import { type CrawlPageData, PAGE_TEXT_LIMITS } from "../../../../shared/contracts/index.js";
import { queueItem } from "../../../__tests__/runtimeFixture.js";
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
	title: "",
	description: "",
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
	test("invalid processed details cannot be published as a page", () => {
		const invalid = processed({ analysis: { language: "en", wordCount: -1, readingTime: 1 } });
		expect(() => buildPageResult(options, item, fetchResult, invalid)).toThrow(
			/page event projection/i,
		);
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
			{ ...fetchResult, title: "Fetched title" },
			processed({
				analysis: { wordCount: 2, readingTime: 1, language: "x".repeat(100) },
			}),
		);

		expect(result.eventPayload).toMatchObject({
			url: item.url,
			title: "Fetched title",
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
