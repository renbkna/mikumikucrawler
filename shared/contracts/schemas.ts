import * as t from "typebox/type";
import { CRAWL_OPTION_BOUNDS } from "../crawl.js";
import { MAX_URL_LENGTH } from "../url.js";
import { CRAWL_EXPORT_FORMAT_VALUES, DEFAULT_EXPORT_FORMAT } from "./api.js";
import {
	CrawlStatusValues,
	RESUMABLE_CRAWL_STATUS_VALUES,
	StopCrawlModeValues,
	TERMINAL_OUTCOME_VALUES,
} from "./crawl.js";
import { PAGE_TEXT_LIMITS } from "./pageData.js";

const nullableText = t.Union([t.String(), t.Null()]);
const nullableTimestamp = t.Union([t.String({ format: "date-time" }), t.Null()]);
const boundedInteger = (bounds: { min: number; max: number }) =>
	t.Number({ minimum: bounds.min, maximum: bounds.max, multipleOf: 1 });
const nonNegativeInteger = () => t.Number({ minimum: 0, multipleOf: 1 });

export const CrawlStatusSchema = t.Enum(CrawlStatusValues);

export const StopCrawlModeSchema = t.Enum(StopCrawlModeValues);

export const CrawlOptionsSchema = t.Object(
	{
		target: t.String({ minLength: 1, maxLength: MAX_URL_LENGTH }),
		followExternalLinks: t.Boolean(),
		crawlDepth: boundedInteger(CRAWL_OPTION_BOUNDS.crawlDepth),
		crawlDelay: boundedInteger(CRAWL_OPTION_BOUNDS.crawlDelay),
		maxPages: boundedInteger(CRAWL_OPTION_BOUNDS.maxPages),
		maxPagesPerDomain: boundedInteger(CRAWL_OPTION_BOUNDS.maxPagesPerDomain),
		maxConcurrentRequests: boundedInteger(CRAWL_OPTION_BOUNDS.maxConcurrentRequests),
		retryLimit: boundedInteger(CRAWL_OPTION_BOUNDS.retryLimit),
		dynamic: t.Boolean(),
		respectRobots: t.Boolean(),
		contentOnly: t.Boolean(),
		countMedia: t.Boolean(),
	},
	{ additionalProperties: false },
);

export const CrawlCountersSchema = t.Object({
	pagesScanned: nonNegativeInteger(),
	successCount: nonNegativeInteger(),
	failureCount: nonNegativeInteger(),
	skippedCount: nonNegativeInteger(),
	linksFound: nonNegativeInteger(),
	mediaFiles: nonNegativeInteger(),
	totalDataKb: t.Number({ minimum: 0 }),
});

export const CrawlSummarySchema = t.Object({
	id: t.String(),
	eventSequence: t.Integer({ minimum: 0 }),
	target: t.String(),
	status: CrawlStatusSchema,
	options: CrawlOptionsSchema,
	counters: CrawlCountersSchema,
	createdAt: t.String({ format: "date-time" }),
	startedAt: nullableTimestamp,
	updatedAt: t.String({ format: "date-time" }),
	completedAt: nullableTimestamp,
	stopReason: nullableText,
	resumable: t.Boolean(),
});

export const CrawlListResponseSchema = t.Object({
	crawls: t.Array(CrawlSummarySchema),
});

export const ResumableCrawlSummarySchema = t.Object({
	...CrawlSummarySchema.properties,
	status: t.Enum(RESUMABLE_CRAWL_STATUS_VALUES),
	resumable: t.Literal(true),
});

export const ResumableCrawlListResponseSchema = t.Object({
	crawls: t.Array(ResumableCrawlSummarySchema),
});

export const CreateCrawlResponseSchema = CrawlSummarySchema;
export const GetCrawlResponseSchema = CrawlSummarySchema;

export const ClientCrawlIdSchema = t.String({
	minLength: 36,
	maxLength: 36,
	pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
});

export const CreateCrawlBodySchema = t.Object({
	id: ClientCrawlIdSchema,
	options: CrawlOptionsSchema,
});

export const StopCrawlBodySchema = t.Optional(
	t.Object({
		mode: t.Optional(StopCrawlModeSchema),
	}),
);

export const CrawlIdParamsSchema = t.Object({
	id: t.String(),
});

export const ExportQuerySchema = t.Object({
	format: t.Optional(
		t.Enum(CRAWL_EXPORT_FORMAT_VALUES, { type: "string", default: DEFAULT_EXPORT_FORMAT }),
	),
});

export const PageContentResponseSchema = t.Object({
	effectiveUrl: t.String({ minLength: 1 }),
	status: t.Literal("ok"),
	content: nullableText,
});

export const CrawlPageDetailsSchema = t.Object({
	wordCount: t.Optional(nonNegativeInteger()),
	readingTime: t.Optional(t.Number({ minimum: 0 })),
	language: t.Optional(t.String({ maxLength: PAGE_TEXT_LIMITS.languageBytes })),
});

export const QueueStatsSchema = t.Object({
	activeRequests: nonNegativeInteger(),
	queueLength: nonNegativeInteger(),
	elapsedTime: t.Number({ minimum: 0 }),
	pagesPerSecond: t.Number({ minimum: 0 }),
});

export const CrawlPageDataSchema = t.Object(
	{
		url: t.String(),
		/** Only an API of 2.0.0 sends it. The parent that counts is in the page's CrawlResult. */
		parentUrl: t.Optional(t.String({ maxLength: MAX_URL_LENGTH })),
		title: t.Optional(t.String({ maxLength: PAGE_TEXT_LIMITS.metadataValueBytes })),
		description: t.Optional(t.String({ maxLength: PAGE_TEXT_LIMITS.metadataValueBytes })),
		contentType: t.Optional(t.String()),
		domain: t.Optional(t.String()),
		details: CrawlPageDetailsSchema,
	},
	{ additionalProperties: false },
);

export const STORED_PAGE_ID_CONSTRAINTS = { minimum: 1, multipleOf: 1 } as const;
export const StoredPageIdSchema = t.Number(STORED_PAGE_ID_CONSTRAINTS);

export const CrawlPagePayloadSchema = t.Object(
	{
		id: StoredPageIdSchema,
		...CrawlPageDataSchema.properties,
	},
	{ additionalProperties: false },
);

export const CrawlPageEventPayloadSchema = t.Object(
	{
		...CrawlPagePayloadSchema.properties,
		pageCount: t.Number({ minimum: 1, multipleOf: 1 }),
	},
	{ additionalProperties: false },
);

export const CrawlPageSummarySchema = t.Object({
	id: StoredPageIdSchema,
	url: t.String(),
	title: t.Optional(t.String({ maxLength: PAGE_TEXT_LIMITS.summaryTextCharacters })),
	description: t.Optional(t.String({ maxLength: PAGE_TEXT_LIMITS.summaryTextCharacters })),
	contentType: t.Optional(t.String()),
	domain: t.String(),
	details: CrawlPageDetailsSchema,
});

/** A snapshot is complete: it has room for every page of the largest crawl. */
const everyPage = { maxItems: CRAWL_OPTION_BOUNDS.maxPages.max };
const snapshotPages = t.Array(CrawlPageSummarySchema, everyPage);
export const CrawlPagesResponseSchema = t.Object({
	pages: snapshotPages,
	count: nonNegativeInteger(),
});

export const CrawlResultSchema = t.Object({
	url: t.String({ minLength: 1 }),
	outcome: t.Enum(TERMINAL_OUTCOME_VALUES),
	parentUrl: nullableText,
	depth: nonNegativeInteger(),
	effectiveUrl: nullableText,
	// Last main-document HTTP redirect target, independent of browser history changes.
	redirectUrl: nullableText,
	statusCode: t.Union([t.Integer({ minimum: 100, maximum: 599 }), t.Null()]),
	responseMs: t.Union([nonNegativeInteger(), t.Null()]),
	retries: nonNegativeInteger(),
	linksFound: nonNegativeInteger(),
	reason: nullableText,
});

/** Whether the latest run renders JavaScript: false when not requested or when the server cannot. */
const dynamicRendering = t.Boolean();

export const CrawlRecoverySnapshotSchema = t.Object({
	results: t.Array(CrawlResultSchema, everyPage),
	crawl: CrawlSummarySchema,
	pages: snapshotPages,
	pageCount: nonNegativeInteger(),
	/** Left out when the server doesn't know: that run was before a restart, or the API is a 2.0.0. */
	dynamicRendering: t.Optional(dynamicRendering),
});

export const CrawlStartedPayloadSchema = t.Object({
	target: t.String(),
	resume: t.Boolean(),
	dynamicRendering,
});

export const CrawlProgressPayloadSchema = t.Object({
	result: t.Optional(CrawlResultSchema),
	counters: CrawlCountersSchema,
	queue: QueueStatsSchema,
	stopReason: nullableText,
});

export const CrawlLogPayloadSchema = t.Object({
	message: t.String(),
	level: t.Union([t.Literal("info"), t.Literal("error"), t.Literal("warn"), t.Literal("success")]),
});

export const CrawlCompletedPayloadSchema = t.Object({
	counters: CrawlCountersSchema,
});

export const CrawlFailedPayloadSchema = t.Object({
	error: t.String(),
	counters: CrawlCountersSchema,
});

export const CrawlStoppedPayloadSchema = t.Object({
	stopReason: t.String(),
	counters: CrawlCountersSchema,
});

export const CrawlPausedPayloadSchema = t.Object({
	stopReason: nullableText,
	counters: CrawlCountersSchema,
});

function event<const Name extends string, Payload extends t.TSchema>(name: Name, payload: Payload) {
	return t.Object({
		type: t.Literal(name),
		crawlId: t.String(),
		sequence: t.Number({ minimum: 1, multipleOf: 1 }),
		timestamp: t.String({ format: "date-time" }),
		payload,
	});
}

export const CrawlEventEnvelopeSchema = t.Union([
	event("crawl.started", CrawlStartedPayloadSchema),
	event("crawl.progress", CrawlProgressPayloadSchema),
	event("crawl.page", CrawlPageEventPayloadSchema),
	event("crawl.log", CrawlLogPayloadSchema),
	event("crawl.completed", CrawlCompletedPayloadSchema),
	event("crawl.failed", CrawlFailedPayloadSchema),
	event("crawl.stopped", CrawlStoppedPayloadSchema),
	event("crawl.paused", CrawlPausedPayloadSchema),
]);
