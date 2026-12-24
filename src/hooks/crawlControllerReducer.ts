import type {
	CrawlCounters,
	CrawlEventEnvelope,
	CrawlOptions,
	CrawlRecoverySnapshot,
	CrawlResult,
	CrawlStatus,
	CrawlSummary,
	ResumableSessionSummary,
	SettledCrawlEventType,
} from "../../shared/contracts/index.js";
import { crawlOptionsEqual } from "../../shared/contracts/index.js";
import type { CrawledPage, QueueStats } from "../../shared/contracts/pageData.js";
import { TOAST_DEFAULTS, UI_LIMITS } from "../constants";
import {
	advancePhase,
	type CommandKind,
	type ControllerLog,
	type CrawlControllerState,
	canStartCommand,
	completedCrawlNotice,
	createInitialCrawlControllerState,
	INITIAL_CRAWL_OPTIONS,
	isActiveRunPhase,
	isSavedMutation,
	isTerminalRunPhase,
	type ResumableSessionsState,
	type RunPhase,
} from "./crawlControllerState";

type ResumableSessionsAction =
	| { type: "resumableSessionsLoading" }
	| { type: "resumableSessionsLoaded"; sessions: ResumableSessionSummary[] }
	| { type: "resumableSessionsFailed"; error: string };

export type CrawlControllerAction =
	| { type: "crawlOptionsChanged"; crawlOptions: CrawlOptions }
	| { type: "searchChanged"; searchQuery: string }
	| { type: "logsCleared" }
	| { type: "logAppended"; message: string; level: ControllerLog["level"] }
	| { type: "crawlRecoverySnapshotSynchronized"; snapshot: CrawlRecoverySnapshot }
	| { type: "commandStarted"; kind: CommandKind }
	| { type: "commandSucceeded"; kind: CommandKind }
	| {
			type: "commandFailed";
			kind: CommandKind;
			error: string;
			recoveredSnapshot?: CrawlRecoverySnapshot;
	  }
	| { type: "crawlAccepted"; kind: "start"; data: CrawlSummary | CrawlRecoverySnapshot }
	| { type: "crawlAccepted"; kind: "resume"; data: CrawlRecoverySnapshot }
	| { type: "sseEventReceived"; envelope: CrawlEventEnvelope }
	/** The server has no such crawl anymore, because another tab deleted it for example. */
	| { type: "crawlMissing"; crawlId: string; reason: string }
	| { type: "resumableSessionDeleted" | "resumableSessionUnavailable"; sessionId: string }
	| ResumableSessionsAction;

export type ControllerEffect = {
	type: "toast";
	level: "success" | "error" | "info" | "warning";
	message: string;
	timeout?: number;
};

export interface ControllerStateTransition {
	state: CrawlControllerState;
	effects: ControllerEffect[];
}

// A settled run acknowledges a stop, never another operation started since the snapshot.
function afterSettlement(kind: CommandKind | null) {
	return kind === "stop" || kind === "forceStop" ? null : kind;
}

function reconcileMonotonicStats(current: CrawlCounters, counters: CrawlCounters): CrawlCounters {
	// Crawl counters are one validated tuple: pagesScanned equals the sum of its
	// outcome counters. Select the newer tuple as a unit instead of constructing
	// an invalid mixture from independently maximized fields.
	return counters.pagesScanned > current.pagesScanned ? counters : current;
}

function withoutEffects(state: CrawlControllerState): ControllerStateTransition {
	return { state, effects: [] };
}

/** Events and snapshots both report whether the run renders. The first one to deny it is passed on. */
function reportRendering(
	state: CrawlControllerState,
	dynamicRendering: boolean,
): ControllerStateTransition {
	if (dynamicRendering || !state.activeCrawlOptions?.dynamic || state.staticFallbackNoticed) {
		return withoutEffects(state);
	}
	return {
		state: { ...state, staticFallbackNoticed: true },
		effects: [
			{
				type: "toast",
				level: "warning",
				message: "Tip: Try disabling JavaScript crawling in settings for better performance",
				timeout: TOAST_DEFAULTS.LONG_TIMEOUT,
			},
		],
	};
}

function appendLog(
	state: CrawlControllerState,
	message: string,
	level: ControllerLog["level"],
): CrawlControllerState {
	return {
		...state,
		logs: [{ id: (state.logs[0]?.id ?? 0) + 1, message, level }, ...state.logs].slice(
			0,
			UI_LIMITS.MAX_LOGS,
		),
	};
}

// A snapshot or settlement has counters but no queue sample. Never count the same
// work as both scanned and outstanding, or show requests running after settlement.
function retainedQueueStats(
	state: CrawlControllerState,
	stats: CrawlCounters,
	phase: RunPhase,
): QueueStats | null {
	const queue = state.queueStats;
	if (!queue || state.stats.pagesScanned !== stats.pagesScanned) return null;
	if (!isActiveRunPhase(phase) && queue.activeRequests > 0) return null;
	if (isTerminalRunPhase(phase) && queue.queueLength > 0) return null;
	return queue;
}

/** Applies a reported phase unless the state already knows a later one. */
function reportPhase(
	state: CrawlControllerState,
	reported: RunPhase,
	sequence: number,
): CrawlControllerState {
	if (sequence < state.phaseSequence) return state;
	// Active phases change without an event, so two of them can share a sequence. An earlier
	// phase past that sequence belongs to a later run of this crawl.
	const isSameRun = sequence === state.phaseSequence && isActiveRunPhase(reported);
	return {
		...state,
		runPhase: isSameRun ? advancePhase(state.runPhase, reported) : reported,
		phaseSequence: sequence,
	};
}

function synchronizeCrawlSummary(
	state: CrawlControllerState,
	crawl: CrawlRecoverySnapshot["crawl"],
): CrawlControllerState {
	if (isTerminalRunPhase(state.runPhase)) return state;
	const reported = runPhaseFromCrawlStatus(crawl.status);
	if (crawl.eventSequence < state.lastSequence) {
		// A later event outdates the counters. It also proves that the crawl has started, or runs
		// again after a pause, but says nothing about a stop that is under way.
		return reportPhase(state, advancePhase(reported, "running"), crawl.eventSequence);
	}
	const next = reportPhase(state, reported, crawl.eventSequence);
	const isSettled = !isActiveRunPhase(reported);
	const stats = isSettled ? crawl.counters : reconcileMonotonicStats(state.stats, crawl.counters);
	return {
		...next,
		activeCrawlOptions: crawl.options,
		stopReason: crawl.stopReason,
		queueStats: retainedQueueStats(state, stats, next.runPhase),
		stats,
		pendingCommand: isSettled ? afterSettlement(state.pendingCommand) : state.pendingCommand,
		lastSequence: crawl.eventSequence,
	};
}

function runPhaseFromCrawlStatus(status: CrawlStatus): RunPhase {
	return status === "pending" ? "starting" : status;
}

function applySettledEvent(
	state: CrawlControllerState,
	event: Extract<CrawlEventEnvelope, { type: SettledCrawlEventType }>,
): ControllerStateTransition {
	const stats = event.payload.counters;
	function settle(
		runPhase: "completed" | "failed" | "stopped" | "paused",
		stopReason: string | null,
		toast?: ControllerEffect,
	): ControllerStateTransition {
		return {
			state: {
				...state,
				stats,
				queueStats: retainedQueueStats(state, stats, runPhase),
				runPhase,
				phaseSequence: event.sequence,
				stopReason,
				pendingCommand: afterSettlement(state.pendingCommand),
			},
			effects: toast ? [toast] : [],
		};
	}
	switch (event.type) {
		case "crawl.completed": {
			const { level, message } = completedCrawlNotice(stats);
			return settle("completed", null, {
				type: "toast",
				level,
				message,
				timeout: TOAST_DEFAULTS.LONG_TIMEOUT,
			});
		}
		case "crawl.failed": {
			const { error } = event.payload;
			return settle("failed", error, {
				type: "toast",
				level: "error",
				message: error || "Crawl failed",
			});
		}
		case "crawl.stopped": {
			const { stopReason } = event.payload;
			return settle("stopped", stopReason, {
				type: "toast",
				level: "info",
				message: stopReason || "Crawler stopped",
			});
		}
		case "crawl.paused": {
			const { stopReason } = event.payload;
			return settle(
				"paused",
				stopReason,
				state.runPhase === "paused"
					? undefined
					: {
							type: "toast",
							level: "info",
							message: stopReason ?? "Crawl paused. Resume it from saved sessions.",
						},
			);
		}
	}
}

function assertNever(value: never): never {
	throw new Error(`Unhandled value: ${String(value)}`);
}

function applySseEvent(
	state: CrawlControllerState,
	envelope: CrawlEventEnvelope,
): ControllerStateTransition {
	if (
		state.activeCrawlId !== envelope.crawlId ||
		isTerminalRunPhase(state.runPhase) ||
		envelope.sequence <= state.lastSequence
	) {
		return withoutEffects(state);
	}

	const nextStateBase: CrawlControllerState = {
		...state,
		lastSequence: envelope.sequence,
	};

	switch (envelope.type) {
		case "crawl.started": {
			const { target, resume, dynamicRendering } = envelope.payload;
			const running = appendLog(
				{
					...nextStateBase,
					// No snapshot shows a run stopping before this event, so a later phase here is left from an earlier run.
					runPhase: "running",
					phaseSequence: envelope.sequence,
					stopReason: null,
				},
				resume
					? `[Resume] Crawl runtime resumed for ${target}`
					: `[Crawler] Crawl started for ${target}`,
				"info",
			);
			return reportRendering(running, dynamicRendering);
		}
		case "crawl.log":
			return withoutEffects(
				appendLog(nextStateBase, envelope.payload.message, envelope.payload.level),
			);
		case "crawl.page": {
			const { pageCount, ...page } = envelope.payload;
			const crawledPages = mergeCrawledPages([page], nextStateBase.crawledPages);
			return withoutEffects({
				...nextStateBase,
				crawledPages,
				storedPageCount: Math.max(nextStateBase.storedPageCount, pageCount),
			});
		}
		case "crawl.progress": {
			const nextQueue = envelope.payload.queue;
			const nextStats = reconcileMonotonicStats(nextStateBase.stats, envelope.payload.counters);

			return withoutEffects({
				...nextStateBase,
				queueStats: nextQueue,
				results: envelope.payload.result
					? [...state.results, envelope.payload.result]
					: state.results,
				stopReason: envelope.payload.stopReason,
				stats: nextStats,
				runPhase: advancePhase(state.runPhase, "running"),
			});
		}
		case "crawl.completed":
		case "crawl.stopped":
		case "crawl.failed":
		case "crawl.paused":
			return applySettledEvent(nextStateBase, envelope);
		default:
			return assertNever(envelope);
	}
}

// SQLite returns the complete prefix in commit order. SSE is ordered and
// sequence-checked, so only live completions after that prefix belong at the end.
function recoverResults(current: CrawlResult[], snapshot: CrawlResult[]) {
	const recorded = new Set(snapshot.map(({ url }) => url));
	return [...snapshot, ...current.filter(({ url }) => !recorded.has(url))];
}

function mergeCrawledPages(incoming: CrawledPage[], existing: CrawledPage[]): CrawledPage[] {
	const identities = new Set<number>();
	const pages: CrawledPage[] = [];
	for (const page of [...incoming, ...existing]) {
		if (identities.has(page.id)) continue;
		identities.add(page.id);
		pages.push(page);
	}
	return pages.sort((left, right) => right.id - left.id).slice(0, UI_LIMITS.MAX_PAGE_BUFFER);
}

function resetLiveState(state: CrawlControllerState): CrawlControllerState {
	return {
		...createInitialCrawlControllerState(),
		crawlOptions: state.crawlOptions,
		resumableSessions: state.resumableSessions,
		pendingCommand: state.pendingCommand,
	};
}

function removeResumableSession(
	sessions: ResumableSessionsState,
	sessionId: string,
): ResumableSessionsState {
	return {
		...sessions,
		items: sessions.items.filter((session) => session.id !== sessionId),
		isLoading: false,
	};
}

function synchronizeSnapshot(
	state: CrawlControllerState,
	snapshot: CrawlRecoverySnapshot,
): ControllerStateTransition {
	const { crawl, pages, pageCount, results, dynamicRendering } = snapshot;
	if (state.activeCrawlId !== crawl.id) return withoutEffects(state);

	const synchronizedState = synchronizeCrawlSummary(state, crawl);

	// Durable snapshots contain summary projections. Existing live page
	// payloads carry richer fields for the same persisted page identity and
	// must not be downgraded when the snapshot fills gaps in live delivery.
	return reportRendering(
		{
			...synchronizedState,
			crawledPages: mergeCrawledPages(synchronizedState.crawledPages, pages),
			results: recoverResults(state.results, results),
			storedPageCount: Math.max(synchronizedState.storedPageCount, pageCount),
		},
		dynamicRendering,
	);
}

function acceptCrawl(
	state: CrawlControllerState,
	{ data, kind }: Extract<CrawlControllerAction, { type: "crawlAccepted" }>,
): ControllerStateTransition {
	const crawl = "crawl" in data ? data.crawl : data;
	const next = resetLiveState(state);
	next.activeCrawlId = crawl.id;
	if (kind === "resume") {
		// Restore the session as the next launch's defaults only if there is no separate draft.
		if (crawlOptionsEqual(state.crawlOptions, state.activeCrawlOptions ?? INITIAL_CRAWL_OPTIONS)) {
			next.crawlOptions = crawl.options;
		}
		next.resumableSessions = removeResumableSession(state.resumableSessions, crawl.id);
	}
	return "crawl" in data
		? synchronizeSnapshot(next, data)
		: withoutEffects(synchronizeCrawlSummary(next, crawl));
}

function reduceState(
	state: CrawlControllerState,
	action: Exclude<
		CrawlControllerAction,
		{
			type:
				| "sseEventReceived"
				| "commandFailed"
				| "crawlRecoverySnapshotSynchronized"
				| "crawlAccepted";
		}
	>,
): CrawlControllerState {
	switch (action.type) {
		case "crawlOptionsChanged":
			return { ...state, crawlOptions: action.crawlOptions };
		case "searchChanged":
			return { ...state, searchQuery: action.searchQuery };
		case "logsCleared":
			return { ...state, logs: [] };
		case "logAppended":
			return appendLog(state, action.message, action.level);
		case "commandStarted":
			if (!canStartCommand(state, action.kind)) return state;
			return {
				...state,
				pendingCommand: action.kind,
				resumableSessions: isSavedMutation(action.kind)
					? { ...state.resumableSessions, isLoading: false, error: null }
					: state.resumableSessions,
			};
		case "commandSucceeded":
			return state.pendingCommand === action.kind ? { ...state, pendingCommand: null } : state;
		case "crawlMissing": {
			const next = {
				...state,
				resumableSessions: removeResumableSession(state.resumableSessions, action.crawlId),
			};
			if (state.activeCrawlId !== action.crawlId || isTerminalRunPhase(state.runPhase)) return next;
			return {
				...next,
				runPhase: "stopped",
				stopReason: action.reason,
				queueStats: retainedQueueStats(state, state.stats, "stopped"),
				pendingCommand: afterSettlement(state.pendingCommand),
			};
		}
		case "resumableSessionUnavailable":
		case "resumableSessionDeleted": {
			const nextState =
				action.type === "resumableSessionDeleted" && state.activeCrawlId === action.sessionId
					? resetLiveState(state)
					: state;
			return {
				...nextState,
				resumableSessions: removeResumableSession(nextState.resumableSessions, action.sessionId),
			};
		}
		case "resumableSessionsLoading":
			return {
				...state,
				resumableSessions: { ...state.resumableSessions, isLoading: true, error: null },
			};
		case "resumableSessionsLoaded":
			return {
				...state,
				resumableSessions: { items: action.sessions, isLoading: false, error: null },
			};
		case "resumableSessionsFailed":
			return {
				...state,
				resumableSessions: { ...state.resumableSessions, isLoading: false, error: action.error },
			};
		default:
			return assertNever(action);
	}
}

/** The answer to a stop can get lost although the server accepted it. The phase then proves it. */
function isStopInEffect(kind: CommandKind, runPhase: RunPhase): boolean {
	if (kind === "stop") return runPhase === "pausing" || !isActiveRunPhase(runPhase);
	return kind === "forceStop" && (runPhase === "stopping" || isTerminalRunPhase(runPhase));
}

function applyCommandFailed(
	state: CrawlControllerState,
	action: Extract<CrawlControllerAction, { type: "commandFailed" }>,
): ControllerStateTransition {
	if (state.pendingCommand !== action.kind) return withoutEffects(state);
	const { state: next, effects } = action.recoveredSnapshot
		? synchronizeSnapshot(state, action.recoveredSnapshot)
		: withoutEffects(state);
	return {
		state: {
			...next,
			resumableSessions: isSavedMutation(action.kind)
				? { ...next.resumableSessions, error: action.error }
				: next.resumableSessions,
			pendingCommand: null,
		},
		effects: isStopInEffect(action.kind, next.runPhase)
			? effects
			: [...effects, { type: "toast", level: "error", message: action.error }],
	};
}

export function crawlControllerReducer(
	state: CrawlControllerState,
	action: CrawlControllerAction,
): ControllerStateTransition {
	switch (action.type) {
		case "sseEventReceived":
			return applySseEvent(state, action.envelope);
		case "crawlRecoverySnapshotSynchronized":
			return synchronizeSnapshot(state, action.snapshot);
		case "crawlAccepted":
			return acceptCrawl(state, action);
		case "commandFailed":
			return applyCommandFailed(state, action);
		default:
			return withoutEffects(reduceState(state, action));
	}
}
