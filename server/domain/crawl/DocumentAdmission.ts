import { setTimeout as sleep } from "node:timers/promises";
import type { CrawlOptions } from "../../../shared/contracts/index.js";
import { DOMAIN_DELAY_CONSTANTS, TIMEOUT_CONSTANTS } from "../../constants.js";
import { OutboundPolicyError } from "../../outbound/HttpClient.js";
import { onAbort } from "../../utils/abort.js";
import type { AcquisitionDeadline } from "./AcquisitionDeadline.js";
import type { RobotsGate } from "./CrawlAdmissionPolicy.js";
import type { QueueItem } from "./CrawlQueue.js";
import type { CrawlState } from "./CrawlState.js";
import type { Acquisition } from "./completion.js";
import type { Departure, HostSchedule } from "./HostSchedule.js";
import type { DocumentNavigation, DocumentRequests } from "./rendering/contracts.js";
import { type CrawlUrlIdentity, getCrawlUrlIdentity } from "./UrlPolicy.js";

/** Where the requests of a page have led. */
interface Position extends Pick<Acquisition, "redirectUrl"> {
	chargedDomain: string;
	destination: string;
}

/**
 * One try at a page and how far its requests have got. Its position is the one of the shown
 * document, or of the last request until there is one.
 */
export interface PageAttempt extends Acquisition, Position {
	readonly item: QueueItem;
	/** Whether the page is the local seed. Only its own first request may stay on this machine. */
	readonly allowLocalhost: boolean;
	readonly startedAt: number;
	/** Whether any request of this attempt left. */
	contacted: boolean;
	readonly deadline: AcquisitionDeadline;
}

/** The turn of a request will not come soon. A page that ends with it goes back to the queue. */
export class AttemptPostponed extends Error {
	constructor(
		message = "The page gave up its turn",
		readonly availableAt?: number,
	) {
		super(message);
		this.name = "AttemptPostponed";
	}
}

/** A request leads to where the user's own settings do not go. Nothing went wrong. */
export class DestinationExcluded extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DestinationExcluded";
	}
}

/** Why the crawl holds back a request that it could send. */
type Refusal = AttemptPostponed | DestinationExcluded;

/** Runs the checks of a request and lets `refuse` say what a refusal means for the page. */
async function checked<T>(checks: Promise<T>, refuse: (refusal: Refusal) => Error): Promise<T> {
	try {
		return await checks;
	} catch (error) {
		if (error instanceof AttemptPostponed || error instanceof DestinationExcluded)
			throw refuse(error);
		throw error;
	}
}

/**
 * Waiting saves the requests that led to this one from being sent again. A page that sent none
 * loses only its place, and would keep a job and a browser page from others meanwhile. It waits
 * as long as a fetch may take, or for one turn of a slow host.
 */
function isWorthWaiting(waitMs: number, closed: boolean, contacted: boolean, delayMs: number) {
	if (contacted) return !closed || waitMs <= DOMAIN_DELAY_CONSTANTS.MAX_MS;
	return waitMs <= Math.max(TIMEOUT_CONSTANTS.DOCUMENT_FETCH, closed ? 0 : delayMs);
}

/**
 * Decides for every request on the way to a page's document whether it may leave, and holds it
 * back until its host's turn. A request that may not leave, or not soon, ends the whole attempt.
 */
export class DocumentAdmission {
	constructor(
		private readonly deps: {
			options: Pick<CrawlOptions, "followExternalLinks">;
			state: Pick<CrawlState, "stopSignal" | "tryDispatch">;
			hosts: HostSchedule;
			robots: RobotsGate;
			eventSink: { log(message: string): void };
		},
	) {}

	/** `acquired` aborts when the document has arrived: a page script then navigates for nobody. */
	createNavigation(
		source: CrawlUrlIdentity,
		attempt: PageAttempt,
		acquired: AbortSignal,
	): DocumentNavigation {
		const { state } = this.deps;
		const requests = (
			position: Position,
			refuse: (refusal: Refusal) => Error,
		): DocumentRequests => ({
			authorize: (url, transport = attempt.deadline.signal) => {
				const signal = AbortSignal.any([transport, acquired]);
				return checked(this.admit(attempt, position, source, url, signal), refuse);
			},
			onRedirect(url) {
				position.redirectUrl = url;
			},
		});
		return {
			allowLocalhost: attempt.allowLocalhost,
			...requests(attempt, (refusal) => this.end(attempt, refusal)),
			leave() {
				const { chargedDomain, destination, redirectUrl } = attempt;
				const position: Position = { chargedDomain, destination, redirectUrl };
				return {
					...requests(position, ({ message }) => new OutboundPolicyError(message)),
					onArrival() {
						Object.assign(attempt, position);
					},
				};
			},
			queued: async (wait) => {
				// Others can take minutes, so a crawl that has to end early leaves the page for later.
				// What is free is taken at once, before the event loop turns.
				let waiting = true;
				using _giveUp = onAbort(state.stopSignal, () => {
					setImmediate(() => {
						if (waiting) this.end(attempt, new AttemptPostponed());
					});
				});
				try {
					return await attempt.deadline.suspend(wait);
				} finally {
					waiting = false;
				}
			},
		};
	}

	/** What robots.txt says about the page itself, asked before its attempt fetches anything. */
	readRobots(
		attempt: PageAttempt,
		source: CrawlUrlIdentity,
		signal: AbortSignal,
		evaluation: { allowLocalhostOnInitialRequest: boolean },
	) {
		return checked(this.evaluateRobots(attempt, source, signal, evaluation), (refusal) =>
			this.end(attempt, refusal),
		);
	}

	/** Resolves in the moment a request for a document may leave. Rejects with a refusal otherwise. */
	private async admit(
		attempt: PageAttempt,
		position: Position,
		source: CrawlUrlIdentity,
		url: string,
		signal: AbortSignal,
	): Promise<void> {
		const { options } = this.deps;
		const destination = getCrawlUrlIdentity(url);
		if ("error" in destination) {
			throw new OutboundPolicyError(destination.error);
		}
		const host = destination.domainBudgetKey;
		// The queued page itself was checked before the attempt began to fetch it.
		if (attempt.contacted) {
			if (!options.followExternalLinks && destination.originKey !== source.originKey) {
				throw new DestinationExcluded(
					`Cross-origin document navigation requires external links enabled: ${url}`,
				);
			}
			await this.checkRobots(attempt, destination, url, signal);
		}
		const shownOn = position === attempt ? undefined : attempt.chargedDomain;
		await this.takeTurn(attempt, host, signal, shownOn);
		attempt.contacted = true;
		position.chargedDomain = host;
		position.destination = destination.canonicalUrl;
	}

	/**
	 * Asks for the rules while the host takes requests, because the lookup is one too. When the
	 * answer itself closes the host, a go-ahead is out of date by the time the host opens again.
	 */
	private async evaluateRobots(
		attempt: PageAttempt,
		destination: CrawlUrlIdentity,
		signal: AbortSignal,
		evaluation?: { allowLocalhostOnInitialRequest?: boolean },
	) {
		const { hosts } = this.deps;
		const host = destination.domainBudgetKey;
		for (;;) {
			const until = hosts.closedUntil(host);
			if (until > Date.now()) {
				await this.hold(attempt, host, { type: "closed", until }, signal);
				continue;
			}
			const robots = await this.deps.robots.evaluate(destination, signal, evaluation);
			signal.throwIfAborted();
			const refused = robots.type === "disallowed" || robots.type === "blocked";
			if (refused || hosts.closedUntil(host) <= Date.now()) return robots;
		}
	}

	private async checkRobots(
		attempt: PageAttempt,
		destination: CrawlUrlIdentity,
		url: string,
		signal: AbortSignal,
	): Promise<void> {
		const robots = await this.evaluateRobots(attempt, destination, signal);
		if (robots.type === "blocked") {
			throw new OutboundPolicyError(robots.reason);
		}
		if (robots.type === "disallowed") {
			throw new DestinationExcluded(`Document destination is disallowed by robots.txt: ${url}`);
		}
		if (robots.type === "unavailable") {
			this.deps.eventSink.log(
				`[Robots] Continuing because document-destination robots.txt is unavailable for ${url}: ${robots.reason}`,
			);
		}
	}

	/** Resolves in the moment the request may leave, however long others are in front of it. */
	private async takeTurn(
		attempt: PageAttempt,
		host: string,
		signal: AbortSignal,
		shownOn: string | undefined,
	): Promise<void> {
		const { state, hosts } = this.deps;
		// Only the first request of a page was paced by the queue when the page started.
		using request = hosts.enter(host, attempt.contacted ? 0 : Date.now() - attempt.startedAt);
		for (;;) {
			signal.throwIfAborted();
			const dispatch = state.tryDispatch(attempt.item.url, request, Date.now(), shownOn);
			if (dispatch.type === "left") return;
			if (dispatch.type === "full") {
				throw new DestinationExcluded(`Document destination domain budget exhausted: ${host}`);
			}
			await this.hold(attempt, host, dispatch, signal);
		}
	}

	/** Lets time pass outside every limit of the page, or gives up the turn when that is better. */
	private async hold(
		attempt: PageAttempt,
		host: string,
		departure: Exclude<Departure, { type: "left" }>,
		signal: AbortSignal,
	): Promise<void> {
		const { state, hosts } = this.deps;
		if (state.stopSignal.aborted) throw new AttemptPostponed();
		const closed = departure.type === "closed";
		const waitMs = closed ? Math.max(departure.until - Date.now(), 0) : departure.waitMs;
		if (!isWorthWaiting(waitMs, closed, attempt.contacted, hosts.getDelay(host))) {
			if (!closed) throw new AttemptPostponed();
			throw new AttemptPostponed(
				`${host} asked to wait ${Math.ceil(waitMs / 1000)}s`,
				departure.until,
			);
		}
		const wake = AbortSignal.any([signal, state.stopSignal]);
		await attempt.deadline.suspend(() =>
			sleep(waitMs, undefined, { signal: wake }).catch(() => undefined),
		);
		signal.throwIfAborted();
	}

	/** Cancels the whole attempt, because its transport may be waiting on more than this request. */
	private end(attempt: PageAttempt, refusal: Refusal): Error {
		if (refusal instanceof AttemptPostponed && refusal.availableAt !== undefined) {
			this.deps.eventSink.log(`[Crawler] Postponed: ${attempt.item.url} — ${refusal.message}`);
		}
		attempt.deadline.cancel(refusal);
		return refusal;
	}
}
