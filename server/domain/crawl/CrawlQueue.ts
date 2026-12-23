import type { CrawlOptions } from "../../../shared/contracts/index.js";
import type { CrawlState } from "./CrawlState.js";
import type { HostSchedule } from "./HostSchedule.js";
import { getCrawlUrlIdentity } from "./UrlPolicy.js";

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
	 * Every unfinished item in dispatch order, like the durable queue. An active item stays until
	 * its attempt is done, so an item that comes back unchanged keeps its place.
	 */
	private readonly pending = new Map<string, QueueItem>();
	private readonly activeItems = new Map<string, QueueItem>();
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
		for (const item of this.activeItems.values()) {
			if (this.pending.get(item.url) === item) count--;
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

	/**
	 * Lets a page that still waits count from this path when it is shorter than the known one. The
	 * page keeps its place. Once it is being requested, its path is settled.
	 */
	shortenPath({ url, depth, parentUrl }: FoundPage): void {
		const waiting = this.pending.get(url);
		if (!waiting || waiting === this.activeItems.get(url) || depth >= waiting.depth) return;
		const shortened = Object.freeze({ ...waiting, depth, parentUrl });
		this.persistence.shortenPath(shortened);
		this.pending.set(url, shortened);
	}

	tryScheduleRetry(item: QueueItem, delayMs: number, redirectUrl: string | null = null): boolean {
		this.requireActiveItem(item);
		if (this.discarded) return false;
		if (this.pending.get(item.url) !== item) {
			throw new Error(`Retry already scheduled for active item: ${item.url}`);
		}
		const availableAt = Date.now() + delayMs;
		if (!Number.isSafeInteger(availableAt) || delayMs < 0) {
			throw new Error("Retry delay must produce a finite, nonnegative safe timestamp");
		}
		if (item.retries >= this.options.retryLimit) return false;
		const retryItem: QueueItem = Object.freeze({
			...item,
			...(redirectUrl !== null ? { redirectUrl } : {}),
			retries: item.retries + 1,
			availableAt,
		});

		this.persistence.reschedule(retryItem);
		this.pending.delete(retryItem.url);
		this.pending.set(retryItem.url, retryItem);
		return true;
	}

	/**
	 * Takes back an item that gave up its turn. Nothing was learned about the page, so it keeps
	 * its retries, its history and its place.
	 */
	postpone(item: QueueItem, availableAt = item.availableAt): void {
		this.requireActiveItem(item);
		if (this.discarded) return;
		const postponed = Object.freeze({ ...item, availableAt });
		if (availableAt !== item.availableAt) this.persistence.reschedule(postponed);
		this.pending.set(postponed.url, postponed);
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

	private requireActiveItem(item: QueueItem): void {
		if (this.activeItems.get(item.url) !== item) {
			throw new Error(`Queue item is not the current active attempt: ${item.url}`);
		}
	}

	markDone(item: QueueItem): void {
		this.requireActiveItem(item);
		this.activeItems.delete(item.url);
		if (this.pending.get(item.url) === item) this.pending.delete(item.url);
	}

	discard(): void {
		if (this.discarded) return;
		this.persistence.clear();
		this.discarded = true;
		this.pending.clear();
	}
}
