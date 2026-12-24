import { expect, test } from "bun:test";
import type { CrawlControllerAction } from "../crawlControllerReducer";
import {
	canStartCommand,
	displayedRunPhase,
	getCrawlCommandAvailability,
} from "../crawlControllerState";
import {
	active,
	counters,
	errorNotice,
	failed,
	options,
	page,
	progressed,
	received,
	recovered,
	reduce,
	requested,
	snapshot,
	started,
} from "./reducerFixture";

// What a tab shows and offers from the moment a pause or force stop is asked for until it is proved.

test.each(["stop", "forceStop"] as const)("late telemetry cannot undo a %s request", (kind) => {
	let { state } = reduce(active({ runPhase: "starting" }), requested(kind));
	const phase = kind === "stop" ? "pausing" : "stopping";
	const updates: CrawlControllerAction[] = [
		started(),
		received("crawl.page", { ...page(7), pageCount: 1 }, 2),
		progressed(3, 1),
		recovered({ eventSequence: 3, counters: counters(1) }, { pages: [page(7)], pageCount: 1 }),
	];
	for (const action of updates) {
		const transition = reduce(state, action);
		state = transition.state;
		expect(state.pendingCommand).toBe(kind);
		expect(displayedRunPhase(state)).toBe(phase);
		expect(transition.effects).toEqual([]);
	}
	expect(state).toMatchObject({
		crawledPages: [page(7)],
		storedPageCount: 1,
		lastSequence: 3,
		stats: counters(1),
	});
	expect(state.logs[0]?.message).toContain(options.target);
	for (const obsolete of [
		failed("resume", "late"),
		{ type: "commandSucceeded", kind: "start" } as const,
	])
		expect(reduce(state, obsolete)).toEqual({ state, effects: [] });
});

test("only a force stop can take the place of another command, and only of a pause", () => {
	const starting = active({ pendingCommand: "start" });
	expect(canStartCommand(starting, "forceStop")).toBe(false);
	const pausing = reduce(active(), requested("stop")).state;
	expect(pausing.pendingCommand).toBe("stop");
	expect(displayedRunPhase(pausing)).toBe("pausing");
	for (const kind of ["delete", "resume", "start", "stop"] as const)
		expect(reduce(pausing, requested(kind)).state).toBe(pausing);

	expect(canStartCommand(pausing, "forceStop")).toBe(true);
	const stopping = reduce(pausing, requested("forceStop")).state;
	expect(stopping.pendingCommand).toBe("forceStop");
	expect(displayedRunPhase(stopping)).toBe("stopping");
	expect(getCrawlCommandAvailability(stopping).canForceStop).toBe(false);
});

test.each([
	["stop", "starting", { canPause: true, canForceStop: true }],
	["forceStop", "running", { canPause: true, canForceStop: true }],
	["forceStop", "pausing", { canPause: false, canForceStop: true }],
] as const)(
	"a failed %s returns to the %s phase that the server proved",
	(kind, runPhase, controls) => {
		const { state, effects } = reduce(
			active({ runPhase }),
			requested(kind),
			failed(kind, "offline"),
		);
		expect(state.pendingCommand).toBeNull();
		expect(displayedRunPhase(state)).toBe(runPhase);
		expect(getCrawlCommandAvailability(state)).toMatchObject(controls);
		expect(effects).toEqual([errorNotice("offline")]);
	},
);

test.each([
	["stop", "pausing", true, true],
	["stop", "paused", true, false],
	["stop", "running", false, true],
	["stop", "stopping", false, false],
	["forceStop", "stopping", true, false],
	["forceStop", "stopped", true, false],
	["forceStop", "pausing", false, true],
	["forceStop", "paused", false, false],
] as const)(
	"a lost answer to %s is settled by a %s snapshot",
	(kind, status, accepted, canForceStop) => {
		const { state, effects } = reduce(
			active(),
			requested(kind),
			failed(kind, "Timeout", snapshot({ status })),
		);
		expect(state).toMatchObject({ pendingCommand: null, runPhase: status });
		expect(effects).toEqual(accepted ? [] : [errorNotice("Timeout")]);
		expect(getCrawlCommandAvailability(state).canForceStop).toBe(canForceStop);
	},
);

test.each([
	["stop", "pausing"],
	["forceStop", "stopping"],
] as const)(
	"an accepted %s stays %s when live events overtake the snapshot that proves it",
	(kind, status) => {
		const { state, effects } = reduce(
			active({ stats: counters(4) }),
			progressed(5),
			requested(kind),
			failed(kind, "Timeout", snapshot({ status, eventSequence: 3, counters: counters(2) })),
		);
		expect(displayedRunPhase(state)).toBe(status);
		expect(effects).toEqual([]);
		expect(getCrawlCommandAvailability(state).canPause).toBe(false);
		expect(state).toMatchObject({ lastSequence: 5, stats: counters(4) });
		expect(displayedRunPhase(reduce(state, progressed(6)).state)).toBe(status);
	},
);

test("a stale snapshot cannot settle a stop of a newer run", () => {
	const { state, effects } = reduce(
		active({ lastSequence: 10, pendingCommand: "stop" }),
		failed("stop", "pause failed", snapshot({ status: "paused", eventSequence: 9 })),
	);
	expect(state).toMatchObject({ runPhase: "running", lastSequence: 10, pendingCommand: null });
	expect(effects).toEqual([errorNotice("pause failed")]);
});

test("a force stop from another tab replaces the pause this tab was showing", () => {
	const pausing = reduce(active(), recovered({ status: "pausing", eventSequence: 1 })).state;
	expect(displayedRunPhase(pausing)).toBe("pausing");
	const stopping = reduce(pausing, recovered({ status: "stopping", eventSequence: 1 })).state;
	expect(displayedRunPhase(stopping)).toBe("stopping");
	expect(getCrawlCommandAvailability(stopping).canForceStop).toBe(false);
});

test.each(["pausing", "stopping"] as const)(
	"a crawl that is %s does not run again because its last pages finish",
	(status) => {
		let { state } = reduce(active(), recovered({ status, eventSequence: 4 }));
		// The status changes without an event, so an older read can carry the same sequence.
		for (const late of [recovered({ status: "running", eventSequence: 4 }), progressed(5)]) {
			state = reduce(state, late).state;
			expect(displayedRunPhase(state)).toBe(status);
			expect(getCrawlCommandAvailability(state).canPause).toBe(false);
		}
	},
);

test("a late snapshot from before the pause cannot bring back an active phase", () => {
	const { state } = reduce(
		active(),
		received("crawl.paused", { stopReason: null, counters: counters() }, 6),
		recovered({ status: "pausing", eventSequence: 5 }),
	);
	expect(state.runPhase).toBe("paused");
});

test.each<[string, CrawlControllerAction]>([
	["snapshot", recovered({ status: "running", eventSequence: 9 })],
	["started event", started(9)],
])("a %s shows that another tab paused and resumed the crawl", (_, evidence) => {
	const { state } = reduce(active(), recovered({ status: "pausing", eventSequence: 4 }), evidence);
	expect(displayedRunPhase(state)).toBe("running");
	expect(getCrawlCommandAvailability(state).canPause).toBe(true);
});

test.each([
	["running", 20],
	["running", 18],
	["starting", 18],
	["paused", 17],
] as const)(
	"a %s snapshot at event %i shows the resumed crawl although event 20 arrived first",
	(status, eventSequence) => {
		const { state } = reduce(
			active(),
			recovered({ status: "pausing", eventSequence: 5 }),
			progressed(20),
			recovered({ status, eventSequence }),
		);
		expect(displayedRunPhase(state)).toBe("running");
		expect(getCrawlCommandAvailability(state).canPause).toBe(true);
		expect(state.lastSequence).toBe(20);
	},
);

test("a snapshot from before a resume cannot bring the pause back", () => {
	const { state } = reduce(
		active(),
		started(12),
		recovered({ status: "pausing", eventSequence: 8 }),
	);
	expect(displayedRunPhase(state)).toBe("running");
	expect(getCrawlCommandAvailability(state).canPause).toBe(true);
});
