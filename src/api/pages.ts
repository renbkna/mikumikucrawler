import type { PageContentResponse } from "../../shared/contracts/index.js";
import { isPageContentResponse } from "../../shared/contracts/index.js";
import { api } from "./client";
import { aboutCrawl } from "./missingCrawls";
import { createRequestSignal } from "./requestLifetime";
import { type ApiResult, requestApi } from "./result";

const PAGE_CONTENT_REQUEST_TIMEOUT_MS = 15_000;

export function getPageContent(
	crawlId: string,
	pageId: number,
	signal?: AbortSignal,
): Promise<ApiResult<PageContentResponse>> {
	const requestSignal = createRequestSignal(signal, PAGE_CONTENT_REQUEST_TIMEOUT_MS);
	const request = requestApi(
		() =>
			api.api
				.crawls({ id: crawlId })
				.pages({ pageId })
				.content.get({ fetch: { signal: requestSignal } }),
		{
			isValid: isPageContentResponse,
			invalidMessage: "Invalid page content response",
			failureMessage: "Failed to load",
		},
	);
	return aboutCrawl(crawlId, request);
}
