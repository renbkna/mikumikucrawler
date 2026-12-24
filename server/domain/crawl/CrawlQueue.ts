import type { CrawlOptions } from "../../../shared/contracts/index.js";
import type { CrawlState } from "./CrawlState.js";
import type { HostSchedule } from "./HostSchedule.js";
import { getCrawlUrlIdentity } from "./UrlPolicy.js";

/**
 * An unfinished page at one moment. The queue can still learn a shorter path to it while an
 * attempt works with this item.
 */
export interface QueueItem {
	readonly url: string;
	readonly domain: string;
	readonly depth: number;
	readonly retries: number;
	/** Epoch milliseconds before which the item must not be dispatched. */
	readonly availableAt: number;
	readonly parentUrl?: string;
	/** Last observed HTTP redirect across attempts, including a resumed retry. */
	readonly redirectUrl?: string;
}

/** A page as a link leads to it. */
export type FoundPage = Required<Pick<QueueItem, "url" | "domain" | "depth" | "parentUrl">>;

interface QueuePersistence {
	enqueue(item: QueueItem): void;
	shortenPath(item: QueueItem): void;
	reschedule(item: QueueItem): void;
	clear(): void;
}

export class CrawlQueue {
	/**
	 * Every unfinished page in dispatch order, like the durable queue. An active page stays until
	 * its attempt is done, so a page that comes back unchanged keeps its place.
	 */
	private readonly pending = new Map<string, QueueItem>();
	/** The items as they were handed out, one for each running attempt. */
	private readonly activeItems = new Map<string, QueueItem>();
	/** Active pages that wait for another attempt once this one is done. */
	private readonly returning = new Set<string>();
	private discarded = false;

	constructor(
		private readonly options: CrawlOptions,
		private readonly state: CrawlState,
		private readonly hosts: Pick<HostSchedule, "tryStart">,
		private readonly persistence: QueuePersistence,
		private readonly onAdmission?: () => void,
	) {}

	get activeCount(): number {
		return this.activeItems.size;
	}

	get pendingCount(): number {
		let count = this.pending.size;
		for (const url of this.activeItems.keys()) {
			if (this.pending.has(url) && !this.returning.has(url)) count--;
		}
		return count;
	}

	restore(records: readonly QueueItem[]): void {
		if (this.discarded) throw new Error("Cannot restore a discarded queue");
		const items = records.map((item) => Object.freeze({ ...item }));
		const targetIdentity = getCrawlUrlIdentity(this.options.target);
		if ("error" in targetIdentity) {
			throw new Error(`Cannot restore queue for invalid crawl target: ${this.options.target}`);
		}
		for (const item of items) {
			const identity = getCrawlUrlIdentity(item.url);
			if (
				"error" in identity ||
				identity.canonicalUrl !== item.url ||
				identity.domainBudgetKey !== item.domain
			) {
				throw new Error(`Cannot restore invalid queued URL identity: ${item.url}`);
			}
			if (!this.options.followExternalLinks && identity.originKey !== targetIdentity.originKey) {
				throw new Error(`Cannot restore external URL with external links disabled: ${item.url}`);
			}
			if (
				!Number.isSafeInteger(item.depth) ||
				item.depth < 0 ||
				item.depth > this.options.crawlDepth
			) {
				throw new Error(`Cannot restore queued depth outside crawl policy: ${item.depth}`);
			}
			if (
				!Number.isSafeInteger(item.retries) ||
				item.retries < 0 ||
				item.retries > this.options.retryLimit
			) {
				throw new Error(`Cannot restore queued retries outside crawl policy: ${item.retries}`);
			}
			if (item.redirectUrl !== undefined) {
				const destination = getCrawlUrlIdentity(item.redirectUrl);
				if (
					item.retries === 0 ||
					"error" in destination ||
					destination.canonicalUrl !== item.redirectUrl
				)
					throw new Error("Invalid redirect history for restored retry");
			}
			if (!Number.isSafeInteger(item.availableAt) || item.availableAt < 0) {
				throw new Error(`Invalid restored dispatch time for ${item.url}`);
			}
		}

		this.state.restoreQueueAdmissions(items);
		for (const item of items) {
			this.pending.set(item.url, item);
		}
	}

	/** Admits a new page. It has no attempts behind it and may be requested at once. */
	enqueueNormalized(item: FoundPage): boolean {
		if (this.discarded) return false;
		if (!this.state.canAdmit(item.url, item.domain)) {
			return false;
		}

		const queueItem: QueueItem = Object.freeze({ ...item, retries: 0, availableAt: Date.now() });

		this.persistence.enqueue(queueItem);
		this.state.recordAdmission(queueItem.url, queueItem.domain);
		this.pending.set(queueItem.url, queueItem);
		this.onAdmission?.();
		return true;
	}

	/** Hops from the start to an unfinished page, on the shortest path known by now. */
	depthOf(url: string): number {
		const item = this.pending.get(url);
		if (!item) throw new Error(`Page is not in the queue: ${url}`);
		return item.depth;
	}

	/** Whether an unfinished page is known only by a longer path than one of this depth. */
	isShorterPath(url: string, depth: number): boolean {
		const known = this.pending.get(url);
		return known !== undefined && depth < known.depth;
	}

	/** Lets an unfinished page count from a shorter path. The page keeps its place. */
	shortenPath({ url, depth, parentUrl }: FoundPage): void {
		const known = this.pending.get(url);
		if (!known || !this.isShorterPath(url, depth)) return;
		const shortened = Object.freeze({ ...known, depth, parentUrl });
		this.persistence.shortenPath(shortened);
		this.pending.set(url, shortened);
	}

	tryScheduleRetry(item: QueueItem, delayMs: number, redirectUrl: string | null = null): boolean {
		const known = this.requireActiveItem(item);
		if (!known) return false;
		if (this.returning.has(item.url)) {
			throw new Error(`Retry already scheduled for active item: ${item.url}`);
		}
		const availableAt = Date.now() + delayMs;
		if (!Number.isSafeInteger(availableAt) || delayMs < 0) {
			throw new Error("Retry delay must produce a finite, nonnegative safe timestamp");
		}
		if (item.retries >= this.options.retryLimit) return false;
		const retryItem: QueueItem = Object.freeze({
			...known,
			...(redirectUrl !== null ? { redirectUrl } : {}),
			retries: item.retries + 1,
			availableAt,
		});

		this.persistence.reschedule(retryItem);
		this.pending.delete(retryItem.url);
		this.pending.set(retryItem.url, retryItem);
		this.returning.add(retryItem.url);
		return true;
	}

	/**
	 * Takes back an item that gave up its turn. Nothing was learned about the page, so it keeps
	 * its retries, its history and its place.
	 */
	postpone(item: QueueItem, availableAt = item.availableAt): void {
		const known = this.requireActiveItem(item);
		if (!known) return;
		if (availableAt !== known.availableAt) {
			const postponed = Object.freeze({ ...known, availableAt });
			this.persistence.reschedule(postponed);
			this.pending.set(postponed.url, postponed);
		}
		this.returning.add(item.url);
	}

	nextReady(now = Date.now()): { item: QueueItem | null; waitMs: number } {
		let minimumWait = Number.POSITIVE_INFINITY;
		for (const item of this.pending.values()) {
			if (this.activeItems.has(item.url)) continue;
			const waitMs =
				item.availableAt > now ? item.availableAt - now : this.hosts.tryStart(item.domain, now);
			if (waitMs > 0) {
				minimumWait = Math.min(minimumWait, waitMs);
				continue;
			}

			this.activeItems.set(item.url, item);
			return { item, waitMs: 0 };
		}
		// When only an active attempt's retry is pending, completion wakes the scheduler.
		return { item: null, waitMs: Number.isFinite(minimumWait) ? minimumWait : 0 };
	}

	/** Whether a page without a running attempt waits for a host that is closed until a deadline. */
	isWaitingFor(host: string, until: number): boolean {
		for (const { url, domain, availableAt } of this.pending.values()) {
			if (this.activeItems.has(url)) continue;
			// A page that a redirect leads there belongs to another host. It has only the deadline.
			if (domain === host || availableAt >= until) return true;
		}
		return false;
	}

	/** What the queue knows by now about the page of a running attempt. Nothing once discarded. */
	private requireActiveItem(item: QueueItem): QueueItem | undefined {
		if (this.activeItems.get(item.url) !== item) {
			throw new Error(`Queue item is not the current active attempt: ${item.url}`);
		}
		return this.pending.get(item.url);
	}

	markDone(item: QueueItem): void {
		this.requireActiveItem(item);
		this.activeItems.delete(item.url);
		if (!this.returning.delete(item.url)) this.pending.delete(item.url);
	}

	discard(): void {
		if (this.discarded) return;
		this.persistence.clear();
		this.discarded = true;
		this.pending.clear();
	}
}
