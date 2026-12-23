import { expect, test } from "bun:test";
import { isStartOperationSettled } from "../useCrawlController";

test("releases a start operation only after a definitive create outcome", () => {
	for (const status of [503, 507]) {
		expect(
			isStartOperationSettled(
				{ ok: false, error: "admission rejected", status },
				{ ok: false, error: "Crawl not found", status: 404 },
			),
		).toBe(true);
	}
	expect(
		isStartOperationSettled(
			{ ok: false, error: "invalid", status: 422 },
			{ ok: false, error: "recovery unavailable" },
		),
	).toBe(true);
	expect(
		isStartOperationSettled(
			{ ok: false, error: "network unavailable" },
			{ ok: false, error: "recovery unavailable" },
		),
	).toBe(false);
});
