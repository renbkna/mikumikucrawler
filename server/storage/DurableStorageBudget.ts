import { type Database, SQLiteError } from "bun:sqlite";
import { TERMINAL_CRAWL_STATUS_VALUES } from "../../shared/contracts/index.js";
import { sqlTextList } from "./sql.js";

const DEFAULT_DURABLE_PAGE_RESERVATION_BYTES = 8 * 1024 * 1024;
/** The most pages SQLite can address. */
const NO_PAGE_LIMIT = 0xffff_fffe;

export class DurableStorageCapacityError extends Error {
	constructor(
		readonly requestedBytes: number,
		readonly availableBytes: number,
	) {
		super(
			`Insufficient durable storage capacity: requested ${requestedBytes} bytes with ${Math.max(availableBytes, 0)} bytes available`,
		);
		this.name = "DurableStorageCapacityError";
	}
}

interface DurableStorageBudgetOptions {
	maxBytes: number;
	pageReservationBytes?: number;
}

interface SqlitePageMetric {
	page_count?: number;
	page_size?: number;
	freelist_count?: number;
}

function readPageMetric(
	db: Database,
	pragma: "page_count" | "page_size" | "freelist_count",
): number {
	const row = db.query(`PRAGMA ${pragma}`).get() as SqlitePageMetric | null;
	const value = row?.[pragma];
	if (!Number.isSafeInteger(value) || value === undefined || value < 0) {
		throw new Error(`SQLite returned an invalid ${pragma} value`);
	}
	return value;
}

/** Owns the size of the database: its limit, the room promised to crawls, and what is deleted for it. */
export class DurableStorageBudget {
	private readonly reservations = new Map<string, number>();
	private readonly maxBytes: number;
	private readonly pageReservationBytes: number;
	private readonly pageSize: number;
	private readonly pageLimit: number;

	constructor(
		private readonly db: Database,
		options: DurableStorageBudgetOptions,
	) {
		if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
			throw new Error("Durable storage maxBytes must be a positive safe integer");
		}
		const pageReservationBytes =
			options.pageReservationBytes ?? DEFAULT_DURABLE_PAGE_RESERVATION_BYTES;
		if (!Number.isSafeInteger(pageReservationBytes) || pageReservationBytes < 1) {
			throw new Error("Durable page reservation must be a positive safe integer");
		}

		this.maxBytes = options.maxBytes;
		this.pageReservationBytes = pageReservationBytes;
		this.pageSize = readPageMetric(db, "page_size");
		this.pageLimit = Math.max(Math.floor(this.maxBytes / this.pageSize), 1);
		this.limitPages(this.pageLimit);
	}

	/** SQLite takes the present size of the database instead if that is larger. */
	private limitPages(pages: number): void {
		this.db.run(`PRAGMA max_page_count = ${pages}`);
	}

	private reservedBytes(excludingCrawlId?: string): number {
		let total = 0;
		for (const [crawlId, bytes] of this.reservations) {
			if (crawlId !== excludingCrawlId) total += bytes;
		}
		return total;
	}

	private usedBytes(): number {
		const pageCount = readPageMetric(this.db, "page_count");
		const freePages = readPageMetric(this.db, "freelist_count");
		return Math.max(pageCount - freePages, 0) * this.pageSize;
	}

	usage(): { usedBytes: number; reservedBytes: number; maxBytes: number } {
		return {
			usedBytes: this.usedBytes(),
			reservedBytes: this.reservedBytes(),
			maxBytes: this.maxBytes,
		};
	}

	reserve(
		crawlId: string,
		request: { maxPages: number; pagesScanned: number },
		establish: () => void = () => {},
	): void {
		if (
			!Number.isSafeInteger(request.maxPages) ||
			!Number.isSafeInteger(request.pagesScanned) ||
			request.maxPages < 0 ||
			request.pagesScanned < 0
		) {
			throw new Error("Durable storage reservation requires valid page counters");
		}
		const remainingPages = Math.max(request.maxPages - request.pagesScanned, 0);
		const requestedBytes = remainingPages * this.pageReservationBytes;
		if (!Number.isSafeInteger(requestedBytes)) {
			throw new Error("Durable storage reservation exceeds safe integer range");
		}
		const otherReservations = this.reservedBytes(crawlId);
		const shortfall = () => this.usedBytes() + otherReservations + requestedBytes - this.maxBytes;
		const capacityError = () =>
			new DurableStorageCapacityError(requestedBytes, requestedBytes - shortfall());
		if (requestedBytes + otherReservations > this.maxBytes) throw capacityError();

		// Earlier removals can have left enough space in the search index. Look there before a saved
		// crawl is removed for good. The rewrite changes no content, so it outlives a refusal.
		if (shortfall() > 0) this.compactSearchIndexWithinLimit();
		this.withoutPageLimit(() =>
			this.db.transaction(() => {
				// A full database has room for the rewrite only here. A refusal takes its new size back.
				if (shortfall() > 0) this.compactSearchIndex();
				while (shortfall() > 0 && this.deleteOldestFinishedRun(crawlId));
				if (shortfall() > 0) this.compactSearchIndex();
				if (shortfall() > 0) throw capacityError();
				establish();
			})(),
		);

		// Zero bytes still protects a settling runtime until its owner releases it.
		this.reservations.set(crawlId, requestedBytes);
	}

	/** False when every remaining run can still continue or belongs to a runtime. */
	private deleteOldestFinishedRun(excludingCrawlId: string): boolean {
		const finished = this.db
			.query<{ id: string }, [string]>(`
				SELECT id
				FROM crawl_runs
				WHERE status IN (${sqlTextList(TERMINAL_CRAWL_STATUS_VALUES)})
				  AND id <> ?
				ORDER BY COALESCE(completed_at, updated_at) ASC, updated_at ASC, id ASC
			`)
			.all(excludingCrawlId);
		const oldest = finished.find(({ id }) => !this.reservations.has(id));
		if (!oldest) return false;
		this.deleteSavedRun(oldest.id);
		return true;
	}

	/** Deletes a crawl with everything saved for it. */
	deleteRun(crawlId: string): void {
		this.withoutPageLimit(() => this.deleteSavedRun(crawlId));
	}

	private deleteSavedRun(crawlId: string): void {
		this.db.query("DELETE FROM crawl_runs WHERE id = ?").run(crawlId);
	}

	/**
	 * For work that makes room. The search index writes its new state before it drops the old one,
	 * so a full database needs a little more space first or could never make room again. The work
	 * includes its transaction: what a rollback takes back must not count when the limit returns.
	 */
	private withoutPageLimit(work: () => void): void {
		this.limitPages(NO_PAGE_LIMIT);
		try {
			work();
		} finally {
			this.limitPages(this.pageLimit);
		}
	}

	/**
	 * Deleting a page only marks its words in the search index as deleted. Their space comes back
	 * when the index is rewritten, which takes about 5 ms per MiB of index. That is why it waits
	 * until a crawl lacks room. An index that is already compact is left as it is.
	 */
	private compactSearchIndex(): void {
		this.db.run("INSERT INTO pages_fts(pages_fts) VALUES('optimize')");
	}

	/** Leaves the index as it is when there is no room to write the new one beside it. */
	private compactSearchIndexWithinLimit(): void {
		try {
			this.compactSearchIndex();
		} catch (error) {
			if (!(error instanceof SQLiteError && error.code === "SQLITE_FULL")) throw error;
		}
	}

	release(crawlId: string): void {
		this.reservations.delete(crawlId);
	}
}
