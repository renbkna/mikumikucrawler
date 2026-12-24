import { API_LIST_LIMIT_BOUNDS } from "../../shared/contracts/http.js";
import { isSearchResponse, type SearchResponse } from "../../shared/contracts/index.js";
import { api } from "./client";
import { aboutCrawl } from "./missingCrawls";
import { createRequestSignal } from "./requestLifetime";
import { type ApiResult, mapApiResult, requestApi } from "./result";

export type DurablePageSearchResult = Pick<SearchResponse, "count" | "results">;

export async function searchStoredPages(
	crawlId: string,
	query: string,
	signal?: AbortSignal,
): Promise<ApiResult<DurablePageSearchResult>> {
	const requestSignal = createRequestSignal(signal);
	const request = requestApi(
		() =>
			api.api.search.get({
				query: { crawlId, q: query, limit: API_LIST_LIMIT_BOUNDS.max },
				fetch: { signal: requestSignal },
			}),
		{
			isValid: isSearchResponse,
			invalidMessage: "Unexpected search response",
			failureMessage: "Search failed",
			identity: {
				matches: (search) => search.crawlId === crawlId && search.query === query,
				message: "Unexpected search response",
			},
		},
	);
	return mapApiResult(await aboutCrawl(crawlId, request), ({ count, results }) => ({
		count,
		results,
	}));
}
