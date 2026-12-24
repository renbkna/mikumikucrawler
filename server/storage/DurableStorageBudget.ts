import { type Database, SQLiteError } from "bun:sqlite";
import { TERMINAL_CRAWL_STATUS_VALUES } from "../../shared/contracts/index.js";
import { sqlTextList } from "./sql.js";

const DEFAULT_DURABLE_PAGE_RESERVATION_BYTES = 8 * 1024 * 1024;
/** The most pages SQLite can address. */
const NO_PAGE_LIMIT = 0xffff_fffe;
/** SQLite takes the present size of the database for a limit below it. */
const NO_GROWTH = 1;
/** How much of the search index a rewrite writes before it gives back what that replaces. */
const REWRITE_STEP_PAGES = 64;

/** Either the budget or the disk itself has no room for a crawl. */
export class DurableStorageCapacityError extends Error {
	constructor(reason: string, options?: ErrorOptions) {
		super(`Insufficient durable storage capacity: ${reason}`, options);
		this.name = "DurableStorageCapacityError";
	}
}

/** The database reached its page limit or the disk has no space left. */
function isStorageFull(error: unknown): boolean {
	return error instanceof SQLiteError && error.code === "SQLITE_FULL";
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

	private limitPages(pages: number): void {
		this.db.run(`PRAGMA max_page_count = ${pages}`);
	}

	/** The work includes its transaction: what a rollback takes back must not count when the limit returns. */
	private withPageLimit(pages: number, work: () => void): void {
		this.limitPages(pages);
		try {
			work();
		} finally {
			this.limitPages(this.pageLimit);
		}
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

	/**
	 * Promises a crawl room for the pages it can still save, and runs `establish` in the same
	 * transaction. The oldest finished crawls are deleted for it if there is no other way. A
	 * refused crawl deletes nothing. `establish` can run again after its first transaction was
	 * rolled back.
	 */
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
		const refuse = () => {
			const availableBytes = Math.max(requestedBytes - shortfall(), 0);
			throw new DurableStorageCapacityError(
				`requested ${requestedBytes} bytes with ${availableBytes} bytes available`,
			);
		};
		if (requestedBytes + otherReservations > this.maxBytes) refuse();

		// The search index writes its new state before it drops the old one. A full database therefore
		// needs a little more space first, or a deletion could never make room again.
		const admit = (makeRoom: () => void) =>
			this.withPageLimit(NO_PAGE_LIMIT, () =>
				this.db.transaction(() => {
					makeRoom();
					if (shortfall() > 0) refuse();
					establish();
				})(),
			);
		try {
			if (shortfall() <= 0) admit(() => {});
			else this.admitWithMoreRoom(crawlId, shortfall, admit);
		} catch (error) {
			if (!isStorageFull(error)) throw error;
			throw new DurableStorageCapacityError("the disk is full", { cause: error });
		}

		// Zero bytes still protects a settling runtime until its owner releases it.
		this.reservations.set(crawlId, requestedBytes);
	}

	private admitWithMoreRoom(
		crawlId: string,
		shortfall: () => number,
		admit: (makeRoom: () => void) => void,
	): void {
		// Earlier removals can have left enough space in the search index. Look there before a saved
		// crawl is removed for good.
		this.rewriteSearchIndexInPlace();
		try {
			admit(() => this.deleteFinishedRuns(crawlId, shortfall, { rewriteIndex: true }));
		} catch (error) {
			if (!isStorageFull(error)) throw error;
			// Until a transaction ends, the disk holds every page that it changed a second time. A
			// rewrite changes the whole index, deletions alone only a small part.
			admit(() => this.deleteFinishedRuns(crawlId, shortfall, { rewriteIndex: false }));
		} finally {
			this.truncateLog();
		}
	}

	/** Deletes finished runs, the oldest first, until there is room or none is left. */
	private deleteFinishedRuns(
		crawlId: string,
		shortfall: () => number,
		{ rewriteIndex }: { rewriteIndex: boolean },
	): void {
		let usedAfterRewrite = 0;
		const rewrite = () => {
			if (rewriteIndex && shortfall() > 0) this.rewriteSearchIndex();
			usedAfterRewrite = this.usedBytes();
		};
		// A database without free pages has room for a rewrite only here, where it can grow.
		rewrite();
		while (shortfall() > 0 && this.deleteOldestFinishedRun(crawlId)) {
			// What the deleted runs left in the index can save the next one. How much that is only a
			// rewrite tells. As much as their deletion freed at once is a fair guess, and it avoids a
			// rewrite for every small run.
			if (shortfall() <= usedAfterRewrite - this.usedBytes()) rewrite();
		}
		rewrite();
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
		this.withPageLimit(NO_PAGE_LIMIT, () => this.deleteSavedRun(crawlId));
	}

	private deleteSavedRun(crawlId: string): void {
		this.db.query("DELETE FROM crawl_runs WHERE id = ?").run(crawlId);
	}

	/**
	 * Deleting a page only marks its words in the search index as deleted. Their space comes back
	 * when the index is rewritten, which takes about 10 ms per MiB of index. That is why it waits
	 * until a crawl lacks room. An index that is already compact is left as it is.
	 *
	 * It is finished or, by the transaction that every caller puts around it, undone. FTS5 goes on
	 * with an unfinished rewrite in the next writes. A page could then need more space than its
	 * crawl has reserved, and a deletion more than the disk has left.
	 *
	 * Each step gives back what it replaced, so the database hardly grows. FTS5's 'optimize' does
	 * the same in steps of 4 MiB.
	 */
	private rewriteSearchIndex(): void {
		const merge = this.db.query("INSERT INTO pages_fts(pages_fts, rank) VALUES('merge', ?)");
		const countChanges = this.db.query("SELECT total_changes() AS total");
		const totalChanges = () => (countChanges.get() as { total: number }).total;
		// A negative number begins to merge the whole index, a positive one goes on with it.
		for (let pages = -REWRITE_STEP_PAGES; ; pages = REWRITE_STEP_PAGES) {
			const before = totalChanges();
			merge.run(pages);
			// FTS5 counts at least two changes unless there was nothing left to merge.
			if (totalChanges() - before < 2) return;
		}
	}

	/**
	 * Rewrites the index before any crawl is deleted. No content changes, so a refused crawl leaves
	 * what this freed to the next one. The file does not grow, so the disk always gets the space of
	 * the log back. The index stays as it was if the disk or the free pages of the database do not
	 * suffice.
	 */
	private rewriteSearchIndexInPlace(): void {
		try {
			this.withPageLimit(NO_GROWTH, () => this.db.transaction(() => this.rewriteSearchIndex())());
		} catch (error) {
			if (!isStorageFull(error)) throw error;
		}
		this.truncateLog();
	}

	/**
	 * SQLite keeps its write-ahead log as large as it ever was. Making room must not leave the disk
	 * fuller than before. If the disk has no space to apply the log, it stays for a later write.
	 */
	private truncateLog(): void {
		try {
			this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		} catch (error) {
			if (!isStorageFull(error)) throw error;
		}
	}

	release(crawlId: string): void {
		this.reservations.delete(crawlId);
	}
}
