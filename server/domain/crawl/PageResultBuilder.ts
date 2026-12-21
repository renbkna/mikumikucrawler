import {
	type CrawlOptions,
	type CrawlPageData,
	isCrawlPageData,
	PAGE_TEXT_LIMITS,
} from "../../../shared/contracts/index.js";
import { truncateUtf8Text } from "../../../shared/text.js";
import type { ProcessedContent } from "../../types.js";
import type { QueueItem } from "./CrawlQueue.js";
import type { CompletedPageData } from "./completion.js";
import type { FetchResult } from "./FetchService.js";
import { mergeRobotsDirectives } from "./PageDecisionPolicy.js";

type SuccessfulFetchResult = Extract<FetchResult, { type: "success" }>;

export interface BuiltPageResult {
	robotsDirectives: ReturnType<typeof mergeRobotsDirectives>;
	pageData: CompletedPageData;
	eventPayload: CrawlPageData;
}

export function buildPageResult(
	options: Pick<CrawlOptions, "contentOnly">,
	item: QueueItem,
	fetchResult: SuccessfulFetchResult,
	processedContent: ProcessedContent,
): BuiltPageResult {
	const metadata = {
		title: truncateUtf8Text(
			fetchResult.title || processedContent.metadata.title || "",
			PAGE_TEXT_LIMITS.metadataValueBytes,
		),
		description: truncateUtf8Text(
			fetchResult.description || processedContent.metadata.description || "",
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
	const eventPayload: CrawlPageData = {
		url: item.url,
		...(item.parentUrl ? { parentUrl: item.parentUrl } : {}),
		...metadata,
		domain: item.domain,
		details,
	};
	if (!isCrawlPageData(eventPayload)) {
		throw new Error("Page event projection violates the shared crawl-page contract");
	}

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
