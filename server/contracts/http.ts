import { t } from "elysia";
import { API_LIST_LIMIT_BOUNDS } from "../../shared/contracts/http.js";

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
