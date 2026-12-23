import type {
	ActiveCrawlStatus,
	CrawlCounters,
	CrawlEventEnvelope,
	CrawlEventMap,
	CrawlOptions,
	CrawlRecoverySnapshot,
	CrawlResult,
	CrawlStatus,
	CrawlSummary,
	ResumableSessionSummary,
	SettledCrawlEventType,
} from "../../shared/contracts/index.js";
import {
	crawlOptionsEqual,
	createEmptyCrawlCounters,
	isActiveCrawlStatus,
	isTerminalCrawlStatus,
} from "../../shared/contracts/index.js";
import type { CrawledPage, QueueStats } from "../../shared/contracts/pageData.js";
import { TOAST_DEFAULTS, UI_LIMITS } from "../constants";

export type ConnectionState = "connecting" | "connected" | "disconnected";

export type RunPhase = Exclude<CrawlStatus, "pending"> | "idle";

export type ActiveRunPhase = Exclude<ActiveCrawlStatus, "pending">;

export type CommandKind = "start" | "stop" | "forceStop" | "resume" | "delete";

export function isSavedMutation(kind: CommandKind | null): boolean {
	return kind === "resume" || kind === "delete";
}

// A settled run acknowledges a stop, never another operation started since the snapshot.
function afterSettlement(kind: CommandKind | null) {
	return kind === "stop" || kind === "forceStop" ? null : kind;
}

export interface ResumableSessionsState {
	items: ResumableSessionSummary[];
	isLoading: boolean;
	error: string | null;
}

export type ControllerLog = CrawlEventMap["crawl.log"] & { id: number };

export interface CrawlControllerState {
	crawlOptions: CrawlOptions;
	activeCrawlOptions: CrawlOptions | null;
	activeCrawlId: string | null;
	/** The last phase a snapshot or event proved. `displayedRunPhase` adds a stop that is still pending. */
	runPhase: RunPhase;
	stats: CrawlCounters;
	results: CrawlResult[];
	stopReason: string | null;
	queueStats: QueueStats | null;
	crawledPages: CrawledPage[];
	storedPageCount: number;
	logs: ControllerLog[];
	searchQuery: string;
	resumableSessions: ResumableSessionsState;
	lastSequence: number;
	pendingCommand: CommandKind | null;
}

export interface CrawlCommandAvailability {
	canStart: boolean;
	canPause: boolean;
	canForceStop: boolean;
	isCrawling: boolean;
}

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

export const INITIAL_CRAWL_OPTIONS: CrawlOptions = {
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
};

export function createInitialCrawlControllerState(): CrawlControllerState {
	return {
		crawlOptions: INITIAL_CRAWL_OPTIONS,
		activeCrawlOptions: null,
		activeCrawlId: null,
		runPhase: "idle",
		stats: createEmptyCrawlCounters(),
		results: [],
		stopReason: null,
		queueStats: null,
		crawledPages: [],
		storedPageCount: 0,
		logs: [],
		searchQuery: "",
		resumableSessions: {
			items: [],
			isLoading: false,
			error: null,
		},
		lastSequence: 0,
		pendingCommand: null,
	};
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

export function isActiveRunPhase(runPhase: RunPhase): runPhase is ActiveRunPhase {
	return runPhase !== "idle" && isActiveCrawlStatus(runPhase);
}

export function isTerminalRunPhase(runPhase: RunPhase): boolean {
	return runPhase !== "idle" && isTerminalCrawlStatus(runPhase);
}

const ACTIVE_PHASE_ORDER: Record<ActiveRunPhase, number> = {
	starting: 0,
	running: 1,
	pausing: 2,
	stopping: 3,
};

/** Within one run, evidence of an earlier active phase never takes a later one back. */
function advancePhase(current: RunPhase, next: ActiveRunPhase): RunPhase {
	return isActiveRunPhase(current) && ACTIVE_PHASE_ORDER[current] > ACTIVE_PHASE_ORDER[next]
		? current
		: next;
}

/** Shows a requested pause or stop at once, before the server confirms it. */
export function displayedRunPhase({
	runPhase,
	pendingCommand,
}: Pick<CrawlControllerState, "runPhase" | "pendingCommand">): RunPhase {
	if (!isActiveRunPhase(runPhase)) return runPhase;
	if (pendingCommand === "stop") return advancePhase(runPhase, "pausing");
	if (pendingCommand === "forceStop") return advancePhase(runPhase, "stopping");
	return runPhase;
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

function synchronizeCrawlSummary(
	state: CrawlControllerState,
	crawl: CrawlRecoverySnapshot["crawl"],
): CrawlControllerState {
	if (isTerminalRunPhase(state.runPhase)) return state;
	const runPhase = runPhaseFromCrawlStatus(crawl.status);
	if (crawl.eventSequence < state.lastSequence) {
		// Later events outdate the counters, but not a stop: only a settlement ends one.
		return isActiveRunPhase(state.runPhase) && isActiveRunPhase(runPhase)
			? { ...state, runPhase: advancePhase(state.runPhase, runPhase) }
			: state;
	}
	const snapshotSettled = !isActiveRunPhase(runPhase);
	// Status changes share the sequence of the last event. A snapshot past it is newer than
	// everything here, so an earlier phase in it belongs to a later run of this crawl.
	const isNewer = crawl.eventSequence > state.lastSequence;

	const stats = snapshotSettled
		? crawl.counters
		: reconcileMonotonicStats(state.stats, crawl.counters);
	return {
		...state,
		activeCrawlOptions: crawl.options,
		stopReason: crawl.stopReason,
		queueStats: retainedQueueStats(state, stats, runPhase),
		stats,
		runPhase: snapshotSettled || isNewer ? runPhase : advancePhase(state.runPhase, runPhase),
		pendingCommand: snapshotSettled ? afterSettlement(state.pendingCommand) : state.pendingCommand,
		lastSequence: crawl.eventSequence,
	};
}

function runPhaseFromCrawlStatus(status: CrawlStatus): RunPhase {
	return status === "pending" ? "starting" : status;
}

export function getCrawlCommandAvailability(
	state: Pick<CrawlControllerState, "runPhase" | "pendingCommand">,
): CrawlCommandAvailability {
	return {
		canStart: canStartCommand(state, "start"),
		isCrawling: isActiveRunPhase(state.runPhase),
		canPause: canStartCommand(state, "stop"),
		canForceStop: canStartCommand(state, "forceStop"),
	};
}

export function canStartCommand(
	{ pendingCommand, runPhase }: Pick<CrawlControllerState, "pendingCommand" | "runPhase">,
	kind: CommandKind,
): boolean {
	if (pendingCommand && !(kind === "forceStop" && pendingCommand === "stop")) return false;
	switch (kind) {
		case "forceStop":
			return isActiveRunPhase(runPhase) && runPhase !== "stopping";
		case "stop":
			return runPhase === "starting" || runPhase === "running";
		case "start":
		case "resume":
			return !isActiveRunPhase(runPhase);
		case "delete":
			return true;
	}
}

export function crawlProgress({
	stats,
	queueStats,
	activeCrawlOptions,
	crawlOptions,
	runPhase,
}: CrawlControllerState): number {
	if (isTerminalRunPhase(runPhase)) return 100;
	const scanned = stats.pagesScanned;
	const totalWork = scanned + (queueStats?.queueLength ?? 0) + (queueStats?.activeRequests ?? 0);
	return (scanned / Math.max(totalWork, (activeCrawlOptions ?? crawlOptions).maxPages, 1)) * 100;
}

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
	| { type: "activeCrawlMissing"; crawlId: string; reason: string }
	| { type: "resumableSessionDeleted" | "resumableSessionUnavailable"; sessionId: string }
	| ResumableSessionsAction;

// A drained queue only means the run ended. The counters tell us what it saved.
export function completedCrawlNotice({ successCount, failureCount, skippedCount }: CrawlCounters) {
	if (successCount > 0) {
		return {
			level: "success",
			label: "Crawl complete",
			message: `Saved ${successCount} ${successCount === 1 ? "page" : "pages"}.`,
		} as const;
	}
	if (failureCount > 0) {
		return {
			level: "error",
			label: `${failureCount} failed · 0 saved`,
			message: `No pages saved. ${failureCount} failed${skippedCount ? `, ${skippedCount} skipped` : ""}.`,
		} as const;
	}
	return {
		level: "info",
		label: skippedCount ? "All pages skipped" : "No pages scanned",
		message: skippedCount ? "The crawler skipped every page." : "The crawler had no pages to scan.",
	} as const;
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
			const staticFallback = state.activeCrawlOptions?.dynamic === true && !dynamicRendering;
			return {
				state: appendLog(
					{
						...nextStateBase,
						// No snapshot shows a run stopping before this event, so a later phase here is left from an earlier run.
						runPhase: "running",
						stopReason: null,
					},
					resume
						? `[Resume] Crawl runtime resumed for ${target}`
						: `[Crawler] Crawl started for ${target}`,
					"info",
				),
				effects: staticFallback
					? [
							{
								type: "toast",
								level: "warning",
								message:
									"Tip: Try disabling JavaScript crawling in settings for better performance",
								timeout: TOAST_DEFAULTS.LONG_TIMEOUT,
							},
						]
					: [],
			};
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
): CrawlControllerState {
	const { crawl, pages, pageCount, results } = snapshot;
	if (state.activeCrawlId !== crawl.id) return state;

	const synchronizedState = synchronizeCrawlSummary(state, crawl);

	// Durable snapshots contain summary projections. Existing live page
	// payloads carry richer fields for the same persisted page identity and
	// must not be downgraded when the snapshot fills gaps in live delivery.
	return {
		...synchronizedState,
		crawledPages: mergeCrawledPages(synchronizedState.crawledPages, pages),
		results: recoverResults(state.results, results),
		storedPageCount: Math.max(synchronizedState.storedPageCount, pageCount),
	};
}

function reduceState(
	state: CrawlControllerState,
	action: Exclude<CrawlControllerAction, { type: "sseEventReceived" | "commandFailed" }>,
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
		case "crawlRecoverySnapshotSynchronized":
			return synchronizeSnapshot(state, action.snapshot);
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
		case "crawlAccepted": {
			const { data, kind } = action;
			const crawl = "crawl" in data ? data.crawl : data;
			const next = resetLiveState(state);
			next.activeCrawlId = crawl.id;
			if (kind === "resume") {
				// Restore the session as the next launch's defaults only if there is no separate draft.
				if (
					crawlOptionsEqual(state.crawlOptions, state.activeCrawlOptions ?? INITIAL_CRAWL_OPTIONS)
				) {
					next.crawlOptions = crawl.options;
				}
				next.resumableSessions = removeResumableSession(state.resumableSessions, crawl.id);
			}
			return "crawl" in data
				? synchronizeSnapshot(next, data)
				: synchronizeCrawlSummary(next, crawl);
		}
		case "activeCrawlMissing":
			if (state.activeCrawlId !== action.crawlId || isTerminalRunPhase(state.runPhase))
				return state;
			return {
				...state,
				runPhase: "stopped",
				stopReason: action.reason,
				queueStats: retainedQueueStats(state, state.stats, "stopped"),
				pendingCommand: afterSettlement(state.pendingCommand),
			};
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
	const next = action.recoveredSnapshot
		? synchronizeSnapshot(state, action.recoveredSnapshot)
		: state;
	return {
		state: {
			...next,
			resumableSessions: isSavedMutation(action.kind)
				? { ...next.resumableSessions, error: action.error }
				: next.resumableSessions,
			pendingCommand: null,
		},
		effects: isStopInEffect(action.kind, next.runPhase)
			? []
			: [{ type: "toast", level: "error", message: action.error }],
	};
}

export function crawlControllerReducer(
	state: CrawlControllerState,
	action: CrawlControllerAction,
): ControllerStateTransition {
	switch (action.type) {
		case "sseEventReceived":
			return applySseEvent(state, action.envelope);
		case "commandFailed":
			return applyCommandFailed(state, action);
		default:
			return withoutEffects(reduceState(state, action));
	}
}
