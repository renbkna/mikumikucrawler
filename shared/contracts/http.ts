import type { Static } from "typebox";
import * as t from "typebox/type";

export const API_LIST_LIMIT_BOUNDS = {
	min: 1,
	max: 100,
} as const;

export const DeleteCrawlResponseSchema = t.Object({
	status: t.Literal("ok"),
	outcome: t.Union([t.Literal("deleted"), t.Literal("already-absent")]),
});

export type DeleteCrawlResponse = Static<typeof DeleteCrawlResponseSchema>;
