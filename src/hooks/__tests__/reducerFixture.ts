import type {
	CrawlCounters,
	CrawlEventEnvelope,
	CrawledPage,
	CrawlOptions,
	CrawlRecoverySnapshot,
	CrawlSummary,
} from "../../../shared/contracts/index.js";
import { type CrawlControllerAction, crawlControllerReducer } from "../crawlControllerReducer";
import {
	type CommandKind,
	type CrawlControllerState,
	createInitialCrawlControllerState,
} from "../crawlControllerState";

export const options: CrawlOptions = {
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

/** The counters after `pagesScanned` pages were saved. */
export function counters(pagesScanned = 0): CrawlCounters {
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

export function summary(overrides: Partial<CrawlSummary> = {}): CrawlSummary {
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

export function page(id: number, title = `Page ${id}`): CrawledPage & { domain: string } {
	return {
		id,
		url: `https://example.com/${id}`,
		title,
		domain: "example.com",
		details: {},
	};
}

/** A tab that shows the running crawl "crawl-1". */
export function active(overrides: Partial<CrawlControllerState> = {}): CrawlControllerState {
	return {
		...createInitialCrawlControllerState(),
		crawlOptions: options,
		activeCrawlOptions: options,
		activeCrawlId: "crawl-1",
		runPhase: "running",
		phaseSequence: overrides.lastSequence ?? 0,
		...overrides,
	};
}

export function reduce(state: CrawlControllerState, ...actions: CrawlControllerAction[]) {
	let transition = { state, effects: [] } as ReturnType<typeof crawlControllerReducer>;
	for (const action of actions) transition = crawlControllerReducer(transition.state, action);
	return transition;
}

type Payload<Type extends CrawlEventEnvelope["type"]> = Extract<
	CrawlEventEnvelope,
	{ type: Type }
>["payload"];

/** A live event of the shown crawl reaches the tab. */
export function received<Type extends CrawlEventEnvelope["type"]>(
	type: Type,
	payload: Payload<Type>,
	sequence = 1,
	crawlId = "crawl-1",
): CrawlControllerAction {
	return {
		type: "sseEventReceived",
		envelope: {
			type,
			crawlId,
			sequence,
			timestamp: "2026-01-01T00:00:02.000Z",
			payload,
		} as Extract<CrawlEventEnvelope, { type: Type }>,
	};
}

export const started = (sequence?: number, dynamicRendering = false) =>
	received("crawl.started", { target: options.target, resume: true, dynamicRendering }, sequence);

export const progressed = (
	sequence: number,
	pagesScanned = 0,
	overrides: Partial<Payload<"crawl.progress">> = {},
) =>
	received(
		"crawl.progress",
		{
			counters: counters(pagesScanned),
			queue: { activeRequests: 1, queueLength: 1, elapsedTime: 2, pagesPerSecond: 0.5 },
			stopReason: null,
			...overrides,
		},
		sequence,
	);

export function snapshot(
	crawl: Partial<CrawlSummary>,
	saved: Partial<Omit<CrawlRecoverySnapshot, "crawl">> = {},
): CrawlRecoverySnapshot {
	const summarized = summary(crawl);
	return {
		crawl: summarized,
		pages: [],
		results: [],
		pageCount: 0,
		dynamicRendering: summarized.options.dynamic,
		...saved,
	};
}

/** The tab reads the shown crawl from the server. */
export const recovered = (...saved: Parameters<typeof snapshot>): CrawlControllerAction => ({
	type: "crawlRecoverySnapshotSynchronized",
	snapshot: snapshot(...saved),
});

export const requested = (kind: CommandKind): CrawlControllerAction => ({
	type: "commandStarted",
	kind,
});

/** A command got no answer, or a refusal. The tab may have read the crawl since. */
export const failed = (
	kind: CommandKind,
	error: string,
	recoveredSnapshot?: CrawlRecoverySnapshot,
): CrawlControllerAction => ({
	type: "commandFailed",
	kind,
	error,
	...(recoveredSnapshot ? { recoveredSnapshot } : {}),
});

export const errorNotice = (message: string) => ({
	type: "toast" as const,
	level: "error" as const,
	message,
});
