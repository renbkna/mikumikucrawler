import type { CrawlCounters, CrawlResult } from "../../../shared/contracts/index.js";
import { bytesToKilobytes } from "../../../shared/text.js";

/** Completion data and counter policy shared by runtime state and durable transactions. */
export type TerminalOutcome = CrawlResult["outcome"];
export type Acquisition = Pick<CrawlResult, "statusCode" | "responseMs" | "redirectUrl">;

/** The requested URL owns the page. A redirect can charge a different hostname. */
export interface PageSuccess {
	outcome: "success";
	chargedDomain: string;
	page: CompletedPageData;
}

export interface NonPageCompletion {
	outcome: Exclude<TerminalOutcome, "success">;
	/** No charge when the attempt ended before fetching. */
	chargedDomain: string | null;
	page?: never;
	reason: string;
	effectiveUrl: string | null;
	discoveredLinkCount?: number;
}

export type PageCompletion = (PageSuccess | NonPageCompletion) & Acquisition;

export interface TerminalRecord {
	url: string;
	outcome: TerminalOutcome;
	chargedDomain: string | null;
}

export interface TerminalCounterEffects {
	dataBytes?: number;
	mediaFiles?: number;
	discoveredLinks?: number;
}

/** Durable facts consumed as one transition by the in-memory crawl state. */
export interface CommittedTerminal extends TerminalRecord {
	counters: CrawlCounters;
	effects: TerminalCounterEffects;
}

function requireCounterIncrement(count: number, label: string): number {
	if (!Number.isSafeInteger(count) || count < 0) {
		throw new Error(`${label} counter increment must be a non-negative safe integer`);
	}
	return count;
}

export function deriveTerminalCounters(
	current: CrawlCounters,
	outcome: TerminalOutcome,
	effects: TerminalCounterEffects = {},
): CrawlCounters {
	const counters = { ...current };
	const dataBytes = requireCounterIncrement(effects.dataBytes ?? 0, "data byte");
	const mediaFiles = requireCounterIncrement(effects.mediaFiles ?? 0, "media file");
	const discoveredLinks = requireCounterIncrement(effects.discoveredLinks ?? 0, "discovered link");
	counters.pagesScanned += 1;
	counters.linksFound += discoveredLinks;
	counters.mediaFiles += mediaFiles;
	switch (outcome) {
		case "success":
			counters.successCount += 1;
			counters.totalDataKb += bytesToKilobytes(dataBytes);
			break;
		case "failure":
			counters.failureCount += 1;
			break;
		case "skip":
			counters.skippedCount += 1;
			break;
	}
	return counters;
}

export type CompletedPageData = {
	effectiveUrl: string;
	contentType: string;
	contentLength: number;
	title: string;
	description: string;
	content: string | null;
	mainContent: string;
	wordCount: number;
	readingTime: number;
	language: string;
	mediaCount: number;
	discoveredLinkCount: number;
};
