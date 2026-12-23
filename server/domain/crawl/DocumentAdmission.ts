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
import type { DestinationAuthorizer, DocumentNavigation } from "./rendering/contracts.js";
import { type CrawlUrlIdentity, getCrawlUrlIdentity } from "./UrlPolicy.js";

/** One try at a page and how far its requests have got. */
export interface PageAttempt extends Acquisition {
	readonly item: QueueItem;
	chargedDomain: string;
	destination: string;
	readonly startedAt: number;
	/** Whether any request of this attempt left. */
	contacted: boolean;
	readonly deadline: AcquisitionDeadline;
}

/** Ends an attempt whose turn will not come soon. Its page goes back to the queue untried. */
export class AttemptPostponed extends Error {
	constructor(readonly availableAt?: number) {
		super("The page gave up its turn");
		this.name = "AttemptPostponed";
	}
}

/** Ends an attempt that leads to where the user's own settings do not go. Nothing went wrong. */
export class DestinationExcluded extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DestinationExcluded";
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
		const authorize =
			(leaving: boolean): DestinationAuthorizer =>
			(url, transport = attempt.deadline.signal) =>
				this.admit(attempt, source, url, AbortSignal.any([transport, acquired]), leaving);
		return {
			authorize: authorize(false),
			authorizeLeaving: authorize(true),
			onRedirect(url) {
				attempt.redirectUrl = url;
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

	/** Resolves in the moment a request for a document may leave. */
	private async admit(
		attempt: PageAttempt,
		source: CrawlUrlIdentity,
		url: string,
		signal: AbortSignal,
		leaving: boolean,
	): Promise<void> {
		const { options } = this.deps;
		const destination = getCrawlUrlIdentity(url);
		if ("error" in destination) {
			throw new OutboundPolicyError("crawl-policy", destination.error);
		}
		const host = destination.domainBudgetKey;
		// The queued page itself was checked before the attempt began to fetch it.
		if (attempt.contacted) {
			if (!options.followExternalLinks && destination.originKey !== source.originKey) {
				throw this.refuse(
					attempt,
					new DestinationExcluded(
						`Cross-origin document navigation requires external links enabled: ${url}`,
					),
					leaving,
				);
			}
			await this.checkRobots(attempt, destination, url, signal, leaving);
		}
		await this.takeTurn(attempt, host, signal, leaving);
		attempt.contacted = true;
		attempt.chargedDomain = host;
		attempt.destination = destination.canonicalUrl;
	}

	/**
	 * Asks for the rules while the host takes requests, because the lookup is one too. When the
	 * answer itself closes the host, a go-ahead is out of date by the time the host opens again.
	 */
	async readRobots(
		attempt: PageAttempt,
		destination: CrawlUrlIdentity,
		signal: AbortSignal,
		leaving: boolean,
		evaluation?: { allowLocalhostOnInitialRequest?: boolean },
	) {
		const { hosts } = this.deps;
		const host = destination.domainBudgetKey;
		for (;;) {
			const until = hosts.closedUntil(host);
			if (until > Date.now()) {
				await this.hold(attempt, host, { type: "closed", until }, signal, leaving);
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
		leaving: boolean,
	): Promise<void> {
		const robots = await this.readRobots(attempt, destination, signal, leaving);
		if (robots.type === "blocked") {
			throw new OutboundPolicyError("crawl-policy", robots.reason);
		}
		if (robots.type === "disallowed") {
			throw this.refuse(
				attempt,
				new DestinationExcluded(`Document destination is disallowed by robots.txt: ${url}`),
				leaving,
			);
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
		leaving: boolean,
	): Promise<void> {
		const { state, hosts } = this.deps;
		// Only the first request of a page was paced by the queue when the page started.
		using request = hosts.enter(host, attempt.contacted ? 0 : Date.now() - attempt.startedAt);
		for (;;) {
			signal.throwIfAborted();
			const dispatch = state.tryDispatch(attempt.item.url, request);
			if (dispatch.type === "left") return;
			if (dispatch.type === "full") {
				throw this.refuse(
					attempt,
					new DestinationExcluded(`Document destination domain budget exhausted: ${host}`),
					leaving,
				);
			}
			await this.hold(attempt, host, dispatch, signal, leaving);
		}
	}

	/** Lets time pass outside every limit of the page, or gives the page back when that is better. */
	private async hold(
		attempt: PageAttempt,
		host: string,
		departure: Exclude<Departure, { type: "left" }>,
		signal: AbortSignal,
		leaving: boolean,
	): Promise<void> {
		const { state, hosts, eventSink } = this.deps;
		const postpone = (availableAt?: number) =>
			this.refuse(attempt, new AttemptPostponed(availableAt), leaving);
		if (state.stopSignal.aborted) throw postpone();
		const closed = departure.type === "closed";
		const waitMs = closed ? Math.max(departure.until - Date.now(), 0) : departure.waitMs;
		if (!isWorthWaiting(waitMs, closed, attempt.contacted, hosts.getDelay(host))) {
			if (!closed) throw postpone();
			if (!leaving)
				eventSink.log(
					`[Crawler] Postponed: ${attempt.item.url} — ${host} asked to wait ${Math.ceil(waitMs / 1000)}s`,
				);
			throw postpone(departure.until);
		}
		const wake = AbortSignal.any([signal, state.stopSignal]);
		await attempt.deadline.suspend(() =>
			sleep(waitMs, undefined, { signal: wake }).catch(() => undefined),
		);
		signal.throwIfAborted();
	}

	/** A page that is refused to leave its document keeps it. Any other refusal ends the attempt. */
	private refuse(
		attempt: PageAttempt,
		reason: AttemptPostponed | DestinationExcluded,
		leaving: boolean,
	): Error {
		return leaving
			? new OutboundPolicyError("crawl-policy", reason.message)
			: this.end(attempt, reason);
	}

	/** Cancels the whole attempt, because its transport may be waiting on more than this request. */
	private end(attempt: PageAttempt, reason: AttemptPostponed | DestinationExcluded): Error {
		attempt.deadline.cancel(reason);
		return reason;
	}
}
