import { expect, test } from "bun:test";
import { drainQueuedRefreshes } from "../useSavedCrawls";

test("coalesces refresh requests received while a refresh is in flight", async () => {
	const firstRefresh = Promise.withResolvers<void>();
	const state = { queued: false };
	let calls = 0;
	const draining = drainQueuedRefreshes(state, async () => {
		calls += 1;
		if (calls === 1) await firstRefresh.promise;
	});

	await Promise.resolve();
	state.queued = true;
	state.queued = true;
	firstRefresh.resolve();
	await draining;

	expect(calls).toBe(2);
});
