import { Elysia, t } from "elysia";
import { ApiErrorSchema, CRAWL_NOT_FOUND } from "../../shared/contracts/http.js";
import { API_PATHS } from "../../shared/contracts/index.js";
import { MAX_SEARCH_QUERY_LENGTH, SearchResponseSchema } from "../../shared/contracts/search.js";
import { optionalListLimitSchema } from "../contracts/http.js";
import type { RouteServicesPlugin } from "./context.js";

const DEFAULT_SEARCH_LIMIT = 20;

const SearchQuerySchema = t.Object({
	crawlId: t.String({ minLength: 1 }),
	q: t.String({ minLength: 1, maxLength: MAX_SEARCH_QUERY_LENGTH }),
	limit: optionalListLimitSchema(DEFAULT_SEARCH_LIMIT),
});

export function searchApi(services: RouteServicesPlugin) {
	return new Elysia({ name: "search-api", prefix: API_PATHS.search }).use(services).get(
		"",
		{
			query: SearchQuerySchema,
			response: {
				200: SearchResponseSchema,
				404: ApiErrorSchema,
				422: ApiErrorSchema,
				500: ApiErrorSchema,
			},
			detail: {
				tags: ["Search"],
				summary: "Search stored pages",
			},
		},
		({ crawlManager, query, repos, status }) => {
			if (!crawlManager.get(query.crawlId)) return status(404, CRAWL_NOT_FOUND);
			return {
				crawlId: query.crawlId,
				query: query.q,
				...repos.search.search(query.crawlId, query.q, query.limit ?? DEFAULT_SEARCH_LIMIT),
			};
		},
	);
}
