import type { Database } from "bun:sqlite";
import type { QueueItem } from "../../domain/crawl/CrawlQueue.js";

interface QueueItemRow {
	url: string;
	depth: number;
	retries: number;
	parent_url: string | null;
	redirect_url: string | null;
	domain: string;
	available_at: number;
}

export function createCrawlQueueRepo(db: Database) {
	const insertItem = db.prepare<
		never,
		[string, string, number, number, string | null, string, number, string | null]
	>(`
		INSERT INTO crawl_queue_items (
			crawl_id, url, depth, retries, parent_url, domain, available_at, redirect_url
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const updateItem = db.prepare<never, [number, number, string | null, string, string]>(`
		UPDATE crawl_queue_items
		SET
			retries = ?,
			available_at = ?,
			redirect_url = ?,
			created_at = CURRENT_TIMESTAMP
		WHERE crawl_id = ? AND url = ?
	`);
	// The time of creation stays, because it decides the order after a restart.
	const updatePath = db.prepare<never, [number, string | null, string, string]>(
		"UPDATE crawl_queue_items SET depth = ?, parent_url = ? WHERE crawl_id = ? AND url = ?",
	);
	const listItems = db.prepare<QueueItemRow, [string]>(`
		SELECT q.url, q.depth, q.retries, q.parent_url, q.redirect_url, q.domain,
			MAX(q.available_at, COALESCE(d.next_allowed_at, 0)) AS available_at
		FROM crawl_queue_items q
		LEFT JOIN crawl_domain_state d ON d.crawl_id = q.crawl_id AND d.delay_key = q.domain
		WHERE q.crawl_id = ?
		ORDER BY available_at ASC, q.created_at ASC, q.id ASC
	`);
	const clearItems = db.prepare<never, [string]>(
		"DELETE FROM crawl_queue_items WHERE crawl_id = ?",
	);

	return {
		enqueue(crawlId: string, item: QueueItem): void {
			insertItem.run(
				crawlId,
				item.url,
				item.depth,
				item.retries,
				item.parentUrl ?? null,
				item.domain,
				item.availableAt,
				item.redirectUrl ?? null,
			);
		},
		listPending(crawlId: string): QueueItem[] {
			return listItems.all(crawlId).map((row) => ({
				url: row.url,
				depth: row.depth,
				retries: row.retries,
				domain: row.domain,
				availableAt: row.available_at,
				...(row.redirect_url === null ? {} : { redirectUrl: row.redirect_url }),
				...(row.parent_url === null ? {} : { parentUrl: row.parent_url }),
			}));
		},
		shortenPath(crawlId: string, item: QueueItem): void {
			const result = updatePath.run(item.depth, item.parentUrl ?? null, crawlId, item.url);
			if (result.changes !== 1) {
				throw new Error(`Cannot shorten the path of non-pending crawl URL: ${item.url}`);
			}
		},
		reschedule(crawlId: string, item: QueueItem): void {
			const result = updateItem.run(
				item.retries,
				item.availableAt,
				item.redirectUrl ?? null,
				crawlId,
				item.url,
			);
			if (result.changes !== 1) {
				throw new Error(`Cannot reschedule non-pending crawl URL: ${item.url}`);
			}
		},
		clear(crawlId: string): void {
			clearItems.run(crawlId);
		},
	};
}
