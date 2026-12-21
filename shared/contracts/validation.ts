import type { Static, TSchema } from "typebox";
import { Check } from "typebox/value";
import type {
	CrawlCounters,
	CrawlOptions,
	CrawlRecoverySnapshot,
	CrawlSummary,
	ResumableCrawlListResponse,
} from "./crawl.js";
import type { CrawlEventEnvelope } from "./events.js";
import { type DeleteCrawlResponse, DeleteCrawlResponseSchema } from "./http.js";
import type { CrawlPageData, CrawlPageDetails, PageContentResponse } from "./pageData.js";
import {
	CrawlCountersSchema,
	CrawlEventEnvelopeSchema,
	CrawlOptionsSchema,
	CrawlPageDataSchema,
	CrawlPageDetailsSchema,
	CrawlRecoverySnapshotSchema,
	CrawlSummarySchema,
	PageContentResponseSchema,
	ResumableCrawlListResponseSchema,
} from "./schemas.js";
import { type SearchResponse, SearchResponseSchema } from "./search.js";

function check<T extends TSchema>(schema: T, value: unknown): value is Static<T> {
	return Check(schema, value);
}

export function isCrawlOptions(value: unknown): value is CrawlOptions {
	return check(CrawlOptionsSchema, value);
}

export function hasValidCrawlCounterIdentity(counters: CrawlCounters): boolean {
	return (
		counters.pagesScanned === counters.successCount + counters.failureCount + counters.skippedCount
	);
}

export function isCrawlCounters(value: unknown): value is CrawlCounters {
	return check(CrawlCountersSchema, value) && hasValidCrawlCounterIdentity(value);
}

function hasValidCrawlSummarySemantics(summary: CrawlSummary): boolean {
	return (
		hasValidCrawlCounterIdentity(summary.counters) && summary.target === summary.options.target
	);
}

export function isCrawlSummary(value: unknown): value is CrawlSummary {
	return check(CrawlSummarySchema, value) && hasValidCrawlSummarySemantics(value);
}

export function isResumableCrawlListResponse(value: unknown): value is ResumableCrawlListResponse {
	return (
		check(ResumableCrawlListResponseSchema, value) &&
		value.crawls.every(hasValidCrawlSummarySemantics)
	);
}

export function isDeleteCrawlResponse(value: unknown): value is DeleteCrawlResponse {
	return check(DeleteCrawlResponseSchema, value);
}

export function isPageContentResponse(value: unknown): value is PageContentResponse {
	return check(PageContentResponseSchema, value);
}

export function isCrawlPageData(value: unknown): value is CrawlPageData {
	return check(CrawlPageDataSchema, value);
}

export function isCrawlPageDetails(value: unknown): value is CrawlPageDetails {
	return check(CrawlPageDetailsSchema, value);
}

export function isCrawlRecoverySnapshot(value: unknown): value is CrawlRecoverySnapshot {
	return (
		check(CrawlRecoverySnapshotSchema, value) &&
		hasValidCrawlSummarySemantics(value.crawl) &&
		value.pageCount >= value.pages.length
	);
}

export function isSearchResponse(value: unknown): value is SearchResponse {
	return check(SearchResponseSchema, value) && value.count >= value.results.length;
}

export function isCrawlEventEnvelope(value: unknown): value is CrawlEventEnvelope {
	if (!check(CrawlEventEnvelopeSchema, value)) {
		return false;
	}

	// Open payloads such as crawl.log can have extra fields. Only the event
	// kind establishes whether counters were validated by the schema.
	if (value.type === "crawl.log" || value.type === "crawl.started" || value.type === "crawl.page")
		return true;
	return hasValidCrawlCounterIdentity(value.payload.counters);
}

export function parseCrawlEventEnvelope(raw: string): CrawlEventEnvelope | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}

	return isCrawlEventEnvelope(parsed) ? parsed : null;
}
