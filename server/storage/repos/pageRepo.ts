import type { Database } from "bun:sqlite";
import {
	type CrawlPageDetails,
	type CrawlPageSummary,
	type CrawlPagesResponse,
	type ExportPageRow,
	isCrawlPageDetails,
	PAGE_TEXT_LIMITS,
	type PageContentResponse,
} from "../../../shared/contracts/index.js";

interface PageSummaryRow {
	id: number;
	url: string;
	title: string | null;
	description: string | null;
	contentType: string | null;
	domain: string;
	wordCount: number | null;
	readingTime: number | null;
	language: string | null;
}

function readPageDetails(row: PageSummaryRow): CrawlPageDetails {
	const details = {
		...(row.wordCount !== null ? { wordCount: row.wordCount } : {}),
		...(row.readingTime !== null ? { readingTime: row.readingTime } : {}),
		...(row.language !== null ? { language: row.language } : {}),
	};
	if (!isCrawlPageDetails(details)) {
		throw new Error("Stored page details violate the recovery contract");
	}
	return details;
}

export function createPageRepo(db: Database) {
	const exportIds = db.prepare<{ id: number }, [string]>(
		"SELECT id FROM pages WHERE crawl_id = ? ORDER BY crawled_at DESC, id DESC",
	);
	const exportPage = db.prepare<ExportPageRow, [boolean, number, string]>(`
		SELECT id, url, title, description,
			content_type AS contentType,
			domain,
			CASE WHEN ? THEN search_content ELSE NULL END AS content,
			crawled_at AS crawledAt
		FROM pages WHERE id = ? AND crawl_id = ?
	`);
	const listSummaries = db.prepare<PageSummaryRow, [string]>(`
		SELECT
			id,
			url,
			substr(title, 1, ${PAGE_TEXT_LIMITS.summaryTextCharacters}) AS title,
			substr(description, 1, ${PAGE_TEXT_LIMITS.summaryTextCharacters}) AS description,
			content_type AS contentType,
			domain,
			word_count AS wordCount,
			reading_time AS readingTime,
			language
		FROM pages
		WHERE crawl_id = ?
		ORDER BY crawled_at DESC, id DESC
	`);
	const getContent = db.prepare<Omit<PageContentResponse, "status">, [string, number]>(
		`SELECT t.effective_url AS effectiveUrl, p.content
FROM pages p JOIN crawl_terminal_urls t USING(crawl_id,url)
WHERE p.crawl_id = ? AND p.id = ?`,
	);

	return {
		/** A missing row is distinct from a page saved without source. */
		getContentById(crawlId: string, id: number) {
			return getContent.get(crawlId, id);
		},
		listSnapshot(crawlId: string): CrawlPagesResponse {
			const pages: CrawlPageSummary[] = Array.from(listSummaries.iterate(crawlId), (row) => ({
				id: row.id,
				url: row.url,
				...(row.title ? { title: row.title } : {}),
				...(row.description ? { description: row.description } : {}),
				...(row.contentType ? { contentType: row.contentType } : {}),
				domain: row.domain,
				details: readPageDetails(row),
			}));
			return { pages, count: pages.length };
		},
		iterateForExport(
			crawlId: string,
			options: { includeContent: boolean } = { includeContent: true },
		): IterableIterator<ExportPageRow> {
			// Snapshot membership, not bodies. Stored pages are immutable; no cursor spans a yield.
			const ids = exportIds.all(crawlId);
			const { includeContent } = options;
			return (function* () {
				for (const { id } of ids) {
					const page = exportPage.get(includeContent, id, crawlId);
					if (!page) throw new Error(`Crawl ${crawlId} was deleted during export`);
					yield page;
				}
			})();
		},
	};
}
