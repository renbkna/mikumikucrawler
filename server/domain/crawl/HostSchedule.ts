import { DOMAIN_DELAY_CONSTANTS } from "../../constants.js";
import { isRateLimitedStatus, shouldAdaptDomainDelay } from "./httpStatusPolicy.js";
import { isCanonicalDomainBudgetKey } from "./UrlPolicy.js";

/** What a resumed crawl has to know about a hostname. */
export interface DomainStateRecord {
	delayKey: string;
	delayMs: number;
	nextAllowedAt: number;
}

interface HostClock {
	/** The least time between two requests. */
	readonly delayMs: number;
	/** When the queue may start another page, which can still have to prepare its request. */
	readonly startAt: number;
	readonly lastLeftAt: number;
	/** The server asked for no requests before this. */
	readonly closedUntil: number;
}

/** A response that tells the crawler to slow down. */
export interface Refusal {
	statusCode: number;
	/** How long the server asked for no requests. */
	retryAfterMs?: number;
	/** How long the crawler itself leaves the refused page alone. */
	retryDelayMs?: number;
}

export type Departure =
	{ type: "left" } | { type: "wait"; waitMs: number } | { type: "closed"; until: number };

/** A request that is ready to go and stands in line for its hostname. Dispose it to give up. */
export interface HostRequest extends Disposable {
	readonly host: string;
	tryLeave(now?: number): Departure;
}

interface HostScheduleOptions {
	records?: readonly DomainStateRecord[];
	onChanged?: (record: DomainStateRecord) => void;
	/** Pages wait because the server of their host asked for no requests before a deadline. */
	onClosed?: (host: string, until: number) => void;
	/** A line ended before or after its estimated time, so pages of its host may start again. */
	onLineCleared?: () => void;
}

/**
 * Decides when a request may leave for a hostname. The page delay is a promise about requests
 * on the wire, and preparing one can take longer than the delay, for example to look up
 * robots.txt or to open a browser page. So the queue only paces how pages start, and every
 * document request asks again when it is ready to go.
 */
export class HostSchedule {
	private readonly clocks = new Map<string, HostClock>();
	private readonly lines = new Map<string, Set<HostRequest>>();
	/** Until when the listener knows that a host is closed. */
	private readonly reportedUntil = new Map<string, number>();
	private readonly onChanged: HostScheduleOptions["onChanged"];
	private readonly onClosed: HostScheduleOptions["onClosed"];
	private readonly onLineCleared: HostScheduleOptions["onLineCleared"];

	constructor(
		private readonly pageDelayMs: number,
		{ records = [], onChanged, onClosed, onLineCleared }: HostScheduleOptions = {},
	) {
		this.onChanged = onChanged;
		this.onClosed = onClosed;
		this.onLineCleared = onLineCleared;
		for (const { delayKey, delayMs, nextAllowedAt } of records) {
			const savedDelayMs = requireDelay(delayMs);
			if (!Number.isSafeInteger(nextAllowedAt) || nextAllowedAt < 0) {
				throw new Error(`Invalid persisted next-allowed timestamp for ${delayKey}`);
			}
			if (this.clocks.has(delayKey) || !isCanonicalDomainBudgetKey(delayKey)) {
				throw new Error(`Invalid or duplicate persisted hostname: ${delayKey}`);
			}
			this.clocks.set(delayKey, {
				delayMs: Math.max(savedDelayMs, pageDelayMs),
				startAt: nextAllowedAt,
				lastLeftAt: Number.NEGATIVE_INFINITY,
				closedUntil: nextAllowedAt,
			});
			// This may be a page delay instead of a deadline, but those are too short to be news.
			this.reportedUntil.set(delayKey, Date.now());
		}
	}

	/**
	 * Reports the closed hosts that something waits for, once each. A deadline that moves by a
	 * minute at most is no news: answers to requests that were in flight together do that.
	 */
	reportClosed(isAwaited: (host: string, until: number) => boolean, now = Date.now()): void {
		for (const [host, { closedUntil }] of this.clocks) {
			const reportedUntil = this.reportedUntil.get(host) ?? Number.NEGATIVE_INFINITY;
			const isNews = closedUntil > reportedUntil + DOMAIN_DELAY_CONSTANTS.MAX_MS;
			if (closedUntil <= now || !isNews || !isAwaited(host, closedUntil)) continue;
			this.reportedUntil.set(host, closedUntil);
			this.onClosed?.(host, closedUntil);
		}
	}

	getDelay(host: string): number {
		return this.clock(host).delayMs;
	}

	/** Zero unless the server closed the host for a while. */
	closedUntil(host: string): number {
		return this.clock(host).closedUntil;
	}

	/** Re-reading cached robots rules must neither restart a wait nor undo backoff. */
	setDelay(host: string, delayMs: number, now = Date.now()): void {
		const delay = requireDelay(delayMs);
		const known = this.clocks.get(host);
		if (known && delay <= known.delayMs) return;
		const raised = Math.max(delay, this.pageDelayMs);
		this.update(host, { delayMs: raised, startAt: now + raised });
	}

	/**
	 * Raises the recurring delay after a refusal, within its bound. Only a deadline of the server
	 * closes the host, and it can be later than any delay.
	 */
	backOff(
		host: string,
		{ statusCode, retryAfterMs, retryDelayMs }: Refusal,
		now = Date.now(),
	): void {
		if (!shouldAdaptDomainDelay(statusCode)) return;
		const rateLimited = isRateLimitedStatus(statusCode);
		const current = this.getDelay(host);
		const requested = rateLimited ? (retryAfterMs ?? retryDelayMs) : undefined;
		const delayMs = requireDelay(
			Math.min(Math.max(current, requested ?? current * 2), DOMAIN_DELAY_CONSTANTS.MAX_MS),
		);
		// Zero asks for no wait, like a missing field.
		const closedUntil = rateLimited && retryAfterMs ? now + retryAfterMs : 0;
		this.update(host, { delayMs, startAt: Math.max(now + delayMs, closedUntil), closedUntil });
	}

	/** Keeps every request back until a deadline the server gave, without a lasting slowdown. */
	close(host: string, until: number): void {
		if (until <= this.closedUntil(host)) return;
		this.update(host, { startAt: until, closedUntil: until });
	}

	/**
	 * Starts a page of this host and returns zero, or returns how long the queue should wait.
	 * Requests that are already in line go first, and no page starts meanwhile. That leaves the
	 * job to other hosts, but a page that takes longer to prepare than the one before is late for
	 * its turn: rendered pages of a single host leave about 205 ms apart instead of 200.
	 */
	tryStart(host: string, now = Date.now()): number {
		const clock = this.clock(host);
		const waiting = this.lines.get(host)?.size;
		if (waiting) return Math.max(timeUntilTurn(clock, waiting, now), clock.startAt - now);
		if (clock.startAt > now) return clock.startAt - now;
		// Nothing left yet, so there is nothing a resumed crawl would have to remember.
		this.clocks.set(host, { ...clock, startAt: now + clock.delayMs });
		return 0;
	}

	/** Puts a request in line that took `preparedMs` to get ready after its page was started. */
	enter(host: string, preparedMs = 0): HostRequest {
		const line = this.lines.get(host) ?? new Set<HostRequest>();
		const giveUp = () => {
			if (!line.delete(request) || line.size > 0) return;
			this.lines.delete(host);
			this.onLineCleared?.();
		};
		const request: HostRequest = {
			host,
			tryLeave: (now = Date.now()) => {
				const clock = this.clock(host);
				if (clock.closedUntil > now) return { type: "closed", until: clock.closedUntil };
				const ahead = [...line].indexOf(request);
				if (ahead < 0) throw new Error(`Request to ${host} is no longer in line`);
				const waitMs = timeUntilTurn(clock, ahead, now);
				if (waitMs > 0) return { type: "wait", waitMs };
				// The next page should be ready when its turn comes, if it takes as long as this one.
				this.update(host, { lastLeftAt: now, startAt: now + clock.delayMs - preparedMs });
				giveUp();
				return { type: "left" };
			},
			[Symbol.dispose]: giveUp,
		};
		line.add(request);
		this.lines.set(host, line);
		return request;
	}

	private clock(host: string): HostClock {
		return (
			this.clocks.get(host) ?? {
				delayMs: this.pageDelayMs,
				startAt: 0,
				lastLeftAt: Number.NEGATIVE_INFINITY,
				closedUntil: 0,
			}
		);
	}

	/** Times only move forward, and nothing changes unless the record was saved. */
	private update(host: string, change: Partial<HostClock>): void {
		const current = this.clock(host);
		const next = {
			...current,
			...change,
			startAt: Math.max(current.startAt, change.startAt ?? 0),
			closedUntil: Math.max(current.closedUntil, change.closedUntil ?? 0),
		};
		this.onChanged?.(
			Object.freeze({
				delayKey: host,
				delayMs: next.delayMs,
				nextAllowedAt: Math.max(next.startAt, next.lastLeftAt + next.delayMs),
			}),
		);
		this.clocks.set(host, next);
	}
}

function timeUntilTurn({ lastLeftAt, delayMs }: HostClock, ahead: number, now: number): number {
	const waitMs = Math.max(lastLeftAt + delayMs - now, 0) + ahead * delayMs;
	return ahead > 0 ? Math.max(waitMs, 1) : waitMs;
}

function requireDelay(delayMs: number): number {
	if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > DOMAIN_DELAY_CONSTANTS.MAX_MS) {
		throw new Error(
			`Domain delay must be finite and between 0 and ${DOMAIN_DELAY_CONSTANTS.MAX_MS}ms`,
		);
	}
	return Math.ceil(delayMs);
}
