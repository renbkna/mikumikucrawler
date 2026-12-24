import { expect, test } from "bun:test";
import type { CrawlRecoverySnapshot } from "../../../shared/contracts/index.js";
import {
	canStartCommand,
	crawlProgress,
	createInitialCrawlControllerState,
} from "../crawlControllerState";
import {
	active,
	counters,
	failed,
	options,
	page,
	received,
	recovered,
	reduce,
	requested,
	snapshot,
	started,
	summary,
} from "./reducerFixture";

// Which crawl a tab shows, its saved crawls, and the settings of its next launch.

test("a pending launch shows starting until its started frame and preserves a newer draft", () => {
	const draft = { ...options, target: "https://next.example/" };
	const accepted = reduce(
		createInitialCrawlControllerState(),
		{ type: "crawlOptionsChanged", changes: draft },
		{ type: "crawlAccepted", kind: "start", data: summary({ status: "pending" }) },
	).state;
	expect(accepted).toMatchObject({
		runPhase: "starting",
		crawlOptions: draft,
		activeCrawlOptions: options,
	});
	const running = reduce(accepted, started());
	expect(running.state.runPhase).toBe("running");
	expect(running.state.logs[0]).toMatchObject({
		level: "info",
		message: expect.stringContaining(options.target),
	});
	expect(running.effects).toEqual([]);
	const searched = reduce(running.state, { type: "searchChanged", searchQuery: "needle" }).state;
	expect(searched.searchQuery).toBe("needle");
	const cleared = reduce(searched, { type: "logsCleared" }).state;
	expect(cleared.logs).toEqual([]);
	expect(cleared.searchQuery).toBe("needle");
});

test.each([
	[true, false, 1],
	[true, true, 0],
	[false, false, 0],
] as const)(
	"a run requested with dynamic=%p that starts with dynamicRendering=%p warns %i times",
	(dynamic, dynamicRendering, warnings) => {
		const { state, effects } = reduce(
			active({ runPhase: "starting", activeCrawlOptions: { ...options, dynamic } }),
			started(1, dynamicRendering),
		);
		expect(state.runPhase).toBe("running");
		expect(effects).toEqual(
			Array.from({ length: warnings }, () =>
				expect.objectContaining({
					type: "toast",
					level: "warning",
					message: expect.stringContaining("JavaScript"),
				}),
			),
		);
	},
);

test("a snapshot warns only if it says that a crawl which asked for rendering has none", () => {
	const { dynamicRendering, ...silent } = snapshot({ options: { ...options, dynamic: true } });
	const warnings = (read: CrawlRecoverySnapshot) =>
		reduce(active({ activeCrawlOptions: read.crawl.options }), {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: read,
		}).effects.length;
	expect(dynamicRendering).toBe(true);
	expect(warnings({ ...silent, dynamicRendering: true })).toBe(0);
	expect(warnings({ ...silent, dynamicRendering: false })).toBe(1);
	// A restarted server and one of 2.0.0 leave it open.
	expect(warnings(silent)).toBe(0);
});

test("a new selection starts empty, at the sequence of the selected crawl", () => {
	const prior = active({
		lastSequence: 80,
		logs: [{ id: 1, level: "info", message: "old" }],
		crawledPages: [page(9)],
		storedPageCount: 9,
		pendingCommand: "start",
	});
	const launched = reduce(prior, {
		type: "crawlAccepted",
		kind: "start",
		data: summary({ id: "crawl-2", status: "starting" }),
	}).state;
	expect(launched).toMatchObject({
		activeCrawlId: "crawl-2",
		lastSequence: 0,
		pendingCommand: "start",
		logs: [],
		crawledPages: [],
		storedPageCount: 0,
	});
	expect(reduce(launched, { type: "commandSucceeded", kind: "start" }).state).toMatchObject({
		pendingCommand: null,
		runPhase: "starting",
	});
	const resumed = reduce(prior, {
		type: "crawlAccepted",
		kind: "resume",
		data: snapshot({ id: "crawl-2", eventSequence: 9 }, { pages: [page(3)], pageCount: 1 }),
	}).state;
	expect(resumed).toMatchObject({
		activeCrawlId: "crawl-2",
		lastSequence: 9,
		logs: [],
		crawledPages: [page(3)],
		storedPageCount: 1,
		runPhase: "running",
	});
});

test("a resumed crawl fills an untouched launch form but not an edited one", () => {
	const resumed = { type: "crawlAccepted", kind: "resume", data: snapshot({}) } as const;
	expect(reduce(createInitialCrawlControllerState(), resumed).state).toMatchObject({
		crawlOptions: options,
		activeCrawlOptions: options,
	});
	const draft = { ...options, maxPages: 5 };
	const edited = active({ runPhase: "paused", crawlOptions: draft });
	expect(reduce(edited, resumed).state).toMatchObject({
		crawlOptions: draft,
		activeCrawlOptions: options,
	});
});

const paused = { ...summary(), status: "paused", resumable: true } as const;

test("a failed refresh keeps the last list, and removing one saved crawl leaves the others", () => {
	const other = { ...paused, id: "crawl-2" };
	const items = [paused, other];
	const loaded = reduce(active({ runPhase: "paused" }), {
		type: "resumableSessionsLoaded",
		sessions: items,
	}).state;
	expect(loaded.resumableSessions).toEqual({ items, isLoading: false, error: null });
	const refused = reduce(loaded, { type: "resumableSessionsFailed", error: "offline" }).state;
	expect(refused.resumableSessions).toEqual({ items, isLoading: false, error: "offline" });
	const loading = reduce(refused, { type: "resumableSessionsLoading" }).state;
	expect(loading.resumableSessions).toEqual({ items, isLoading: true, error: null });
	for (const action of [
		{ type: "resumableSessionUnavailable", sessionId: other.id },
		{ type: "resumableSessionDeleted", sessionId: other.id },
		{ type: "crawlMissing", crawlId: other.id, reason: "Crawl not found" },
	] as const) {
		const { state } = reduce(loaded, action);
		expect(state).toMatchObject({ activeCrawlId: paused.id, runPhase: "paused" });
		expect(state.resumableSessions).toEqual({ items: [paused], isLoading: false, error: null });
	}
	const missing = { type: "crawlMissing", crawlId: other.id, reason: "Crawl not found" } as const;
	expect(reduce(loading, missing).state.resumableSessions.isLoading).toBe(true);
});

test("a shown crawl that can no longer be resumed leaves the saved list but stays on screen", () => {
	const shown = active({
		runPhase: "paused",
		crawledPages: [page(1)],
		storedPageCount: 1,
		resumableSessions: { items: [paused], isLoading: false, error: null },
	});
	const { state } = reduce(shown, { type: "resumableSessionUnavailable", sessionId: paused.id });
	expect(state).toEqual({
		...shown,
		resumableSessions: { items: [], isLoading: false, error: null },
	});
});

test.each(["resume", "delete", "start"] as const)(
	"%s stays pending until it is answered, whatever else the tab learns",
	(kind) => {
		const pending = reduce(active({ runPhase: "paused", lastSequence: 5 }), requested(kind)).state;
		expect(pending).toMatchObject({ runPhase: "paused", pendingCommand: kind });
		const { state } = reduce(pending, recovered({ status: "paused", eventSequence: 5 }));
		expect(state.pendingCommand).toBe(kind);
		expect(canStartCommand(state, "start")).toBe(false);
		const refused = reduce(state, failed(kind, "offline")).state;
		expect(canStartCommand(refused, "start")).toBe(true);
		// The list itself was read. What was refused is no error of it.
		expect(refused.resumableSessions.error).toBeNull();
	},
);

test("a live settlement cannot cancel deletion of a saved crawl", () => {
	const { state } = reduce(
		active(),
		requested("delete"),
		received("crawl.completed", { counters: counters() }),
	);
	expect(state).toMatchObject({ runPhase: "completed", pendingCommand: "delete" });
});

test("resuming or deleting a saved crawl ends the refresh it would overtake", () => {
	const loading = reduce(
		createInitialCrawlControllerState(),
		{ type: "resumableSessionsLoaded", sessions: [paused] },
		{ type: "resumableSessionsLoading" },
	).state;
	const unread = reduce(loading, { type: "resumableSessionsFailed", error: "offline" }).state;
	for (const kind of ["resume", "delete"] as const) {
		expect(reduce(loading, requested(kind)).state.resumableSessions.isLoading).toBe(false);
		expect(reduce(unread, requested(kind)).state.resumableSessions.error).toBe("offline");
	}
	const { state } = reduce(
		loading,
		requested("delete"),
		{ type: "resumableSessionDeleted", sessionId: paused.id },
		{ type: "commandSucceeded", kind: "delete" },
	);
	expect(state).toMatchObject({ pendingCommand: null, resumableSessions: { items: [] } });
});

test("deleting the shown crawl leaves an empty tab", () => {
	const { state } = reduce(
		active({
			lastSequence: 8,
			stats: counters(7),
			queueStats: { activeRequests: 1, queueLength: 2, elapsedTime: 3, pagesPerSecond: 1 },
			crawledPages: [page(1)],
			storedPageCount: 1,
			logs: [{ id: 1, message: "running", level: "info" }],
			searchQuery: "needle",
			resumableSessions: { items: [paused], isLoading: false, error: null },
		}),
		{ type: "resumableSessionDeleted", sessionId: paused.id },
	);
	expect(crawlProgress(state)).toBe(0);
	expect(state).toMatchObject({
		crawlOptions: options,
		activeCrawlId: null,
		activeCrawlOptions: null,
		runPhase: "idle",
		stats: counters(),
		queueStats: null,
		crawledPages: [],
		storedPageCount: 0,
		logs: [],
		searchQuery: "",
		lastSequence: 0,
		resumableSessions: { items: [] },
	});
});
