import {
	type CrawlOptions,
	type CrawlPageData,
	PAGE_TEXT_LIMITS,
} from "../../../shared/contracts/index.js";
import { truncateUtf8Text } from "../../../shared/text.js";
import type { ProcessedContent } from "../../types.js";
import type { QueueItem } from "./CrawlQueue.js";
import type { CompletedPageData } from "./completion.js";
import type { FetchResult } from "./FetchService.js";
import { mergeRobotsDirectives } from "./PageDecisionPolicy.js";

type SuccessfulFetchResult = Extract<FetchResult, { type: "success" }>;

/** The event of a page without its parent. Only the saved page knows the path that counted. */
export type PageEventContent = Omit<CrawlPageData, "parentUrl">;

export interface BuiltPageResult {
	robotsDirectives: ReturnType<typeof mergeRobotsDirectives>;
	pageData: CompletedPageData;
	eventPayload: PageEventContent;
}

/**
 * Brings what a document says about itself within the limits of the crawl contract. The page row
 * and the live event take these values over as they are, and their readers check them.
 */
export function buildPageResult(
	options: Pick<CrawlOptions, "contentOnly">,
	item: QueueItem,
	fetchResult: SuccessfulFetchResult,
	processedContent: ProcessedContent,
): BuiltPageResult {
	const metadata = {
		title: truncateUtf8Text(
			processedContent.metadata.title ?? "",
			PAGE_TEXT_LIMITS.metadataValueBytes,
		),
		description: truncateUtf8Text(
			processedContent.metadata.description ?? "",
			PAGE_TEXT_LIMITS.metadataValueBytes,
		),
		contentType: fetchResult.contentType,
	};
	const { wordCount, readingTime, language } = processedContent.analysis;
	const details = {
		wordCount,
		readingTime,
		language: truncateUtf8Text(language, PAGE_TEXT_LIMITS.languageBytes),
	};
	const eventPayload: PageEventContent = {
		url: item.url,
		...metadata,
		domain: item.domain,
		details,
	};

	return {
		robotsDirectives: mergeRobotsDirectives(
			processedContent.metadata.robots,
			fetchResult.xRobotsTag,
		),
		pageData: {
			effectiveUrl: fetchResult.effectiveUrl,
			...metadata,
			contentLength: fetchResult.contentLength,
			content:
				options.contentOnly || typeof fetchResult.content !== "string" ? null : fetchResult.content,
			mainContent: processedContent.mainContent,
			...details,
			mediaCount: processedContent.mediaCount,
			discoveredLinkCount: processedContent.links.length,
		},
		eventPayload,
	};
}
