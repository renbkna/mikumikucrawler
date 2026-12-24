import type { Static } from "typebox";
import * as t from "typebox/type";

export const API_LIST_LIMIT_BOUNDS = {
	min: 1,
	max: 100,
} as const;

/** Every refusal and every failure of the API. An error of another shape comes from something in front of it. */
export const ApiErrorSchema = t.Object(
	{
		error: t.String(),
		code: t.Optional(t.String()),
		details: t.Optional(t.Array(t.Object({ path: t.String(), message: t.String() }))),
	},
	{ additionalProperties: false },
);

export type ApiError = Static<typeof ApiErrorSchema>;

/**
 * The answer to every request about a crawl that the server does not have. The app tells it from
 * other 404 answers by its text, which 2.0.0 sends as well.
 */
export const CRAWL_NOT_FOUND = { error: "Crawl not found" } as const satisfies ApiError;

export const DeleteCrawlResponseSchema = t.Object({
	status: t.Literal("ok"),
	outcome: t.Union([t.Literal("deleted"), t.Literal("already-absent")]),
});

export type DeleteCrawlResponse = Static<typeof DeleteCrawlResponseSchema>;
