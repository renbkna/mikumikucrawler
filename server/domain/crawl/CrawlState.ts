import type {
	CrawlCounters,
	CrawlEventMap,
	CrawlOptions,
} from "../../../shared/contracts/index.js";
import { createEmptyCrawlCounters, isCrawlCounters } from "../../../shared/contracts/index.js";
import type { QueueStats } from "../../../shared/contracts/pageData.js";
import { DOMAIN_DELAY_CONSTANTS } from "../../constants.js";
import { CountMap } from "../../utils/CountMap.js";
import {
	type CommittedTerminal,
	deriveTerminalCounters,
	type TerminalOutcome,
	type TerminalRecord,
} from "./completion.js";
import { shouldAdaptDomainDelay } from "./httpStatusPolicy.js";
import { getCrawlUrlIdentity, isCanonicalDomainBudgetKey } from "./UrlPolicy.js";

const FAILURE_CIRCUIT_BREAKER_THRESHOLD = 20;

interface CrawlStateRestore {
	/** Durable counters of a resumed crawl; a new crawl starts from zero. */
	initialCounters?: CrawlCounters;
	initialDomainStates?: DomainStateRecord[];
	startedAtMs?: number;
	onDomainStateChanged?: (record: DomainStateRecord) => void;
}

interface QueueSnapshot {
	activeRequests: number;
	queueLength: number;
}

export interface DomainStateRecord {
	delayKey: string;
	delayMs: number;
	nextAllowedAt: number;
}

export class CrawlState {
	private readonly terminalUrls = new Set<string>();
	private readonly pendingDomains = new Map<string, string>();
	private readonly domains = new Map<string, DomainStateRecord>();
	private readonly domainPageCounts = new CountMap<string>();
	private readonly domainAdmissionCounts = new CountMap<string>();
	private readonly redirectReservations = new Map<string, string>();
	private readonly redirectReservationCounts = new CountMap<string>();
	private consecutiveFailures = 0;

	private readonly counters: CrawlCounters;
	private requestedStopReason: string | null = null;

	get stopReason(): string | null {
		return this.requestedStopReason;
	}

	private readonly startedAtMs: number;
	private readonly onDomainStateChanged: CrawlStateRestore["onDomainStateChanged"];

	constructor(
		private readonly options: CrawlOptions,
		{
			initialCounters,
			initialDomainStates = [],
			startedAtMs = Date.now(),
			onDomainStateChanged,
		}: CrawlStateRestore = {},
	) {
		this.startedAtMs = startedAtMs;
		this.onDomainStateChanged = onDomainStateChanged;
		if (initialCounters !== undefined && !isCrawlCounters(initialCounters)) {
			throw new Error("Cannot restore crawl state from invalid counters");
		}
		this.counters = initialCounters ? { ...initialCounters } : createEmptyCrawlCounters();
		if (this.counters.pagesScanned > options.maxPages)
			throw new Error("Persisted counters exceed the crawl page budget");
		for (const record of initialDomainStates) {
			const delayMs = this.requireDomainDelay(record.delayMs);
			if (!Number.isSafeInteger(record.nextAllowedAt) || record.nextAllowedAt < 0) {
				throw new Error(`Invalid persisted next-allowed timestamp for ${record.delayKey}`);
			}
			if (this.domains.has(record.delayKey) || !isCanonicalDomainBudgetKey(record.delayKey)) {
				throw new Error(`Invalid or duplicate persisted hostname: ${record.delayKey}`);
			}
			this.domains.set(record.delayKey, {
				...record,
				delayMs: Math.max(delayMs, this.options.crawlDelay),
			});
		}
	}

	private requireDomainDelay(delayMs: number): number {
		if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > DOMAIN_DELAY_CONSTANTS.MAX_MS) {
			throw new Error(
				`Domain delay must be finite and between 0 and ${DOMAIN_DELAY_CONSTANTS.MAX_MS}ms`,
			);
		}
		return Math.ceil(delayMs);
	}

	get isStopRequested(): boolean {
		return this.requestedStopReason !== null;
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

	restoreTerminals(records: readonly TerminalRecord[]): void {
		const outcomes = { success: 0, failure: 0, skip: 0 };
		const terminals = new Map<string, { outcome: TerminalOutcome; domain: string | null }>();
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
			terminals.set(url, {
				outcome,
				domain: chargedDomain,
			});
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
		for (const [url, { outcome, domain }] of terminals) {
			this.terminalUrls.add(url);
			this.observeOutcome(outcome);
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

	// Until dispatch, a timeout charges the last host contacted. Keep its slot reserved.
	tryDispatchRedirect(
		url: string,
		domain: string,
		now = Date.now(),
	): { type: "ready" } | { type: "full" } | { type: "wait"; waitMs: number } {
		const source = this.requirePendingAdmission(url);
		const current = this.redirectReservations.get(url);
		const needsSlot = domain !== source && domain !== current;
		if (
			needsSlot &&
			this.hasDomainBudget &&
			this.domainOccupancy(domain) >= this.options.maxPagesPerDomain
		)
			return { type: "full" };
		const waitMs = this.timeUntilDomainReady(domain, now);
		if (waitMs > 0) return { type: "wait", waitMs };
		this.reserveDomain(domain, now);
		if (current !== domain) {
			this.releaseRedirectReservation(url);
			if (domain !== source) {
				this.redirectReservations.set(url, domain);
				this.redirectReservationCounts.increment(domain);
			}
		}
		return { type: "ready" };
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
	}

	/** Re-reading cached robots rules must neither restart a wait nor undo backoff. */
	setDomainDelay(domain: string, delayMs: number, now = Date.now()): void {
		const delay = this.requireDomainDelay(delayMs);
		const current = this.domains.get(domain);
		if (current && delay <= current.delayMs) return;
		this.updateDomain(domain, Math.max(delay, this.options.crawlDelay), now);
	}

	getDomainDelay(domain: string): number {
		return this.domains.get(domain)?.delayMs ?? this.options.crawlDelay;
	}

	timeUntilDomainReady(domain: string, now = Date.now()): number {
		return Math.max((this.domains.get(domain)?.nextAllowedAt ?? 0) - now, 0);
	}

	reserveDomain(domain: string, now = Date.now()): void {
		this.updateDomain(domain, this.getDomainDelay(domain), now);
	}

	private updateDomain(delayKey: string, delayMs: number, now: number, minimumWaitMs = 0): void {
		const nextAllowedAt = Math.max(
			this.domains.get(delayKey)?.nextAllowedAt ?? 0,
			now + Math.max(delayMs, minimumWaitMs),
		);
		const record = Object.freeze({ delayKey, delayMs, nextAllowedAt });
		this.onDomainStateChanged?.(record);
		this.domains.set(delayKey, record);
	}

	adaptDomainDelay(domain: string, statusCode: number, retryAfterMs?: number): void {
		if (!shouldAdaptDomainDelay(statusCode)) {
			return;
		}

		const currentDelay = this.getDomainDelay(domain);
		const proposedDelay =
			statusCode === 403
				? Math.max(currentDelay * 2, this.options.crawlDelay)
				: Math.max(currentDelay, retryAfterMs ?? currentDelay * 2);
		const nextDelay = Number.isFinite(proposedDelay)
			? Math.min(proposedDelay, DOMAIN_DELAY_CONSTANTS.MAX_MS)
			: DOMAIN_DELAY_CONSTANTS.MAX_MS;
		// The recurring delay is bounded. A one-off server deadline can be later.
		this.updateDomain(
			domain,
			this.requireDomainDelay(nextDelay),
			Date.now(),
			Number.isSafeInteger(retryAfterMs) ? retryAfterMs : undefined,
		);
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
