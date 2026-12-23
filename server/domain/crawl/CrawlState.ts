import type {
	CrawlCounters,
	CrawlEventMap,
	CrawlOptions,
} from "../../../shared/contracts/index.js";
import { createEmptyCrawlCounters, isCrawlCounters } from "../../../shared/contracts/index.js";
import type { QueueStats } from "../../../shared/contracts/pageData.js";
import { CountMap } from "../../utils/CountMap.js";
import {
	type CommittedTerminal,
	deriveTerminalCounters,
	type TerminalOutcome,
	type TerminalRecord,
} from "./completion.js";
import type { Departure, HostRequest } from "./HostSchedule.js";
import { getCrawlUrlIdentity, isCanonicalDomainBudgetKey } from "./UrlPolicy.js";

const FAILURE_CIRCUIT_BREAKER_THRESHOLD = 20;

interface CrawlStateRestore {
	/** Durable counters of a resumed crawl; a new crawl starts from zero. */
	initialCounters?: CrawlCounters;
	startedAtMs?: number;
}

interface QueueSnapshot {
	activeRequests: number;
	queueLength: number;
}

export class CrawlState {
	private readonly terminalUrls = new Set<string>();
	private readonly pendingDomains = new Map<string, string>();
	private readonly domainPageCounts = new CountMap<string>();
	private readonly domainAdmissionCounts = new CountMap<string>();
	private readonly redirectReservations = new Map<string, string>();
	private readonly redirectReservationCounts = new CountMap<string>();
	private consecutiveFailures = 0;

	private readonly counters: CrawlCounters;
	private requestedStopReason: string | null = null;
	private readonly stopController = new AbortController();

	get stopReason(): string | null {
		return this.requestedStopReason;
	}

	private readonly startedAtMs: number;

	constructor(
		private readonly options: CrawlOptions,
		{ initialCounters, startedAtMs = Date.now() }: CrawlStateRestore = {},
	) {
		this.startedAtMs = startedAtMs;
		if (initialCounters !== undefined && !isCrawlCounters(initialCounters)) {
			throw new Error("Cannot restore crawl state from invalid counters");
		}
		this.counters = initialCounters ? { ...initialCounters } : createEmptyCrawlCounters();
		if (this.counters.pagesScanned > options.maxPages)
			throw new Error("Persisted counters exceed the crawl page budget");
	}

	/** Aborts when the crawl has to end early, also while active pages may still finish. */
	get stopSignal(): AbortSignal {
		return this.stopController.signal;
	}

	get isStopRequested(): boolean {
		return this.stopSignal.aborted;
	}

	hasPageCapacity(): boolean {
		return this.counters.pagesScanned < this.options.maxPages;
	}

	remainingAdmissionCapacity(): number {
		return this.options.maxPages - this.counters.pagesScanned - this.pendingDomains.size;
	}

	hasVisited(url: string): boolean {
		return this.terminalUrls.has(url);
	}

	/** Failures before a pause say nothing about the site now, so they do not count towards a stop. */
	restoreTerminals(records: readonly TerminalRecord[]): void {
		const outcomes = { success: 0, failure: 0, skip: 0 };
		const terminals = new Map<string, { domain: string | null }>();
		for (const { url, outcome, chargedDomain } of records) {
			if (this.hasVisited(url) || this.pendingDomains.has(url) || terminals.has(url)) {
				throw new Error(`Cannot restore duplicate terminal URL: ${url}`);
			}
			const identity = getCrawlUrlIdentity(url);
			if ("error" in identity || identity.canonicalUrl !== url) {
				throw new Error(`Cannot restore invalid terminal URL: ${url}`);
			}
			if (chargedDomain !== null && !isCanonicalDomainBudgetKey(chargedDomain)) {
				throw new Error(`Cannot restore invalid charged domain: ${chargedDomain}`);
			}
			terminals.set(url, { domain: chargedDomain });
			outcomes[outcome]++;
		}
		if (records.length !== this.counters.pagesScanned) {
			throw new Error("Persisted terminal rows must match the durable terminal counter");
		}
		if (
			outcomes.success !== this.counters.successCount ||
			outcomes.failure !== this.counters.failureCount ||
			outcomes.skip !== this.counters.skippedCount
		) {
			throw new Error("Persisted terminal outcomes must match the durable counters");
		}
		this.restoreDomainCounts(terminals.values());
		for (const [url, { domain }] of terminals) {
			this.terminalUrls.add(url);
			if (domain !== null) this.domainPageCounts.increment(domain);
		}
	}

	restoreQueueAdmissions(records: ReadonlyArray<{ url: string; domain: string }>): void {
		if (records.length > this.remainingAdmissionCapacity()) {
			throw new Error("Restored queue exceeds the crawl page budget");
		}
		const urls = new Set<string>();
		for (const { url } of records) {
			if (this.hasVisited(url) || this.pendingDomains.has(url) || urls.has(url)) {
				throw new Error(`Cannot restore duplicate admitted URL: ${url}`);
			}
			urls.add(url);
		}
		this.restoreDomainCounts(records);
		for (const { url, domain } of records) this.pendingDomains.set(url, domain);
	}

	private restoreDomainCounts(records: Iterable<{ domain: string | null }>): void {
		if (!this.hasDomainBudget) return;
		const counts = new Map<string, number>();
		for (const { domain } of records) {
			if (domain === null) continue;
			const count = (counts.get(domain) ?? 0) + 1;
			if (this.domainOccupancy(domain) + count > this.options.maxPagesPerDomain) {
				throw new Error(`Restored queue exceeds the domain page budget for ${domain}`);
			}
			counts.set(domain, count);
		}
		for (const [domain, count] of counts) this.domainAdmissionCounts.increment(domain, count);
	}

	canAdmit(url: string, domain: string): boolean {
		if (this.hasVisited(url) || this.pendingDomains.has(url) || !this.remainingAdmissionCapacity())
			return false;
		return !this.hasDomainBudget || this.domainOccupancy(domain) < this.options.maxPagesPerDomain;
	}

	recordAdmission(url: string, domain: string): void {
		if (!this.canAdmit(url, domain)) {
			throw new Error(`Cannot record unavailable crawl admission: ${url}`);
		}
		this.pendingDomains.set(url, domain);
		this.restoreDomainAdmission(domain);
	}

	/**
	 * Charges the budget of the request's host and takes its turn there, or changes nothing.
	 * Until it leaves, a failure still charges the last host contacted, so that slot stays reserved.
	 */
	tryDispatch(url: string, request: HostRequest, now = Date.now()): Departure | { type: "full" } {
		const domain = request.host;
		const source = this.requirePendingAdmission(url);
		const current = this.redirectReservations.get(url);
		const needsSlot = domain !== source && domain !== current;
		if (
			needsSlot &&
			this.hasDomainBudget &&
			this.domainOccupancy(domain) >= this.options.maxPagesPerDomain
		)
			return { type: "full" };
		const departure = request.tryLeave(now);
		if (departure.type !== "left") return departure;
		if (current !== domain) {
			this.releaseRedirectReservation(url);
			if (domain !== source) {
				this.redirectReservations.set(url, domain);
				this.redirectReservationCounts.increment(domain);
			}
		}
		return departure;
	}

	/** Release attempt-scoped reservations while retaining the queued admission for retry/resume. */
	releaseAttempt(url: string): void {
		this.releaseRedirectReservation(url);
	}

	private releaseRedirectReservation(url: string): void {
		const domain = this.redirectReservations.get(url);
		if (!domain) return;
		this.redirectReservations.delete(url);
		this.redirectReservationCounts.decrement(domain);
	}

	private settleDomainAdmission(url: string, fromDomain: string, chargedDomain: string): void {
		this.releaseRedirectReservation(url);
		if (fromDomain === chargedDomain || !this.hasDomainBudget) return;
		this.releaseDomainAdmission(fromDomain);
		this.restoreDomainAdmission(chargedDomain);
	}

	requestStop(reason: string, options: { overrideReason?: boolean } = {}): void {
		this.requestedStopReason =
			options.overrideReason || this.stopReason === null ? reason : this.stopReason;
		this.stopController.abort();
	}

	/** A zero per-domain limit means domains are unbudgeted. */
	private get hasDomainBudget(): boolean {
		return this.options.maxPagesPerDomain > 0;
	}

	/** Admissions plus in-flight redirect reservations charged against a domain. */
	private domainOccupancy(domain: string): number {
		return this.domainAdmissionCounts.get(domain) + this.redirectReservationCounts.get(domain);
	}

	private restoreDomainAdmission(domain: string): void {
		if (!this.hasDomainBudget) return;
		if (this.domainAdmissionCounts.get(domain) >= this.options.maxPagesPerDomain) {
			throw new Error(`Cannot exceed the domain page budget for ${domain}`);
		}
		this.domainAdmissionCounts.increment(domain);
	}

	private releaseDomainAdmission(domain: string): void {
		if (!this.hasDomainBudget) return;
		if (!this.domainAdmissionCounts.decrement(domain)) {
			throw new Error(`Cannot release missing domain admission: ${domain}`);
		}
	}

	isDomainBudgetExceeded(domain: string): boolean {
		return (
			this.hasDomainBudget && this.domainPageCounts.get(domain) >= this.options.maxPagesPerDomain
		);
	}

	private requirePendingAdmission(url: string): string {
		if (this.terminalUrls.has(url)) {
			throw new Error(`Cannot complete already-terminal URL: ${url}`);
		}
		const domain = this.pendingDomains.get(url);
		if (domain === undefined) throw new Error(`Missing crawl admission: ${url}`);
		return domain;
	}

	applyCommittedTerminal(commit: CommittedTerminal): void {
		const { url, outcome, chargedDomain } = commit;
		const sourceDomain = this.requirePendingAdmission(url);
		const nextCounters = deriveTerminalCounters(this.counters, outcome, commit.effects);
		if (!Bun.deepEquals(nextCounters, commit.counters, true)) {
			throw new Error("Runtime counters diverged from the committed crawl aggregate");
		}
		if (chargedDomain !== null) {
			if (!isCanonicalDomainBudgetKey(chargedDomain)) {
				throw new Error(`Invalid committed domain: ${chargedDomain}`);
			}
			if (
				chargedDomain !== sourceDomain &&
				this.hasDomainBudget &&
				this.domainAdmissionCounts.get(chargedDomain) >= this.options.maxPagesPerDomain
			) {
				throw new Error(`Cannot exceed the domain page budget for ${chargedDomain}`);
			}
		}

		// Validate all durable facts before changing any projection of the completion.
		if (chargedDomain === null) {
			this.releaseRedirectReservation(url);
			this.releaseDomainAdmission(sourceDomain);
		} else {
			this.settleDomainAdmission(url, sourceDomain, chargedDomain);
			this.domainPageCounts.increment(chargedDomain);
		}
		this.pendingDomains.delete(url);
		this.terminalUrls.add(url);
		Object.assign(this.counters, nextCounters);
		this.observeOutcome(outcome);
	}

	private observeOutcome(outcome: TerminalOutcome): void {
		this.consecutiveFailures = outcome === "failure" ? this.consecutiveFailures + 1 : 0;
		if (this.consecutiveFailures >= FAILURE_CIRCUIT_BREAKER_THRESHOLD) {
			this.requestStop(
				`Circuit breaker tripped after ${this.consecutiveFailures} consecutive failures`,
			);
		}
	}

	snapshotCounters(): CrawlCounters {
		return { ...this.counters };
	}

	buildProgress(queue: QueueSnapshot): CrawlEventMap["crawl.progress"] {
		const snapshot = this.snapshotCounters();
		const elapsedSeconds = Math.max(Math.floor((Date.now() - this.startedAtMs) / 1000), 0);
		const pagesPerSecond =
			elapsedSeconds > 0 ? Number((snapshot.pagesScanned / elapsedSeconds).toFixed(2)) : 0;
		const queueStats: QueueStats = {
			...queue,
			elapsedTime: elapsedSeconds,
			pagesPerSecond,
		};

		return {
			counters: snapshot,
			queue: queueStats,
			stopReason: this.stopReason,
		};
	}
}
