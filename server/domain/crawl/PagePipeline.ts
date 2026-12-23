import { setTimeout as sleep } from "node:timers/promises";
import type {
	CrawlLogLevel,
	CrawlOptions,
	CrawlPageData,
} from "../../../shared/contracts/index.js";
import { documentKind } from "../../../shared/documentKind.js";
import type { Logger } from "../../config/logging.js";
import {
	CRAWL_QUEUE_CONSTANTS,
	DOMAIN_DELAY_CONSTANTS,
	RETRY_CONSTANTS,
	TIMEOUT_CONSTANTS,
} from "../../constants.js";
import { OutboundPolicyError } from "../../outbound/HttpClient.js";
import { processContent } from "../../processors/ContentProcessor.js";
import { onAbort } from "../../utils/abort.js";
import { AcquisitionDeadline } from "./AcquisitionDeadline.js";
import {
	admitDiscoveredLinks,
	type CrawlAdmissionQueue,
	type CrawlAdmissionState,
	RobotsGate,
	type RobotsPolicyEvaluator,
} from "./CrawlAdmissionPolicy.js";
import type { CrawlQueue, QueueItem } from "./CrawlQueue.js";
import type { CrawlState } from "./CrawlState.js";
import type { Acquisition, NonPageCompletion, PageSuccess } from "./completion.js";
import type { FetchService } from "./FetchService.js";
import type { Departure, HostSchedule } from "./HostSchedule.js";
import { recordableStatus } from "./httpStatusPolicy.js";
import { hasUsablePageContent, isClientErrorShell, isSoft404 } from "./PageDecisionPolicy.js";
import { buildPageResult } from "./PageResultBuilder.js";
import type { DestinationAuthorizer, DocumentNavigation } from "./rendering/contracts.js";
import { type CrawlUrlIdentity, getCrawlUrlIdentity } from "./UrlPolicy.js";

type PagePipelineState = CrawlAdmissionState &
	Pick<
		CrawlState,
		"hasPageCapacity" | "hasVisited" | "isDomainBudgetExceeded" | "stopSignal" | "tryDispatch"
	>;
type PagePipelineQueue = CrawlAdmissionQueue & Pick<CrawlQueue, "tryScheduleRetry" | "postpone">;
type PageFetcher = Pick<FetchService, "fetch">;

interface EventSink {
	log(message: string, level?: CrawlLogLevel): void;
}

export interface PagePipelineDependencies {
	options: CrawlOptions;
	state: PagePipelineState;
	hosts: HostSchedule;
	queue: PagePipelineQueue;
	fetchService: PageFetcher;
	robotsService: RobotsPolicyEvaluator;
	eventSink: EventSink;
	logger: Logger;
	/** The seed URL granted the localhost capability on its first request, if any. */
	localSeedUrl?: string;
	itemTimeoutMs?: number;
}

interface Attempt extends Acquisition {
	readonly item: QueueItem;
	chargedDomain: string;
	destination: string;
	readonly startedAt: number;
	/** Whether any request of this attempt left. */
	contacted: boolean;
	readonly deadline: AcquisitionDeadline;
}

/** Ends an attempt whose turn will not come soon. Its page goes back to the queue untried. */
class AttemptPostponed extends Error {
	constructor(readonly availableAt?: number) {
		super("The page gave up its turn");
		this.name = "AttemptPostponed";
	}
}

/** Ends an attempt that leads to where the user's own settings do not go. Nothing went wrong. */
class DestinationExcluded extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DestinationExcluded";
	}
}

type AttemptResult = NonPageCompletion | (PageSuccess & { eventPayload: CrawlPageData });
type Retry = { outcome: "rescheduled" };
export type PageProcessResult = Retry | (AttemptResult & Acquisition);

function retryDelayMs(result: { retryAfterMs?: number }, retries: number): number {
	return (
		result.retryAfterMs ??
		Math.min(RETRY_CONSTANTS.BASE_DELAY * 2 ** retries, RETRY_CONSTANTS.MAX_DELAY)
	);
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

function requireCrawlUrlIdentity(url: string): CrawlUrlIdentity {
	const identity = getCrawlUrlIdentity(url);
	if ("error" in identity) throw new Error(identity.error);
	return identity;
}

export class PagePipeline {
	private readonly itemTimeoutMs: number;
	private readonly robots: RobotsGate;

	constructor(private readonly deps: PagePipelineDependencies) {
		this.robots = new RobotsGate(deps);
		this.itemTimeoutMs = deps.itemTimeoutMs ?? CRAWL_QUEUE_CONSTANTS.ITEM_PROCESSING_TIMEOUT_MS;
	}

	private finishWithoutPage(
		outcome: NonPageCompletion["outcome"],
		chargedDomain: string | null,
		message: string,
		level?: CrawlLogLevel,
	): NonPageCompletion {
		if (level) this.deps.eventSink.log(message, level);
		else this.deps.eventSink.log(message);
		return { outcome, chargedDomain, reason: message, effectiveUrl: null };
	}

	/** `acquired` aborts when the document has arrived: a page script then navigates for nobody. */
	private createNavigation(
		source: CrawlUrlIdentity,
		attempt: Attempt,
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
		attempt: Attempt,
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
	private async readRobots(
		attempt: Attempt,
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
			const robots = await this.robots.evaluate(destination, signal, evaluation);
			signal.throwIfAborted();
			const refused = robots.type === "disallowed" || robots.type === "blocked";
			if (refused || hosts.closedUntil(host) <= Date.now()) return robots;
		}
	}

	private async checkRobots(
		attempt: Attempt,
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
		attempt: Attempt,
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
		attempt: Attempt,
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
		attempt: Attempt,
		reason: AttemptPostponed | DestinationExcluded,
		leaving: boolean,
	): Error {
		return leaving
			? new OutboundPolicyError("crawl-policy", reason.message)
			: this.end(attempt, reason);
	}

	/** Cancels the whole attempt, because its transport may be waiting on more than this request. */
	private end(attempt: Attempt, reason: AttemptPostponed | DestinationExcluded): Error {
		attempt.deadline.cancel(reason);
		return reason;
	}

	async process(item: QueueItem, signal?: AbortSignal): Promise<PageProcessResult> {
		signal?.throwIfAborted();
		if (this.deps.state.hasVisited(item.url)) {
			throw new Error(`Queued URL is already terminal: ${item.url}`);
		}
		using deadline = new AcquisitionDeadline(this.itemTimeoutMs, signal);
		const attempt: Attempt = {
			item,
			chargedDomain: item.domain,
			destination: item.url,
			redirectUrl: item.redirectUrl ?? null,
			statusCode: null,
			responseMs: null,
			startedAt: Date.now(),
			contacted: false,
			deadline,
		};
		const result = await this.runAttempt(attempt, signal);
		if (result.outcome === "rescheduled") return result;
		const { statusCode, responseMs, redirectUrl } = attempt;
		return { ...result, statusCode, responseMs, redirectUrl };
	}

	private async runAttempt(attempt: Attempt, signal?: AbortSignal): Promise<AttemptResult | Retry> {
		const { item, deadline } = attempt;
		try {
			return await this.processAttempt(attempt);
		} catch (error) {
			signal?.throwIfAborted();
			const { reason } = deadline.signal;
			if (reason instanceof AttemptPostponed) {
				this.deps.queue.postpone(item, reason.availableAt);
				return { outcome: "rescheduled" };
			}
			if (reason instanceof DestinationExcluded) {
				const { message } = reason;
				return {
					...this.finishWithoutPage("skip", attempt.chargedDomain, `[Crawler] ${message}`),
					reason: message,
				};
			}
			if (!deadline.expired) throw error;
			const delayMs = retryDelayMs({}, item.retries);
			if (this.deps.queue.tryScheduleRetry(item, delayMs, attempt.redirectUrl)) {
				this.deps.eventSink.log(
					`[Crawler] Processing timeout: ${item.url} — retrying in ${Math.round(delayMs / 1000)}s`,
				);
				return { outcome: "rescheduled" };
			}
			return this.finishWithoutPage(
				"failure",
				attempt.chargedDomain,
				`[Crawler] Processing timeout terminal failure: ${item.url}`,
				"error",
			);
		}
	}

	private async processAttempt(attempt: Attempt): Promise<AttemptResult | Retry> {
		const { item } = attempt;
		const { options, state, hosts, queue, eventSink } = this.deps;
		const { signal } = attempt.deadline;
		signal.throwIfAborted();
		if (!state.hasPageCapacity()) {
			return this.finishWithoutPage("skip", null, `[Limit] Max pages reached: ${item.url}`);
		}
		if (state.isDomainBudgetExceeded(item.domain)) {
			return this.finishWithoutPage("skip", null, `[Budget] Domain budget exceeded: ${item.url}`);
		}

		const identity = requireCrawlUrlIdentity(item.url);
		const robots = await this.readRobots(attempt, identity, signal, false, {
			allowLocalhostOnInitialRequest: item.url === this.deps.localSeedUrl,
		});
		if (robots.type === "blocked") {
			return this.finishWithoutPage(
				"failure",
				null,
				`[Policy] Outbound request denied for ${item.url}: ${robots.reason}`,
				"error",
			);
		}
		if (robots.type === "disallowed") {
			return this.finishWithoutPage("skip", null, `[Robots] Disallowed: ${item.url}`);
		}
		if (robots.type === "unavailable") {
			eventSink.log(
				`[Robots] Continuing because robots.txt is unavailable for ${item.url}: ${robots.reason}`,
			);
		}

		const started = performance.now();
		const acquired = new AbortController();
		const fetchResult = await this.deps.fetchService
			.fetch(item.url, signal, this.createNavigation(identity, attempt, acquired.signal))
			.finally(() => {
				acquired.abort(new Error(`Finished fetching ${item.url}`));
				attempt.responseMs = Math.round(performance.now() - started);
			});
		attempt.statusCode = recordableStatus(fetchResult.statusCode);
		const releasePdfWork = fetchResult.type === "success" ? fetchResult.releasePdfWork : undefined;
		try {
			const terminal = (
				outcome: NonPageCompletion["outcome"],
				reason: string,
				message = `[Crawler] ${reason}: ${item.url}`,
			) => ({
				...this.finishWithoutPage(
					outcome,
					attempt.chargedDomain,
					message,
					outcome === "failure" ? "error" : undefined,
				),
				reason,
				effectiveUrl:
					fetchResult.type === "success"
						? fetchResult.effectiveUrl
						: fetchResult.statusCode
							? attempt.destination
							: null,
			});
			signal.throwIfAborted();
			if (fetchResult.type === "rateLimited" || fetchResult.type === "transientFailure") {
				const label =
					fetchResult.type === "rateLimited"
						? "Rate limited"
						: fetchResult.statusCode >= 200 && fetchResult.statusCode < 300
							? "Response interrupted"
							: "Transient failure";
				const delayMs = retryDelayMs(fetchResult, item.retries);
				hosts.backOff(attempt.chargedDomain, { ...fetchResult, retryDelayMs: delayMs });
				if (!signal.aborted && queue.tryScheduleRetry(item, delayMs, attempt.redirectUrl)) {
					eventSink.log(
						`[Crawler] ${label}: ${item.url} — retrying in ${Math.round(delayMs / 1000)}s`,
					);
					return { outcome: "rescheduled" };
				}
				return terminal(
					"failure",
					fetchResult.statusCode === 0
						? "Document request failed"
						: `${label} (HTTP ${fetchResult.statusCode})`,
				);
			}

			if (fetchResult.type === "permanentFailure" || fetchResult.type === "blocked") {
				hosts.backOff(attempt.chargedDomain, fetchResult);
				if (fetchResult.type === "blocked" && fetchResult.reason) {
					return terminal("failure", fetchResult.reason, `[Crawler] ${fetchResult.reason}`);
				}
				return terminal(
					"failure",
					fetchResult.statusCode === 404
						? "Page not found (HTTP 404)"
						: `Server returned HTTP ${fetchResult.statusCode}`,
				);
			}

			if (fetchResult.type === "unsupported") {
				return terminal(
					"skip",
					`Unsupported content type ${fetchResult.contentType || "(missing)"}`,
				);
			}

			// Queue/page identity remains the requested item URL. The validated effective URL
			// owns document-base resolution and link-origin classification.
			const processed = await processContent(
				fetchResult.analysisHtml ?? fetchResult.content,
				fetchResult.effectiveUrl,
				fetchResult.contentType,
				options,
				this.deps.logger,
				signal,
			);
			signal.throwIfAborted();
			if (processed.type === "failed") {
				return terminal("failure", "Content processing failed");
			}
			const processedContent = processed.content;
			const readable = hasUsablePageContent(fetchResult.contentType, processedContent.mainContent);
			const discoveredLinkCount = processedContent.links.length;
			if (!readable && !discoveredLinkCount) {
				return terminal("failure", "No usable page content");
			}

			const pageResult = buildPageResult(options, item, fetchResult, processedContent);

			const html = documentKind(fetchResult.contentType) === "html";
			if (html && isClientErrorShell(pageResult.pageData.title, pageResult.pageData.mainContent)) {
				return terminal("failure", "Client error shell detected");
			}

			const { noindex, nofollow } = pageResult.robotsDirectives;
			if (
				html &&
				!noindex &&
				isSoft404(
					pageResult.pageData.title,
					pageResult.pageData.mainContent,
					fetchResult.contentLength,
					discoveredLinkCount,
				)
			) {
				return terminal("skip", "Soft 404 skipped");
			}

			if (!nofollow && html) {
				await admitDiscoveredLinks(
					{ options, state, queue, robots: this.robots },
					item,
					fetchResult.effectiveUrl,
					processedContent.links,
					signal,
				);
				signal.throwIfAborted();
			}
			if (noindex || !readable) {
				const reason = noindex ? "Page requested noindex" : "Links only, no readable text";
				return { ...terminal("skip", reason), discoveredLinkCount };
			}

			eventSink.log(`[Crawler] Crawled ${item.url}`, "success");
			return {
				outcome: "success",
				chargedDomain: attempt.chargedDomain,
				page: pageResult.pageData,
				eventPayload: pageResult.eventPayload,
			};
		} finally {
			releasePdfWork?.();
		}
	}
}
