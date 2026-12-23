import type { Database } from "bun:sqlite";
import { TERMINAL_CRAWL_STATUS_VALUES } from "../../shared/contracts/index.js";
import { sqlTextList } from "./sql.js";

const hostEndsInDot = ({ url }: { url: string }) => URL.parse(url)?.hostname.endsWith(".") === true;

/**
 * Removes the traces of links such as "http://example.com.../" from crawls that can still run.
 * 2.0.0 saved them with one or more dots left at the end of the host. No URL of this version has
 * such a host, so a crawl that still holds one could not resume. Finished crawls keep theirs.
 */
export function forgetMalformedHosts(db: Database): void {
	db.transaction(() => {
		db.exec(`
			DELETE FROM crawl_queue_items WHERE domain GLOB '*.';
			DELETE FROM crawl_domain_state WHERE delay_key GLOB '*.';
		`);

		// The page behind a queued redirect is sound. Only the remembered destination goes.
		const clearRedirect = db.query("UPDATE crawl_queue_items SET redirect_url = NULL WHERE id = ?");
		const redirects = db.query<{ id: number; url: string }, []>(
			"SELECT id, redirect_url AS url FROM crawl_queue_items WHERE redirect_url IS NOT NULL",
		);
		for (const { id } of redirects.all().filter(hostEndsInDot)) clearRedirect.run(id);

		// 2.0.0 could record such a link only when it never requested the page, for example because
		// robots.txt refused it. The outcome therefore counts as one page without links or data.
		const deleteOutcome = db.query("DELETE FROM crawl_terminal_urls WHERE terminal_sequence = ?");
		const uncount = db.query(`
			UPDATE crawl_runs SET
				pages_scanned = pages_scanned - 1,
				failure_count = failure_count - (?1 = 'failure'),
				skipped_count = skipped_count - (?1 = 'skip')
			WHERE id = ?2
		`);
		const outcomes = db.query<
			{ sequence: number; crawlId: string; url: string; outcome: string },
			[]
		>(`
			SELECT t.terminal_sequence AS sequence, t.crawl_id AS crawlId, t.url, t.outcome
			FROM crawl_terminal_urls t JOIN crawl_runs r ON r.id = t.crawl_id
			WHERE t.charged_domain IS NULL
				AND r.status NOT IN (${sqlTextList(TERMINAL_CRAWL_STATUS_VALUES)})
		`);
		for (const { sequence, crawlId, outcome } of outcomes.all().filter(hostEndsInDot)) {
			deleteOutcome.run(sequence);
			uncount.run(outcome, crawlId);
		}
	})();
}
