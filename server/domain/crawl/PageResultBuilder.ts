import type { CrawlOptions, CrawlPageData } from "../../../shared/contracts/index.js";
import type { ProcessedContent } from "../../types.js";
import type { QueueItem } from "./CrawlQueue.js";
import type { CompletedPageData } from "./completion.js";
import type { FetchResult } from "./FetchService.js";

type SuccessfulFetchResult = Extract<FetchResult, { type: "success" }>;

/** The event of a page without its parent. Only the saved page knows the path that counted. */
export type PageEventContent = Omit<CrawlPageData, "parentUrl">;

/** The row and the live event of a page. Both take its values as they are; their readers check them. */
export function buildPageResult(
	options: Pick<CrawlOptions, "contentOnly">,
	item: QueueItem,
	fetchResult: SuccessfulFetchResult,
	processedContent: ProcessedContent,
): { page: CompletedPageData; eventPayload: PageEventContent } {
	const metadata = { ...processedContent.metadata, contentType: fetchResult.contentType };
	const eventPayload: PageEventContent = {
		url: item.url,
		...metadata,
		domain: item.domain,
		details: processedContent.analysis,
	};

	return {
		page: {
			effectiveUrl: fetchResult.effectiveUrl,
			...metadata,
			contentLength: fetchResult.contentLength,
			content:
				options.contentOnly || typeof fetchResult.content !== "string" ? null : fetchResult.content,
			mainContent: processedContent.mainContent,
			...processedContent.analysis,
			mediaCount: processedContent.mediaCount,
			discoveredLinkCount: processedContent.links.length,
		},
		eventPayload,
	};
}
