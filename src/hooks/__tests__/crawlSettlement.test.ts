import { expect, test } from "bun:test";
import { canExport, crawlProgress, getCrawlCommandAvailability } from "../crawlControllerState";
import { active, counters, page, received, recovered, reduce, summary } from "./reducerFixture";

// How a run ends for the tab that shows it, and what the tab says about it.

test.each([
	["stop", "crawl.completed", "completed", { counters: counters(3) }],
	["stop", "crawl.stopped", "stopped", { stopReason: "forced", counters: counters(3) }],
	["forceStop", "crawl.stopped", "stopped", { stopReason: "forced", counters: counters(3) }],
	["stop", "crawl.failed", "failed", { error: "broken", counters: counters(3) }],
	["stop", "crawl.paused", "paused", { stopReason: "enough", counters: counters(3) }],
] as const)("a pending %s ends with %s", (pendingCommand, type, runPhase, payload) => {
	const { state, effects } = reduce(active({ pendingCommand }), received(type, payload));
	const stopReason =
		"stopReason" in payload ? payload.stopReason : "error" in payload ? payload.error : null;
	expect(state).toMatchObject({
		runPhase,
		pendingCommand: null,
		stats: counters(3),
		stopReason,
	});
	// A paused crawl has work left: 3 of 10 pages are done.
	expect(crawlProgress(state)).toBe(runPhase === "paused" ? 30 : 100);
	expect(effects).toEqual([
		expect.objectContaining({
			type: "toast",
			level: runPhase === "failed" ? "error" : runPhase === "completed" ? "success" : "info",
			message: stopReason ?? "Saved 3 pages.",
		}),
	]);
});

test.each([
	["crawl.failed", { error: "", counters: counters() }, "Crawl failed"],
	["crawl.stopped", { stopReason: "", counters: counters() }, "Crawler stopped"],
	[
		"crawl.paused",
		{ stopReason: null, counters: counters() },
		"Crawl paused. Resume it from saved sessions.",
	],
] as const)("the %s notice has a text for a missing reason", (type, payload, message) => {
	expect(reduce(active(), received(type, payload)).effects).toEqual([
		{ type: "toast", level: type === "crawl.failed" ? "error" : "info", message },
	]);
});

test.each([
	[1, 0, "error", "No pages saved. 1 failed."],
	[2, 1, "error", "No pages saved. 2 failed, 1 skipped."],
	[0, 1, "info", "The crawler skipped every page."],
] as const)(
	"%i failed and %i skipped pages alone are no success",
	(failureCount, skippedCount, level, message) => {
		const pagesScanned = failureCount + skippedCount;
		const { state, effects } = reduce(
			active(),
			received("crawl.completed", {
				counters: { ...counters(), pagesScanned, failureCount, skippedCount },
			}),
		);
		expect(state.runPhase).toBe("completed");
		expect(effects).toEqual([expect.objectContaining({ type: "toast", level, message })]);
	},
);

test("a second pause acknowledgement updates the reason without notifying twice", () => {
	const { state, effects } = reduce(
		active({ runPhase: "paused" }),
		received("crawl.paused", { counters: counters(1), stopReason: "Paused by user" }),
	);
	expect(state.stopReason).toBe("Paused by user");
	expect(effects).toEqual([]);
});

test("a paused crawl that another tab finished ends here as well", () => {
	const { state } = reduce(
		active({ runPhase: "paused", lastSequence: 2 }),
		recovered({ status: "completed", eventSequence: 3, counters: counters(3) }),
	);
	expect(crawlProgress(state)).toBe(100);
	expect(state).toMatchObject({ runPhase: "completed", lastSequence: 3, stats: counters(3) });
});

test("a crawl that no longer exists ends in place and frees the controls", () => {
	const state = active({
		pendingCommand: "stop",
		lastSequence: 7,
		stats: counters(3),
		crawledPages: [page(1)],
		storedPageCount: 1,
		queueStats: { activeRequests: 1, queueLength: 2, elapsedTime: 3, pagesPerSecond: 1 },
	});
	const missing = {
		type: "crawlMissing",
		crawlId: "crawl-1",
		reason: "Crawl not found",
	} as const;
	const ended = reduce(state, missing).state;
	expect(ended).toMatchObject({
		runPhase: "stopped",
		stopReason: "Crawl not found",
		pendingCommand: null,
		queueStats: null,
		stats: counters(3),
		crawledPages: [page(1)],
		storedPageCount: 1,
	});
	expect(getCrawlCommandAvailability(ended).canStart).toBe(true);
	expect(reduce(state, { ...missing, crawlId: "crawl-2" }).state).toEqual(state);
});

test("the saved pages of a crawl can be exported as long as the server has it", () => {
	const missing = { type: "crawlMissing", crawlId: "crawl-1", reason: "Crawl not found" } as const;
	expect(canExport(active())).toBe(false);
	for (const runPhase of ["running", "paused", "completed"] as const) {
		const shown = active({ runPhase, storedPageCount: 1 });
		expect(canExport(shown)).toBe(true);
		expect(canExport(reduce(shown, { ...missing, crawlId: "crawl-2" }).state)).toBe(true);
		const { state } = reduce(shown, missing);
		expect(canExport(state)).toBe(false);
		// An answer from before the deletion can arrive after it.
		const late = reduce(state, recovered({ status: runPhase }, { pageCount: 1 })).state;
		expect(canExport(late)).toBe(false);
		const launched = {
			type: "crawlAccepted",
			kind: "start",
			data: summary({ id: "new" }),
		} as const;
		const next = reduce(
			late,
			launched,
			received("crawl.page", { ...page(1), pageCount: 1 }, 1, "new"),
		);
		expect(canExport(next.state)).toBe(true);
	}
	const completed = active({ runPhase: "completed", stopReason: null });
	expect(reduce(completed, missing).state).toMatchObject({
		runPhase: "completed",
		stopReason: null,
	});
});
