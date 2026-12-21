import type { Database } from "bun:sqlite";
import {
	type CrawlCounters,
	type CrawlResult,
	type CrawlStatus,
	isActiveCrawlStatus,
	isCrawlPageDetails,
} from "../../../shared/contracts/index.js";
import { kilobytesToBytes } from "../../../shared/text.js";
import {
	type CommittedTerminal,
	type CompletedPageData,
	deriveTerminalCounters,
	type PageCompletion,
	type TerminalCounterEffects,
	type TerminalRecord,
} from "../../domain/crawl/completion.js";
import { isCanonicalDomainBudgetKey } from "../../domain/crawl/UrlPolicy.js";
import { type CrawlCounterColumns, countersFromColumns } from "./crawlRunRepo.js";

type CommitCompletedItemInput = PageCompletion & {
	crawlId: string;
	url: string;
	eventSequence: number;
};

type CommitCompletedItemResult = CommittedTerminal & { result: CrawlResult } & (
		| { type: "page-persisted"; pageId: number }
		| { type: "no-page" }
	);

export function createCrawlItemPersistence(db: Database) {
	const insertPage = db.prepare<
		{ id: number },
		CompletedPageData & { crawlId: string; url: string; domain: string }
	>(`
		INSERT INTO pages (
			crawl_id, url, domain, content_type, title, description,
			content, main_content, word_count, reading_time, language
		) VALUES (
			$crawlId, $url, $domain, $contentType, $title, $description,
			$content, $mainContent, $wordCount, $readingTime, $language
		) RETURNING id
	`);
	const insertTerminal = db.prepare<
		never,
		CrawlResult & { crawlId: string; chargedDomain: string | null }
	>(`
		INSERT INTO crawl_terminal_urls (
			crawl_id, url, outcome, charged_domain, parent_url, depth, retries,
			status_code, response_ms, links_found, reason, effective_url, redirect_url
		) VALUES (
			$crawlId, $url, $outcome, $chargedDomain, $parentUrl, $depth, $retries,
			$statusCode, $responseMs, $linksFound, $reason, $effectiveUrl, $redirectUrl
		)
	`);
	const takeQueueItem = db.prepare<
		{ domain: string; parentUrl: string | null; depth: number; retries: number },
		[string, string]
	>(
		"DELETE FROM crawl_queue_items WHERE crawl_id = ? AND url = ? RETURNING domain, parent_url AS parentUrl, depth, retries",
	);
	const updateProgress = db.prepare<
		never,
		CrawlCounters & { totalDataBytes: number; eventSequence: number; crawlId: string }
	>(`
		UPDATE crawl_runs SET
			updated_at = CURRENT_TIMESTAMP,
			pages_scanned = $pagesScanned,
			success_count = $successCount,
			failure_count = $failureCount,
			skipped_count = $skippedCount,
			links_found = $linksFound,
			media_files = $mediaFiles,
			total_data_bytes = $totalDataBytes,
			event_sequence = $eventSequence
		WHERE id = $crawlId
	`);
	const getRunCounters = db.prepare<CrawlCounterColumns & { status: CrawlStatus }, [string]>(`
		SELECT status, pages_scanned, success_count, failure_count, skipped_count,
			links_found, media_files, total_data_bytes
		FROM crawl_runs
		WHERE id = ?
		LIMIT 1
	`);
	const listTerminal = db.prepare<TerminalRecord, [string]>(`
		SELECT url, outcome, charged_domain AS chargedDomain
		FROM crawl_terminal_urls WHERE crawl_id = ? ORDER BY terminal_sequence
	`);
	const listResults = db.prepare<CrawlResult, [string]>(`
		SELECT url, outcome, parent_url AS parentUrl, depth, retries,
			effective_url AS effectiveUrl, redirect_url AS redirectUrl, status_code AS statusCode,
			response_ms AS responseMs, links_found AS linksFound, reason
		FROM crawl_terminal_urls WHERE crawl_id = ? ORDER BY terminal_sequence
	`);
	const commitCompletedTransaction = db.transaction(
		(input: CommitCompletedItemInput): CommitCompletedItemResult => {
			const run = getRunCounters.get(input.crawlId);
			if (!run || !isActiveCrawlStatus(run.status)) {
				throw new Error(`Cannot complete an item for inactive crawl ${input.crawlId}`);
			}
			const queueItem = takeQueueItem.get(input.crawlId, input.url);
			if (!queueItem) {
				throw new Error(`Cannot complete non-pending crawl URL: ${input.url}`);
			}
			const { url, outcome, chargedDomain } = input;
			if (chargedDomain !== null && !isCanonicalDomainBudgetKey(chargedDomain)) {
				throw new Error(`Invalid charged domain: ${chargedDomain}`);
			}
			const page = input.page;
			if (
				page &&
				!isCrawlPageDetails({
					wordCount: page.wordCount,
					readingTime: page.readingTime,
					language: page.language,
				})
			) {
				throw new Error("Cannot persist invalid page details");
			}
			const linksFound = page ? page.discoveredLinkCount : (input.discoveredLinkCount ?? 0);
			const result: CrawlResult = {
				url,
				outcome,
				linksFound,
				depth: queueItem.depth,
				parentUrl: queueItem.parentUrl,
				retries: queueItem.retries,
				redirectUrl: input.redirectUrl,
				statusCode: input.statusCode,
				responseMs: input.responseMs,
				reason: input.outcome === "success" ? null : input.reason,
				effectiveUrl: page ? page.effectiveUrl : input.effectiveUrl,
			};
			insertTerminal.run({ ...result, crawlId: input.crawlId, chargedDomain });
			const pageId = page
				? insertPage.get({ ...page, crawlId: input.crawlId, url, domain: queueItem.domain })?.id
				: undefined;
			const effects: TerminalCounterEffects = {
				discoveredLinks: linksFound,
				...(page ? { dataBytes: page.contentLength, mediaFiles: page.mediaCount } : {}),
			};
			const counters = deriveTerminalCounters(countersFromColumns(run), input.outcome, effects);
			updateProgress.run({
				...counters,
				totalDataBytes: kilobytesToBytes(counters.totalDataKb),
				eventSequence: input.eventSequence,
				crawlId: input.crawlId,
			});
			const committed = { result, url, outcome, counters, effects, chargedDomain };
			if (!page) return { type: "no-page", ...committed };
			if (pageId === undefined) {
				throw new Error("Persisted page completion did not return its page id");
			}
			return { type: "page-persisted", ...committed, pageId };
		},
	);

	return {
		commitCompletedItem(input: CommitCompletedItemInput): CommitCompletedItemResult {
			return commitCompletedTransaction(input);
		},
		listResults(crawlId: string): CrawlResult[] {
			return listResults.all(crawlId);
		},
		listTerminalUrls(crawlId: string): TerminalRecord[] {
			return listTerminal.all(crawlId);
		},
	};
}
