import { describe, expect, test } from "bun:test";
import type {
	CrawlCounters,
	CrawlEventEnvelope,
	CrawledPage,
	CrawlOptions,
	CrawlSummary,
} from "../../../shared/contracts/index.js";
import { UI_LIMITS } from "../../constants";
import {
	type CrawlControllerAction,
	type CrawlControllerState,
	canStartCommand,
	crawlControllerReducer,
	crawlProgress,
	createInitialCrawlControllerState,
	displayedRunPhase,
	getCrawlCommandAvailability,
} from "../crawlControllerState";
import { isStartOperationSettled } from "../useCrawlController";
import { drainQueuedRefreshes } from "../useSavedCrawls";

const options: CrawlOptions = {
	target: "https://example.com/",
	followExternalLinks: true,
	crawlDepth: 2,
	crawlDelay: 200,
	maxPages: 10,
	maxPagesPerDomain: 0,
	maxConcurrentRequests: 2,
	retryLimit: 1,
	dynamic: false,
	respectRobots: true,
	contentOnly: false,
	countMedia: false,
};

function counters(pagesScanned = 0): CrawlCounters {
	return {
		pagesScanned,
		successCount: pagesScanned,
		failureCount: 0,
		skippedCount: 0,
		linksFound: pagesScanned * 2,
		mediaFiles: 0,
		totalDataKb: pagesScanned * 4,
	};
}

function summary(overrides: Partial<CrawlSummary> = {}): CrawlSummary {
	return {
		id: "crawl-1",
		eventSequence: 0,
		target: options.target,
		status: "running",
		options,
		counters: counters(),
		createdAt: "2026-01-01T00:00:00.000Z",
		startedAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:01.000Z",
		completedAt: null,
		stopReason: null,
		resumable: false,
		...overrides,
	};
}

function page(id: number, title = `Page ${id}`): CrawledPage & { domain: string } {
	return {
		id,
		url: `https://example.com/${id}`,
		title,
		domain: "example.com",
		details: {},
	};
}

function event<TType extends CrawlEventEnvelope["type"]>(
	type: TType,
	payload: Extract<CrawlEventEnvelope, { type: TType }>["payload"],
	sequence = 1,
	crawlId = "crawl-1",
): Extract<CrawlEventEnvelope, { type: TType }> {
	return {
		type,
		crawlId,
		sequence,
		timestamp: "2026-01-01T00:00:02.000Z",
		payload,
	} as Extract<CrawlEventEnvelope, { type: TType }>;
}

function active(overrides: Partial<CrawlControllerState> = {}): CrawlControllerState {
	return {
		...createInitialCrawlControllerState(),
		crawlOptions: options,
		activeCrawlOptions: options,
		activeCrawlId: "crawl-1",
		runPhase: "running",
		...overrides,
	};
}

function reduce(state: CrawlControllerState, action: CrawlControllerAction) {
	return crawlControllerReducer(state, action);
}

function recovered(crawl: Partial<CrawlSummary>): CrawlControllerAction {
	return {
		type: "crawlRecoverySnapshotSynchronized",
		snapshot: { crawl: summary(crawl), pages: [], results: [], pageCount: 0 },
	};
}

describe("crawl controller state", () => {
	test("the initial form and saved panel match the documented first launch", () => {
		const state = createInitialCrawlControllerState();
		expect(state.crawlOptions).toEqual({
			target: "",
			followExternalLinks: true,
			crawlDepth: 2,
			crawlDelay: 1000,
			maxPages: 50,
			maxPagesPerDomain: 0,
			maxConcurrentRequests: 5,
			retryLimit: 3,
			dynamic: true,
			respectRobots: true,
			contentOnly: false,
			countMedia: false,
		});
		expect(state.resumableSessions).toEqual({ items: [], isLoading: false, error: null });
		expect(state.stats).toEqual(counters());
	});

	test.each([
		["idle", true, false, false],
		["starting", false, true, true],
		["running", false, true, true],
		["pausing", false, false, true],
		["stopping", false, false, false],
		["paused", true, false, false],
		["interrupted", true, false, false],
		["completed", true, false, false],
		["stopped", true, false, false],
		["failed", true, false, false],
	] as const)("available controls during %s", (runPhase, canStart, canPause, canForceStop) => {
		const state = { runPhase, pendingCommand: null };
		expect(getCrawlCommandAvailability(state)).toEqual({
			canStart,
			canPause,
			canForceStop,
			isCrawling: !canStart,
		});
		expect(canStartCommand(state, "resume")).toBe(canStart);
	});

	test("a pending launch shows starting until its started frame and preserves a newer draft", () => {
		const draft = { ...options, target: "https://next.example/" };
		const launching = reduce(createInitialCrawlControllerState(), {
			type: "crawlOptionsChanged",
			crawlOptions: draft,
		}).state;
		const accepted = reduce(launching, {
			type: "crawlAccepted",
			kind: "start",
			data: summary({ status: "pending" }),
		}).state;
		expect(accepted).toMatchObject({
			runPhase: "starting",
			crawlOptions: draft,
			activeCrawlOptions: options,
		});
		const started = reduce(accepted, {
			type: "sseEventReceived",
			envelope: event("crawl.started", {
				resume: false,
				target: options.target,
				dynamicRendering: false,
			}),
		});
		expect(started.state.runPhase).toBe("running");
		expect(started.state.logs[0]).toMatchObject({
			level: "info",
			message: expect.stringContaining(options.target),
		});
		expect(started.effects).toEqual([]);
		const searched = reduce(started.state, { type: "searchChanged", searchQuery: "needle" }).state;
		expect(searched.searchQuery).toBe("needle");
		const cleared = reduce(searched, { type: "logsCleared" }).state;
		expect(cleared.logs).toEqual([]);
		expect(cleared.searchQuery).toBe("needle");
	});

	test.each(["stop", "forceStop"] as const)("late telemetry cannot undo a %s request", (kind) => {
		let state = reduce(active({ runPhase: "starting" }), { type: "commandStarted", kind }).state;
		const phase = kind === "stop" ? "pausing" : "stopping";
		const updates: CrawlControllerAction[] = [
			{
				type: "sseEventReceived",
				envelope: event("crawl.started", {
					resume: true,
					target: options.target,
					dynamicRendering: false,
				}),
			},
			{ type: "sseEventReceived", envelope: event("crawl.page", { ...page(7), pageCount: 1 }, 2) },
			{
				type: "sseEventReceived",
				envelope: event(
					"crawl.progress",
					{
						counters: counters(1),
						queue: { activeRequests: 1, queueLength: 1, elapsedTime: 2, pagesPerSecond: 0.5 },
						stopReason: null,
					},
					3,
				),
			},
			{
				type: "crawlRecoverySnapshotSynchronized",
				snapshot: {
					crawl: summary({ eventSequence: 3, counters: counters(1) }),
					results: [],
					pages: [page(7)],
					pageCount: 1,
				},
			},
		];
		for (const action of updates) {
			const transition = reduce(state, action);
			state = transition.state;
			expect(state.pendingCommand).toBe(kind);
			expect(displayedRunPhase(state)).toBe(phase);
			expect(transition.effects).toEqual([]);
			if (action.type === "sseEventReceived" && action.envelope.type === "crawl.page")
				expect(state).toMatchObject({
					crawledPages: [page(7)],
					storedPageCount: 1,
					lastSequence: 2,
				});
		}
		expect(state.logs[0]?.message).toContain(options.target);
		expect(state.stats).toEqual(counters(1));
		const obsolete = reduce(state, { type: "commandFailed", kind: "resume", error: "late" });
		expect(obsolete).toEqual({ state, effects: [] });
	});

	test("the live page count includes unseen commits and ignores another crawl's recovery", () => {
		const first = reduce(active(), {
			type: "sseEventReceived",
			envelope: event("crawl.page", { ...page(18), pageCount: 4 }, 8),
		}).state;
		const second = reduce(first, {
			type: "sseEventReceived",
			envelope: event("crawl.page", { ...page(22), pageCount: 5 }, 10),
		}).state;
		expect(second.crawledPages).toEqual([page(22), page(18)]);
		expect(second.storedPageCount).toBe(5);
		const foreign = reduce(second, {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				crawl: summary({ id: "other", eventSequence: 12 }),
				pages: [page(40)],
				pageCount: 6,
				results: [],
			},
		});
		expect(foreign).toEqual({ state: second, effects: [] });
	});

	test("a failed saved-list refresh keeps the last list and removing one entry leaves the others", () => {
		const first = { ...summary(), status: "paused", resumable: true } as const;
		const second = { ...first, id: "crawl-2" };
		const loaded = reduce(active({ runPhase: "paused" }), {
			type: "resumableSessionsLoaded",
			sessions: [first, second],
		}).state;
		expect(loaded.resumableSessions).toEqual({
			items: [first, second],
			isLoading: false,
			error: null,
		});
		const failed = reduce(loaded, { type: "resumableSessionsFailed", error: "offline" }).state;
		expect(failed.resumableSessions).toEqual({
			items: [first, second],
			isLoading: false,
			error: "offline",
		});
		const loading = reduce(failed, { type: "resumableSessionsLoading" }).state;
		expect(loading.resumableSessions).toEqual({
			items: [first, second],
			isLoading: true,
			error: null,
		});
		for (const action of [
			{ type: "resumableSessionUnavailable", sessionId: first.id },
			{ type: "resumableSessionDeleted", sessionId: second.id },
		] as const) {
			const next = reduce(loaded, action).state;
			expect(next.activeCrawlId).toBe(first.id);
			expect(next.resumableSessions).toEqual({
				items: [action.sessionId === first.id ? second : first],
				isLoading: false,
				error: null,
			});
		}
	});

	test("resuming a saved crawl keeps edited settings for the next launch", () => {
		const draft = { ...options, maxPages: 5 };
		const resumed = reduce(active({ runPhase: "paused", crawlOptions: draft }), {
			type: "crawlAccepted",
			kind: "resume",
			data: { crawl: summary(), pages: [], results: [], pageCount: 0 },
		});
		expect(resumed.state).toMatchObject({ crawlOptions: draft, activeCrawlOptions: options });
	});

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

	test("keeps editable options as the only target authority", () => {
		const resumed = {
			...options,
			target: "https://resume.example/",
			followExternalLinks: false,
			countMedia: true,
		};
		const next = reduce(createInitialCrawlControllerState(), {
			type: "crawlOptionsChanged",
			crawlOptions: resumed,
		}).state;
		expect(next.crawlOptions).toEqual(resumed);
		expect(next).not.toHaveProperty("target");
	});

	test("resuming a saved crawl populates an untouched launch form", () => {
		const { state } = reduce(createInitialCrawlControllerState(), {
			type: "crawlAccepted",
			kind: "resume",
			data: { crawl: summary(), pages: [], results: [], pageCount: 0 },
		});
		expect(state.crawlOptions).toEqual(options);
		expect(state.activeCrawlOptions).toEqual(options);
	});

	test("allows only one command, except force-stop escalation", () => {
		expect(canStartCommand(active({ pendingCommand: "stop" }), "forceStop")).toBe(true);
		expect(canStartCommand(active({ pendingCommand: "start" }), "forceStop")).toBe(false);

		const started = reduce(active(), { type: "commandStarted", kind: "stop" }).state;
		expect(started.pendingCommand).toBe("stop");
		expect(displayedRunPhase(started)).toBe("pausing");
		const escalated = reduce(started, { type: "commandStarted", kind: "forceStop" }).state;
		expect(escalated.pendingCommand).toBe("forceStop");
		expect(displayedRunPhase(escalated)).toBe("stopping");
		expect(getCrawlCommandAvailability(escalated).canForceStop).toBe(false);
	});

	test("a pause can only be superseded by force stop", () => {
		const pending = reduce(active(), { type: "commandStarted", kind: "stop" }).state;
		for (const kind of ["delete", "resume", "start", "stop"] as const) {
			expect(reduce(pending, { type: "commandStarted", kind }).state).toBe(pending);
		}
		expect(canStartCommand(pending, "forceStop")).toBe(true);
	});

	test.each(["start", "resume", "delete"] as const)(
		"requesting %s keeps the last settled phase until it is accepted",
		(kind) => {
			const state = active({ runPhase: "paused" });
			expect(reduce(state, { type: "commandStarted", kind }).state).toMatchObject({
				runPhase: "paused",
				pendingCommand: kind,
			});
		},
	);

	test("a failed force stop without recovery leaves the active run controllable", () => {
		const pending = reduce(active(), { type: "commandStarted", kind: "forceStop" }).state;
		const { state, effects } = reduce(pending, {
			type: "commandFailed",
			kind: "forceStop",
			error: "offline",
		});
		expect(state).toMatchObject({ runPhase: "running", pendingCommand: null });
		expect(getCrawlCommandAvailability(state)).toMatchObject({
			canPause: true,
			canForceStop: true,
		});
		expect(effects).toEqual([{ type: "toast", level: "error", message: "offline" }]);
	});

	test("late snapshots preserve newer queue samples, but settlement cannot leave active requests", () => {
		const queueStats = { activeRequests: 1, queueLength: 2, elapsedTime: 4, pagesPerSecond: 0.75 };
		const state = active({ stats: counters(3), lastSequence: 12, queueStats });
		const older = reduce(state, {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				crawl: summary({ eventSequence: 11, counters: counters(2) }),
				pageCount: 2,
				pages: [page(2), page(1)],
				results: [],
			},
		}).state;
		expect(older.queueStats).toEqual(queueStats);
		const settled = reduce(older, {
			type: "sseEventReceived",
			envelope: event("crawl.stopped", { counters: counters(3), stopReason: "forced" }, 13),
		}).state;
		expect(settled.queueStats).toBeNull();
		const late = reduce(settled, {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				crawl: summary({ eventSequence: 13, counters: counters(3) }),
				pageCount: 3,
				pages: [page(3)],
				results: [],
			},
		}).state;
		expect(late.runPhase).toBe("stopped");
		expect(late.crawledPages).toHaveLength(3);
	});

	test("settlement preserves final elapsed time when the queue sample is still accurate", () => {
		const queueStats = { activeRequests: 0, queueLength: 0, elapsedTime: 4, pagesPerSecond: 0.75 };
		const state = active({ stats: counters(3), queueStats });
		expect(
			reduce(state, {
				type: "sseEventReceived",
				envelope: event("crawl.completed", { counters: counters(3) }),
			}).state.queueStats,
		).toEqual(queueStats);
	});
	test("newer durable counts do not double count work in stale queue telemetry", () => {
		const state = active({
			stats: counters(3),
			queueStats: { activeRequests: 1, queueLength: 6, elapsedTime: 4, pagesPerSecond: 0.75 },
		});
		expect(crawlProgress(state)).toBe(30);
		const recovered = reduce(state, {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				crawl: summary({ eventSequence: 40, counters: counters(9) }),
				pageCount: 9,
				pages: Array.from({ length: 9 }, (_, i) => page(i + 1)),
				results: [],
			},
		}).state;
		expect(crawlProgress(recovered)).toBe(90);
		expect(recovered.queueStats).toBeNull();
	});

	test.each([
		["stop", "starting", { canPause: true, canForceStop: true }],
		["forceStop", "pausing", { canPause: false, canForceStop: true }],
	] as const)(
		"a failed %s returns to the %s phase that the server proved",
		(kind, runPhase, controls) => {
			const pending = reduce(active({ runPhase }), { type: "commandStarted", kind }).state;
			const failed = reduce(pending, { type: "commandFailed", kind, error: "offline" }).state;
			expect(displayedRunPhase(failed)).toBe(runPhase);
			expect(getCrawlCommandAvailability(failed)).toMatchObject(controls);
		},
	);

	test("a force stop from another tab replaces the pause this tab was showing", () => {
		const pausing = reduce(active(), recovered({ status: "pausing", eventSequence: 1 })).state;
		expect(displayedRunPhase(pausing)).toBe("pausing");
		const stopping = reduce(pausing, recovered({ status: "stopping", eventSequence: 1 })).state;
		expect(displayedRunPhase(stopping)).toBe("stopping");
		expect(getCrawlCommandAvailability(stopping).canForceStop).toBe(false);
	});

	test.each([
		["stop", "pausing"],
		["forceStop", "stopping"],
	] as const)(
		"an accepted %s stays %s when live events overtake the snapshot that proves it",
		(kind, status) => {
			const pending = reduce(active({ lastSequence: 5, stats: counters(4) }), {
				type: "commandStarted",
				kind,
			}).state;
			const { state, effects } = reduce(pending, {
				type: "commandFailed",
				kind,
				error: "The request timed out",
				recoveredSnapshot: {
					crawl: summary({ status, eventSequence: 3, counters: counters(2) }),
					pages: [],
					results: [],
					pageCount: 0,
				},
			});
			expect(displayedRunPhase(state)).toBe(status);
			expect(effects).toEqual([]);
			expect(getCrawlCommandAvailability(state).canPause).toBe(false);
			expect(state).toMatchObject({ lastSequence: 5, stats: counters(4) });
		},
	);

	test("a late snapshot from before the pause cannot bring back an active phase", () => {
		const paused = active({ runPhase: "paused", lastSequence: 6 });
		const late = reduce(paused, recovered({ status: "pausing", eventSequence: 5 })).state;
		expect(late.runPhase).toBe("paused");
	});

	test.each<[string, CrawlControllerAction]>([
		["snapshot", recovered({ status: "running", eventSequence: 9 })],
		[
			"started event",
			{
				type: "sseEventReceived",
				envelope: event(
					"crawl.started",
					{ target: options.target, resume: true, dynamicRendering: false },
					9,
				),
			},
		],
	])("a %s shows that another tab paused and resumed the crawl", (_, evidence) => {
		const pausing = reduce(active(), recovered({ status: "pausing", eventSequence: 4 })).state;
		const resumed = reduce(pausing, evidence).state;
		expect(displayedRunPhase(resumed)).toBe("running");
		expect(getCrawlCommandAvailability(resumed).canPause).toBe(true);
	});

	test("a stale stop recovery cannot settle a newer run", () => {
		const state = active({ lastSequence: 10, pendingCommand: "stop" });
		const { state: next, effects } = reduce(state, {
			type: "commandFailed",
			kind: "stop",
			error: "pause failed",
			recoveredSnapshot: {
				crawl: summary({ status: "paused", resumable: true, eventSequence: 9 }),
				pages: [],
				results: [],
				pageCount: 0,
			},
		});
		expect(next).toMatchObject({ runPhase: "running", lastSequence: 10, pendingCommand: null });
		expect(effects).toEqual([{ type: "toast", level: "error", message: "pause failed" }]);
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
			type: "activeCrawlMissing",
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

		expect(reduce(state, { ...missing, crawlId: "crawl-2" }).state).toBe(state);
		const completed = active({ runPhase: "completed" });
		expect(reduce(completed, missing).state).toBe(completed);
	});

	test("clears command identity on matching completion and reports matching failures", () => {
		const pending = active({ pendingCommand: "stop" });
		expect(reduce(pending, { type: "commandSucceeded", kind: "start" }).state).toBe(pending);

		const failed = reduce(pending, {
			type: "commandFailed",
			kind: "stop",
			error: "pause rejected",
		});
		expect(failed.state).toMatchObject({ pendingCommand: null, runPhase: "running" });
		expect(failed.effects).toEqual([{ type: "toast", level: "error", message: "pause rejected" }]);
	});

	test.each([
		["stop", "pausing", true, true],
		["forceStop", "stopping", true, false],
		["forceStop", "pausing", false, true],
		["stop", "running", false, true],
		["stop", "stopping", false, false],
	] as const)(
		"reconciles a lost %s response with a %s snapshot",
		(kind, status, accepted, canForceStop) => {
			const pending = reduce(active(), { type: "commandStarted", kind }).state;
			const { state, effects } = reduce(pending, {
				type: "commandFailed",
				kind,
				error: "Timeout",
				recoveredSnapshot: { crawl: summary({ status }), results: [], pages: [], pageCount: 0 },
			});
			expect(state).toMatchObject({ pendingCommand: null, runPhase: status });
			expect(effects).toEqual(
				accepted ? [] : [{ type: "toast", level: "error", message: "Timeout" }],
			);
			expect(getCrawlCommandAvailability(state).canForceStop).toBe(canForceStop);
		},
	);

	test("uses durable state after an ambiguous force-stop failure", () => {
		const stopping = active({ pendingCommand: "forceStop" });
		const recovered = reduce(stopping, {
			type: "commandFailed",
			kind: "forceStop",
			error: "Only active crawls can be stopped",
			recoveredSnapshot: {
				crawl: summary({ status: "paused", resumable: true }),
				pages: [],
				results: [],
				pageCount: 0,
			},
		});

		expect(recovered.state).toMatchObject({ pendingCommand: null, runPhase: "paused" });
		expect(recovered.effects).toEqual([
			{ type: "toast", level: "error", message: "Only active crawls can be stopped" },
		]);
	});

	test("treats a durably recovered pause outcome as command success", () => {
		const recovered = reduce(active({ pendingCommand: "stop" }), {
			type: "commandFailed",
			kind: "stop",
			error: "request connection closed",
			recoveredSnapshot: {
				crawl: summary({ status: "paused", resumable: true }),
				pages: [],
				results: [],
				pageCount: 0,
			},
		});

		expect(recovered.state).toMatchObject({ pendingCommand: null, runPhase: "paused" });
		expect(recovered.effects).toEqual([]);
	});

	test("preserves the durable paused phase after the stop command resolves", () => {
		const paused = active({ pendingCommand: "stop", runPhase: "paused" });
		expect(reduce(paused, { type: "commandSucceeded", kind: "stop" }).state).toMatchObject({
			pendingCommand: null,
			runPhase: "paused",
		});
	});

	test("acceptance resets the previous run and uses the selected crawl's own sequence", () => {
		const prior = active({
			lastSequence: 80,
			logs: [{ id: 1, level: "info", message: "old" }],
			crawledPages: [page(9)],
			storedPageCount: 9,
			pendingCommand: "start",
		});
		const started = reduce(prior, {
			type: "crawlAccepted",
			kind: "start",
			data: summary({ id: "crawl-2", status: "starting" }),
		}).state;
		expect(started).toMatchObject({
			activeCrawlId: "crawl-2",
			lastSequence: 0,
			pendingCommand: "start",
			logs: [],
			crawledPages: [],
			storedPageCount: 0,
		});
		expect(reduce(started, { type: "commandSucceeded", kind: "start" }).state).toMatchObject({
			pendingCommand: null,
			runPhase: "starting",
		});
		const resumed = reduce(prior, {
			type: "crawlAccepted",
			kind: "resume",
			data: {
				crawl: summary({ id: "crawl-2", eventSequence: 9 }),
				pages: [page(3)],
				results: [],
				pageCount: 1,
			},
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

	test("accepts only newer events for the active, non-terminal crawl", () => {
		const state = active({ lastSequence: 2 });
		const wrongCrawl = reduce(state, {
			type: "sseEventReceived",
			envelope: event("crawl.log", { message: "wrong", level: "info" }, 3, "crawl-2"),
		}).state;
		const duplicate = reduce(state, {
			type: "sseEventReceived",
			envelope: event("crawl.log", { message: "duplicate", level: "info" }, 2),
		}).state;
		const accepted = reduce(state, {
			type: "sseEventReceived",
			envelope: event("crawl.log", { message: "accepted", level: "error" }, 3),
		}).state;

		expect(wrongCrawl).toBe(state);
		expect(duplicate).toBe(state);
		expect(accepted).toMatchObject({
			lastSequence: 3,
			logs: [{ id: 1, message: "accepted", level: "error" }],
		});
		expect(
			reduce(
				{ ...accepted, runPhase: "completed" },
				{
					type: "sseEventReceived",
					envelope: event("crawl.log", { message: "late", level: "info" }, 4),
				},
			).state,
		).toEqual({ ...accepted, runPhase: "completed" });
	});

	test("reconciles validated counter tuples monotonically and derives progress from queue telemetry", () => {
		const state = active({ runPhase: "starting", stats: counters(5) });
		const older = reduce(state, {
			type: "sseEventReceived",
			envelope: event("crawl.progress", {
				counters: counters(4),
				queue: { activeRequests: 1, queueLength: 2, elapsedTime: 8, pagesPerSecond: 0.5 },
				stopReason: null,
			}),
		}).state;
		expect(older.runPhase).toBe("running");
		expect(older.stats).toEqual(counters(5));
		expect(older.queueStats?.elapsedTime).toBe(8);
		expect(crawlProgress(older)).toBe(50);

		const newer = reduce(older, {
			type: "sseEventReceived",
			envelope: event(
				"crawl.progress",
				{
					counters: counters(6),
					queue: { activeRequests: 0, queueLength: 0, elapsedTime: 9, pagesPerSecond: 1 },
					stopReason: null,
				},
				2,
			),
		}).state;
		expect(newer.stats).toEqual(counters(6));
		expect(crawlProgress(newer)).toBe(60);
	});

	test("recovery restores discovery and issues without undoing a later live result", () => {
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
		const live = reduce(active(), {
			type: "sseEventReceived",
			envelope: event(
				"crawl.progress",
				{
					counters: { ...counters(3), successCount: 2, failureCount: 1 },
					queue: { activeRequests: 0, queueLength: 0, elapsedTime: 2, pagesPerSecond: 1 },
					stopReason: null,
					result: failure,
				},
				4,
			),
		}).state;
		const next = reduce(live, {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				crawl: summary({ eventSequence: 3, counters: counters(2) }),
				pages: [page(1), page(2)],
				pageCount: 2,
				results: [root, child],
			},
		}).state;
		expect(next.results).toEqual([root, child, failure]);
		const repeated = reduce(next, {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				crawl: summary({ eventSequence: 4, counters: live.stats }),
				pages: [page(1), page(2)],
				pageCount: 2,
				results: [root, child, failure],
			},
		}).state;
		expect(repeated.results).toEqual(next.results);
		expect(next.lastSequence).toBe(4);
	});

	test("merges durable recovery by page identity without downgrading live data", () => {
		const state = active({
			lastSequence: 2,
			crawledPages: [page(2, "Live title")],
			storedPageCount: 2,
		});
		const next = reduce(state, {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				crawl: summary({ eventSequence: 3, counters: counters(2) }),
				pages: [page(2, "Durable summary"), page(1)],
				results: [],
				pageCount: 3,
			},
		}).state;

		expect(next.crawledPages.map(({ id, title }) => ({ id, title }))).toEqual([
			{ id: 2, title: "Live title" },
			{ id: 1, title: "Page 1" },
		]);
		expect(next.storedPageCount).toBe(3);
		expect(next.lastSequence).toBe(3);
	});

	test("accepts a newer durable terminal state after a local pause", () => {
		const next = reduce(active({ runPhase: "paused", lastSequence: 2 }), {
			type: "crawlRecoverySnapshotSynchronized",
			snapshot: {
				pages: [],
				results: [],
				pageCount: 0,
				crawl: summary({
					status: "completed",
					eventSequence: 3,
					counters: counters(3),
					completedAt: "2026-01-01T00:00:03.000Z",
				}),
			},
		}).state;

		expect(crawlProgress(next)).toBe(100);
		expect(next).toMatchObject({
			runPhase: "completed",
			lastSequence: 3,
			stats: counters(3),
		});
	});

	test.each([
		["stop", "crawl.completed", "completed", { counters: counters(3) }],
		["stop", "crawl.stopped", "stopped", { stopReason: "forced", counters: counters(3) }],
		["forceStop", "crawl.stopped", "stopped", { stopReason: "forced", counters: counters(3) }],
		["stop", "crawl.failed", "failed", { error: "broken", counters: counters(3) }],
	] as const)("settles %s on %s authoritatively", (pendingCommand, type, phase, payload) => {
		const transition = reduce(active({ pendingCommand }), {
			type: "sseEventReceived",
			envelope: event(type, payload),
		});
		expect(crawlProgress(transition.state)).toBe(100);
		expect(transition.state).toMatchObject({
			runPhase: phase,
			pendingCommand: null,
			stats: counters(3),
		});
		const stopReason =
			"stopReason" in payload ? payload.stopReason : "error" in payload ? payload.error : null;
		expect(transition.state.stopReason).toBe(stopReason);
		if (stopReason) expect(transition.effects[0]?.message).toBe(stopReason);
		expect(transition.effects).toEqual([
			expect.objectContaining({
				type: "toast",
				level: phase === "failed" ? "error" : phase === "stopped" ? "info" : "success",
			}),
		]);
	});

	test.each([
		[1, 0, "error", "No pages saved. 1 failed."],
		[2, 1, "error", "No pages saved. 2 failed, 1 skipped."],
		[0, 1, "info", "The crawler skipped every page."],
	] as const)(
		"reports %i failed and %i skipped without a success toast",
		(failureCount, skippedCount, level, message) => {
			const transition = reduce(active(), {
				type: "sseEventReceived",
				envelope: event("crawl.completed", {
					counters: {
						...counters(),
						pagesScanned: failureCount + skippedCount,
						failureCount,
						skippedCount,
					},
				}),
			});
			expect(transition.state.runPhase).toBe("completed");
			expect(transition.effects).toEqual([
				expect.objectContaining({ type: "toast", level, message }),
			]);
		},
	);

	test("settles pauses without forcing terminal progress", () => {
		const transition = reduce(active({ pendingCommand: "stop" }), {
			type: "sseEventReceived",
			envelope: event("crawl.paused", { stopReason: null, counters: counters(2) }),
		});
		expect(transition.state).toMatchObject({
			runPhase: "paused",
			pendingCommand: null,
			stats: counters(2),
		});
	});

	test.each([
		["crawl.failed", { error: "", counters: counters() }, "Crawl failed"],
		["crawl.stopped", { stopReason: "", counters: counters() }, "Crawler stopped"],
		[
			"crawl.paused",
			{ stopReason: null, counters: counters() },
			"Crawl paused. Resume it from saved sessions.",
		],
		["crawl.paused", { stopReason: "User paused", counters: counters() }, "User paused"],
	] as const)("the %s notice gives the reason or a fallback", (type, payload, message) => {
		expect(
			reduce(active(), { type: "sseEventReceived", envelope: event(type, payload) }).effects,
		).toEqual([{ type: "toast", level: type === "crawl.failed" ? "error" : "info", message }]);
	});

	test("a second pause acknowledgement updates the reason without notifying twice", () => {
		const next = reduce(active({ runPhase: "paused" }), {
			type: "sseEventReceived",
			envelope: event("crawl.paused", { counters: counters(1), stopReason: "Paused by user" }),
		});
		expect(next.state.stopReason).toBe("Paused by user");
		expect(next.effects).toEqual([]);
	});

	test("bounds logs", () => {
		let state = active();
		for (let index = 0; index <= UI_LIMITS.MAX_LOGS; index += 1) {
			state = reduce(state, {
				type: "logAppended",
				message: `log ${index}`,
				level: "info",
			}).state;
		}
		expect(state.logs).toHaveLength(UI_LIMITS.MAX_LOGS);
		expect(state.logs[0]?.message).toBe(`log ${UI_LIMITS.MAX_LOGS}`);
	});

	test.each([
		[true, false, 1],
		[true, true, 0],
		[false, false, 0],
	] as const)(
		"a run requested with dynamic=%p that starts with dynamicRendering=%p emits %p static-fallback warnings",
		(dynamic, dynamicRendering, warnings) => {
			const transition = reduce(
				active({ runPhase: "starting", activeCrawlOptions: { ...options, dynamic } }),
				{
					type: "sseEventReceived",
					envelope: event("crawl.started", {
						target: options.target,
						resume: false,
						dynamicRendering,
					}),
				},
			);
			expect(transition.state.runPhase).toBe("running");
			if (warnings) expect(transition.effects[0]?.message).toContain("JavaScript");
			expect(
				transition.effects.filter(
					(effect) => effect.type === "toast" && effect.level === "warning",
				),
			).toHaveLength(warnings);
		},
	);

	test.each(["resume", "delete", "start"] as const)(
		"a paused snapshot cannot release %s",
		(kind) => {
			const pending = reduce(active({ runPhase: "paused", lastSequence: 5 }), {
				type: "commandStarted",
				kind,
			}).state;
			const recovered = reduce(pending, {
				type: "crawlRecoverySnapshotSynchronized",
				snapshot: {
					crawl: summary({ status: "paused", eventSequence: 5 }),
					pages: [],
					results: [],
					pageCount: 0,
				},
			}).state;
			expect(recovered.pendingCommand).toBe(kind);
			expect(canStartCommand(recovered, "start")).toBe(false);
			const failed = reduce(recovered, { type: "commandFailed", kind, error: "offline" }).state;
			expect(canStartCommand(failed, "start")).toBe(true);
			expect(failed.resumableSessions.error).toBe(kind === "start" ? null : "offline");
		},
	);

	test("a live settlement cannot cancel deletion of a saved session", () => {
		const pending = reduce(active(), { type: "commandStarted", kind: "delete" }).state;
		const settled = reduce(pending, {
			type: "sseEventReceived",
			envelope: event("crawl.completed", { counters: counters() }),
		}).state;
		expect(settled).toMatchObject({ runPhase: "completed", pendingCommand: "delete" });
	});

	test("serializes resumable-session mutation and removes deleted state", () => {
		const session = {
			...summary({ id: "paused-1", counters: counters(2) }),
			status: "paused" as const,
			resumable: true as const,
		};
		let state = reduce(createInitialCrawlControllerState(), {
			type: "resumableSessionsLoaded",
			sessions: [session],
		}).state;
		const loading = {
			...state,
			resumableSessions: { ...state.resumableSessions, isLoading: true },
		};
		const resuming = reduce(loading, {
			type: "commandStarted",
			kind: "resume",
		}).state;
		expect(resuming.resumableSessions.isLoading).toBe(false);
		state = reduce(loading, { type: "commandStarted", kind: "delete" }).state;
		expect(state.resumableSessions.isLoading).toBe(false);
		expect(reduce(state, { type: "commandStarted", kind: "resume" }).state).toBe(state);
		state = reduce(state, { type: "resumableSessionDeleted", sessionId: session.id }).state;
		state = reduce(state, { type: "commandSucceeded", kind: "delete" }).state;
		expect(state).toMatchObject({ pendingCommand: null, resumableSessions: { items: [] } });
	});

	test("active session deletion uses the live-state reset policy", () => {
		const sessionId = "crawl-1";
		const state = active({
			lastSequence: 8,
			stats: counters(7),
			queueStats: { activeRequests: 1, queueLength: 2, elapsedTime: 3, pagesPerSecond: 1 },
			crawledPages: [page(1)],
			storedPageCount: 1,
			logs: [{ id: 1, message: "running", level: "info" }],
			searchQuery: "needle",
			resumableSessions: {
				items: [
					{
						...summary({ id: sessionId, counters: counters(7) }),
						status: "paused",
						resumable: true,
					},
				],
				isLoading: false,
				error: null,
			},
		});

		const deleted = reduce(state, { type: "resumableSessionDeleted", sessionId }).state;

		expect(crawlProgress(deleted)).toBe(0);
		expect(deleted).toMatchObject({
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
});
