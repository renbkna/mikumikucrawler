import { InvalidCookie, NotFound, ParseError, ValidationError } from "elysia";
import type { ApiError } from "../shared/contracts/http.js";
import type { Logger } from "./config/logging.js";
import { getErrorMessage } from "./utils/helpers.js";

export function handleAppError({
	error,
	logger,
}: {
	error: unknown;
	logger: Pick<Logger, "error">;
}): {
	status: number;
	body: ApiError;
} {
	if (error instanceof NotFound) return { status: 404, body: { error: "Not Found" } };
	if (error instanceof ParseError) return { status: 400, body: { error: "Bad Request" } };
	if (error instanceof InvalidCookie && error.status === 400) {
		return { status: 400, body: { error: getErrorMessage(error) } };
	}
	if (error instanceof ValidationError && error.status === 422) {
		// Preserve JSON pointers. Elysia's "all" projection converts them to dotted names.
		const details = error.errors.flatMap(
			({ instancePath, message }: { instancePath?: unknown; message?: unknown }) =>
				typeof instancePath === "string" && typeof message === "string"
					? [{ path: instancePath, message }]
					: [],
		);
		return {
			status: 422,
			body: details[0] ? { error: details[0].message, details } : { error: "Validation failed" },
		};
	}

	logger.error({ err: error }, "unhandled request error");
	return { status: 500, body: { error: "Internal Server Error" } };
}
