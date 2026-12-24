import type {
	ActiveCrawlStatus,
	CrawlCounters,
	CrawlEventMap,
	CrawlOptions,
	CrawlResult,
	CrawlStatus,
	ResumableSessionSummary,
} from "../../shared/contracts/index.js";
import {
	createEmptyCrawlCounters,
	isActiveCrawlStatus,
	isTerminalCrawlStatus,
} from "../../shared/contracts/index.js";
import type { CrawledPage, QueueStats } from "../../shared/contracts/pageData.js";

export type ConnectionState = "connecting" | "connected" | "disconnected";

export type RunPhase = Exclude<CrawlStatus, "pending"> | "idle";

export type ActiveRunPhase = Exclude<ActiveCrawlStatus, "pending">;

export type CommandKind = "start" | "stop" | "forceStop" | "resume" | "delete";

export function isSavedMutation(kind: CommandKind | null): boolean {
	return kind === "resume" || kind === "delete";
}

export interface ResumableSessionsState {
	items: ResumableSessionSummary[];
	isLoading: boolean;
	/** Why the list could not be read. What the server refused to do with one of its crawls is told by the command. */
	error: string | null;
}

export type ControllerLog = CrawlEventMap["crawl.log"] & { id: number };

export interface CrawlControllerState {
	crawlOptions: CrawlOptions;
	activeCrawlOptions: CrawlOptions | null;
	activeCrawlId: string | null;
	/** The last phase a snapshot or event proved. `displayedRunPhase` adds a stop that is still pending. */
	runPhase: RunPhase;
	/** The event sequence at which `runPhase` was reported. Finished pages leave it alone, because they also arrive while a crawl is pausing. */
	phaseSequence: number;
	stats: CrawlCounters;
	results: CrawlResult[];
	stopReason: string | null;
	/** The server no longer has the shown crawl. All that is left of it is what this tab has read. */
	isMissing: boolean;
	/** The user was told that the server fetches this crawl without the rendering it asked for. */
	staticFallbackNoticed: boolean;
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
		phaseSequence: 0,
		stats: createEmptyCrawlCounters(),
		results: [],
		stopReason: null,
		isMissing: false,
		staticFallbackNoticed: false,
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
export function advancePhase(current: RunPhase, next: ActiveRunPhase): RunPhase {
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

export function canExport({
	storedPageCount,
	isMissing,
}: Pick<CrawlControllerState, "storedPageCount" | "isMissing">): boolean {
	return storedPageCount > 0 && !isMissing;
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
