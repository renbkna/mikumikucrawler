import { t } from "elysia";
import type { Static } from "typebox";
import { API_LIST_LIMIT_BOUNDS } from "../../shared/contracts/http.js";

export const ApiErrorSchema = t.Object({
	error: t.String(),
	code: t.Optional(t.String()),
	details: t.Optional(t.Array(t.Object({ path: t.String(), message: t.String() }))),
});

export type ApiError = Static<typeof ApiErrorSchema>;

/**
 * An optional list-size query parameter documenting `defaultValue`. Handlers fall back to
 * the same constant because the handler type cannot express the applied default.
 */
export function optionalListLimitSchema(defaultValue: number) {
	return t.Optional(
		t.Numeric({
			minimum: API_LIST_LIMIT_BOUNDS.min,
			maximum: API_LIST_LIMIT_BOUNDS.max,
			multipleOf: 1,
			default: defaultValue,
		}),
	);
}
