import type {
	CrawlCounters,
	CrawlEventMap,
	CrawlOptions,
} from "../../../shared/contracts/index.js";
import { createEmptyCrawlCounters, isCrawlCounters } from "../../../shared/contracts/index.js";
import type { QueueStats } from "../../../shared/contracts/pageData.js";
import { CountMap } from "../../utils/CountMap.js";
import type { CommittedTerminal, TerminalOutcome, TerminalRecord } from "./completion.js";
import type { Departure, HostRequest } from "./HostSchedule.js";
import { getCrawlUrlIdentity, isCanonicalDomainBudgetKey } from "./UrlPolicy.js";

const FAILURE_CIRCUIT_BREAKER_THRESHOLD = 20;

/**
 * How and why a run ends before its queue is empty. A `policy` stop is the crawl's own limit. It
 * and a `pause` let active pages finish. A `force-stop` discards the queue, and an `interrupt`
 * (process shutdown or a storage failure) keeps it.
 */
export interface StopRequest {
	readonly intent: "policy" | "pause" | "force-stop" | "interrupt";
	readonly reason: string;
}

export function endsAtOnce({ intent }: StopRequest): boolean {
	return intent === "force-stop" || intent === "interrupt";
}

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
	private readonly domainAdmissionCounts = new CountMap<string>();
	/** Hosts that an attempt may be charged to, besides the one that its page was admitted to. */
	private readonly attemptReservations = new Map<string, ReadonlySet<string>>();
	private readonly reservationCounts = new CountMap<string>();
	private consecutiveFailures = 0;

	private counters: CrawlCounters;
	private requestedStop: StopRequest | null = null;
	private readonly stopController = new AbortController();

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

	/** The request that decides how the run ends, if it has to end early. */
	get stop(): StopRequest | null {
		return this.requestedStop;
	}

	remainingAdmissionCapacity(): number {
		return this.options.maxPages - this.counters.pagesScanned - this.pendingDomains.size;
	}

	/** Failures before a pause say nothing about the site now, so they do not count towards a stop. */
	restoreTerminals(records: readonly TerminalRecord[]): void {
		const outcomes = { success: 0, failure: 0, skip: 0 };
		const terminals = new Map<string, { domain: string | null }>();
		for (const { url, outcome, chargedDomain } of records) {
			if (this.isKnown(url) || terminals.has(url)) {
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
		for (const url of terminals.keys()) this.terminalUrls.add(url);
	}

	restoreQueueAdmissions(records: ReadonlyArray<{ url: string; domain: string }>): void {
		if (records.length > this.remainingAdmissionCapacity()) {
			throw new Error("Restored queue exceeds the crawl page budget");
		}
		const urls = new Set<string>();
		for (const { url } of records) {
			if (this.isKnown(url) || urls.has(url)) {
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

	/** Every URL gets one admission in a crawl, whether it still waits or has ended. */
	private isKnown(url: string): boolean {
		return this.terminalUrls.has(url) || this.pendingDomains.has(url);
	}

	canAdmit(url: string, domain: string): boolean {
		if (this.isKnown(url) || !this.remainingAdmissionCapacity()) return false;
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
	 * So does the one of `shownOn`, whose document the page keeps if this request leads nowhere.
	 */
	tryDispatch(
		url: string,
		request: HostRequest,
		now = Date.now(),
		shownOn?: string,
	): Departure | { type: "full" } {
		const domain = request.host;
		const source = this.requirePendingAdmission(url);
		const needsSlot = domain !== source && !this.attemptReservations.get(url)?.has(domain);
		if (
			needsSlot &&
			this.hasDomainBudget &&
			this.domainOccupancy(domain) >= this.options.maxPagesPerDomain
		)
			return { type: "full" };
		const departure = request.tryLeave(now);
		if (departure.type === "left") this.reserveOnly(url, [domain, shownOn]);
		return departure;
	}

	/**
	 * Releases attempt-scoped reservations, except for the host that its document is charged to.
	 * The queued admission stays for a retry or a resumed crawl.
	 */
	releaseAttempt(url: string, chargedDomain?: string): void {
		this.reserveOnly(url, [chargedDomain]);
	}

	private reserveOnly(url: string, domains: readonly (string | undefined)[]): void {
		const source = this.pendingDomains.get(url);
		const reserved = new Set<string>();
		for (const domain of domains) if (domain && domain !== source) reserved.add(domain);
		for (const domain of this.attemptReservations.get(url) ?? [])
			this.reservationCounts.decrement(domain);
		for (const domain of reserved) this.reservationCounts.increment(domain);
		if (reserved.size) this.attemptReservations.set(url, reserved);
		else this.attemptReservations.delete(url);
	}

	private settleDomainAdmission(url: string, fromDomain: string, chargedDomain: string): void {
		this.releaseAttempt(url);
		if (fromDomain === chargedDomain || !this.hasDomainBudget) return;
		this.releaseDomainAdmission(fromDomain);
		this.restoreDomainAdmission(chargedDomain);
	}

	/** Records a request to end the run early and returns the one that decides how it ends. */
	requestStop(next: StopRequest): StopRequest {
		let decided = this.requestedStop ?? next;
		if (endsAtOnce(next) && !endsAtOnce(decided)) decided = next;
		else if (next.intent === "pause" && decided.intent === "policy")
			decided = { ...decided, intent: "pause" };
		this.requestedStop = decided;
		this.stopController.abort();
		return decided;
	}

	/** A zero per-domain limit means domains are unbudgeted. */
	private get hasDomainBudget(): boolean {
		return this.options.maxPagesPerDomain > 0;
	}

	/** Admissions plus in-flight redirect reservations charged against a domain. */
	private domainOccupancy(domain: string): number {
		return this.domainAdmissionCounts.get(domain) + this.reservationCounts.get(domain);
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

	private requirePendingAdmission(url: string): string {
		if (this.terminalUrls.has(url)) {
			throw new Error(`Cannot complete already-terminal URL: ${url}`);
		}
		const domain = this.pendingDomains.get(url);
		if (domain === undefined) throw new Error(`Missing crawl admission: ${url}`);
		return domain;
	}

	applyCommittedTerminal({ url, outcome, chargedDomain, counters }: CommittedTerminal): void {
		const sourceDomain = this.requirePendingAdmission(url);
		// Refuse the commit before any part of it counts.
		if (
			chargedDomain !== null &&
			chargedDomain !== sourceDomain &&
			this.hasDomainBudget &&
			this.domainAdmissionCounts.get(chargedDomain) >= this.options.maxPagesPerDomain
		) {
			throw new Error(`Cannot exceed the domain page budget for ${chargedDomain}`);
		}

		if (chargedDomain === null) {
			this.releaseAttempt(url);
			this.releaseDomainAdmission(sourceDomain);
		} else {
			this.settleDomainAdmission(url, sourceDomain, chargedDomain);
		}
		this.pendingDomains.delete(url);
		this.terminalUrls.add(url);
		this.counters = { ...counters };
		this.observeOutcome(outcome);
	}

	private observeOutcome(outcome: TerminalOutcome): void {
		this.consecutiveFailures = outcome === "failure" ? this.consecutiveFailures + 1 : 0;
		if (this.consecutiveFailures >= FAILURE_CIRCUIT_BREAKER_THRESHOLD) {
			this.requestStop({
				intent: "policy",
				reason: `Circuit breaker tripped after ${this.consecutiveFailures} consecutive failures`,
			});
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
			stopReason: this.stop?.reason ?? null,
		};
	}
}
