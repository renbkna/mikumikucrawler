import type { CrawlOptions, CrawlPageData } from "../../../shared/contracts/index.js";
import type { ProcessedContent } from "../../types.js";
import type { QueueItem } from "./CrawlQueue.js";
import type { CompletedPageData } from "./completion.js";
import type { FetchSuccess } from "./FetchService.js";

/** The event of a page without its parent. Only the saved page knows the path that counted. */
export type PageEventContent = Omit<CrawlPageData, "parentUrl">;

/** The row and the live event of a page. Both take its values as they are; their readers check them. */
export function buildPageResult(
	options: Pick<CrawlOptions, "contentOnly">,
	item: QueueItem,
	fetched: FetchSuccess,
	processedContent: ProcessedContent,
): { page: CompletedPageData; eventPayload: PageEventContent } {
	const { document } = fetched;
	const metadata = { ...processedContent.metadata, contentType: fetched.contentType };
	const eventPayload: PageEventContent = {
		url: item.url,
		...metadata,
		domain: item.domain,
		details: processedContent.analysis,
	};

	return {
		page: {
			effectiveUrl: fetched.effectiveUrl,
			...metadata,
			contentLength: fetched.contentLength,
			content: options.contentOnly || document.kind === "pdf" ? null : document.source,
			mainContent: processedContent.mainContent,
			...processedContent.analysis,
			mediaCount: processedContent.mediaCount,
			discoveredLinkCount: processedContent.links.length,
		},
		eventPayload,
	};
}
