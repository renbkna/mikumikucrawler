import { expect, test } from "bun:test";
import { UI_LIMITS } from "../../constants";
import { crawlProgress } from "../crawlControllerState";
import { active, counters, page, progressed, received, recovered, reduce } from "./reducerFixture";

// Live events and snapshots of the same crawl arrive in any order. Neither may take back, lose or
// double what the other brought.

const pageSaved = (id: number, pageCount: number, sequence: number) =>
	received("crawl.page", { ...page(id), pageCount }, sequence);

test("the live page count includes unseen commits and ignores another crawl's recovery", () => {
	const { state } = reduce(active(), pageSaved(18, 4, 8), pageSaved(22, 5, 10));
	expect(state.crawledPages).toEqual([page(22), page(18)]);
	expect(state.storedPageCount).toBe(5);
	const foreign = recovered(
		{ id: "other", eventSequence: 12 },
		{ pages: [page(40)], pageCount: 6 },
	);
	expect(reduce(state, foreign)).toEqual({ state, effects: [] });
});

test("only newer events of the shown crawl count, and none after its end", () => {
	const log = (message: string, sequence: number, crawlId?: string) =>
		received("crawl.log", { message, level: "error" }, sequence, crawlId);
	const state = active({ lastSequence: 2 });
	expect(reduce(state, log("wrong", 3, "crawl-2")).state).toBe(state);
	expect(reduce(state, log("duplicate", 2)).state).toBe(state);
	const accepted = reduce(state, log("accepted", 3)).state;
	expect(accepted).toMatchObject({
		lastSequence: 3,
		logs: [{ id: 1, message: "accepted", level: "error" }],
	});
	const completed = { ...accepted, runPhase: "completed" as const };
	expect(reduce(completed, log("late", 4)).state).toBe(completed);
});

test("counters never go back, and progress counts the known work against the page limit", () => {
	const queue = { activeRequests: 1, queueLength: 2, elapsedTime: 8, pagesPerSecond: 0.5 };
	const older = reduce(
		active({ runPhase: "starting", stats: counters(5) }),
		progressed(1, 4, { queue }),
	).state;
	expect(older.runPhase).toBe("running");
	expect(older.stats).toEqual(counters(5));
	expect(older.queueStats).toEqual(queue);
	expect(crawlProgress(older)).toBe(50);
	const newer = reduce(older, progressed(2, 6)).state;
	expect(newer.stats).toEqual(counters(6));
	expect(crawlProgress(newer)).toBe(60);
});

test("a snapshot fills in results and issues without undoing a later live one", () => {
	const root = {
		url: page(1).url,
		outcome: "success" as const,
		depth: 0,
		parentUrl: null,
		effectiveUrl: page(1).url,
		statusCode: 200,
		redirectUrl: null,
		responseMs: 7,
		retries: 0,
		linksFound: 2,
		reason: null,
	};
	const child = {
		...root,
		url: page(2).url,
		depth: 1,
		parentUrl: root.url,
		effectiveUrl: page(2).url,
	};
	const failure = {
		...child,
		url: page(3).url,
		effectiveUrl: page(3).url,
		outcome: "failure" as const,
		statusCode: 404,
		reason: "Not found",
	};
	const failedCounters = { ...counters(3), successCount: 2, failureCount: 1 };
	const live = progressed(4, 3, { counters: failedCounters, result: failure });
	const pages = { pages: [page(1), page(2)], pageCount: 2 };
	const { state } = reduce(
		active(),
		live,
		recovered({ eventSequence: 3, counters: counters(2) }, { ...pages, results: [root, child] }),
	);
	expect(state.results).toEqual([root, child, failure]);
	expect(state.lastSequence).toBe(4);
	const results = [root, child, failure];
	const repeated = recovered({ eventSequence: 4, counters: failedCounters }, { ...pages, results });
	expect(reduce(state, repeated).state.results).toEqual(results);
});

test("a snapshot adds missing pages but keeps the fuller live version of a known one", () => {
	const { state } = reduce(
		active({ lastSequence: 2, crawledPages: [page(2, "Live title")], storedPageCount: 2 }),
		recovered(
			{ eventSequence: 3, counters: counters(2) },
			{ pages: [page(2, "Durable summary"), page(1)], pageCount: 3 },
		),
	);
	expect(state.crawledPages).toEqual([page(2, "Live title"), page(1)]);
	expect(state).toMatchObject({ storedPageCount: 3, lastSequence: 3 });
});

test("late snapshots preserve newer queue samples, but settlement cannot leave active requests", () => {
	const queueStats = { activeRequests: 1, queueLength: 2, elapsedTime: 4, pagesPerSecond: 0.75 };
	const older = reduce(
		active({ stats: counters(3), lastSequence: 12, queueStats }),
		recovered(
			{ eventSequence: 11, counters: counters(2) },
			{ pages: [page(2), page(1)], pageCount: 2 },
		),
	).state;
	expect(older.queueStats).toEqual(queueStats);
	const settled = reduce(
		older,
		received("crawl.stopped", { counters: counters(3), stopReason: "forced" }, 13),
	).state;
	expect(settled.queueStats).toBeNull();
	const late = recovered(
		{ eventSequence: 13, counters: counters(3) },
		{ pages: [page(3)], pageCount: 3 },
	);
	const { state } = reduce(settled, late);
	expect(state.runPhase).toBe("stopped");
	expect(state.crawledPages).toHaveLength(3);
});

test("settlement preserves final elapsed time when the queue sample is still accurate", () => {
	const queueStats = { activeRequests: 0, queueLength: 0, elapsedTime: 4, pagesPerSecond: 0.75 };
	const { state } = reduce(
		active({ stats: counters(3), queueStats }),
		received("crawl.completed", { counters: counters(3) }),
	);
	expect(state.queueStats).toEqual(queueStats);
});

test("newer durable counts do not double count work in stale queue telemetry", () => {
	const state = active({
		stats: counters(3),
		queueStats: { activeRequests: 1, queueLength: 6, elapsedTime: 4, pagesPerSecond: 0.75 },
	});
	expect(crawlProgress(state)).toBe(30);
	const later = reduce(state, recovered({ eventSequence: 40, counters: counters(9) })).state;
	expect(crawlProgress(later)).toBe(90);
	expect(later.queueStats).toBeNull();
});

test("Activity keeps the newest messages up to its limit", () => {
	let state = active();
	for (let index = 0; index <= UI_LIMITS.MAX_LOGS; index += 1)
		state = reduce(state, { type: "logAppended", message: `log ${index}`, level: "info" }).state;
	expect(state.logs).toHaveLength(UI_LIMITS.MAX_LOGS);
	expect(state.logs[0]?.message).toBe(`log ${UI_LIMITS.MAX_LOGS}`);
});
