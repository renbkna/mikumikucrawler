import type { CrawlLogLevel, CrawlOptions } from "../../../shared/contracts/index.js";
import { documentKind } from "../../../shared/documentKind.js";
import type { Logger } from "../../config/logging.js";
import { CRAWL_QUEUE_CONSTANTS, RETRY_CONSTANTS } from "../../constants.js";
import { processContent } from "../../processors/ContentProcessor.js";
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
import {
	AttemptPostponed,
	DestinationExcluded,
	DocumentAdmission,
	type PageAttempt,
} from "./DocumentAdmission.js";
import type { FetchService } from "./FetchService.js";
import type { HostSchedule } from "./HostSchedule.js";
import { recordableStatus } from "./httpStatusPolicy.js";
import { hasUsablePageContent, isClientErrorShell, isSoft404 } from "./PageDecisionPolicy.js";
import { buildPageResult, type PageEventContent } from "./PageResultBuilder.js";
import { type CrawlUrlIdentity, getCrawlUrlIdentity } from "./UrlPolicy.js";

type PagePipelineState = CrawlAdmissionState &
	Pick<CrawlState, "releaseAttempt" | "stopSignal" | "tryDispatch">;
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

type AttemptResult = NonPageCompletion | (PageSuccess & { eventPayload: PageEventContent });
type Retry = { outcome: "rescheduled" };
export type PageProcessResult = Retry | (AttemptResult & Acquisition);

function retryDelayMs(result: { retryAfterMs?: number }, retries: number): number {
	return (
		result.retryAfterMs ??
		Math.min(RETRY_CONSTANTS.BASE_DELAY * 2 ** retries, RETRY_CONSTANTS.MAX_DELAY)
	);
}

function requireCrawlUrlIdentity(url: string): CrawlUrlIdentity {
	const identity = getCrawlUrlIdentity(url);
	if ("error" in identity) throw new Error(identity.error);
	return identity;
}

export class PagePipeline {
	private readonly itemTimeoutMs: number;
	private readonly robots: RobotsGate;
	private readonly admission: DocumentAdmission;

	constructor(private readonly deps: PagePipelineDependencies) {
		this.robots = new RobotsGate(deps);
		this.admission = new DocumentAdmission({ ...deps, robots: this.robots });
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

	async process(item: QueueItem, signal?: AbortSignal): Promise<PageProcessResult> {
		signal?.throwIfAborted();
		using deadline = new AcquisitionDeadline(this.itemTimeoutMs, signal);
		const attempt: PageAttempt = {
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

	private async runAttempt(
		attempt: PageAttempt,
		signal?: AbortSignal,
	): Promise<AttemptResult | Retry> {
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

	private async processAttempt(attempt: PageAttempt): Promise<AttemptResult | Retry> {
		const { item } = attempt;
		const { options, state, hosts, queue, eventSink } = this.deps;
		const { signal } = attempt.deadline;
		signal.throwIfAborted();

		const identity = requireCrawlUrlIdentity(item.url);
		const robots = await this.admission.readRobots(attempt, identity, signal, {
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
			.fetch(item.url, signal, this.admission.createNavigation(identity, attempt, acquired.signal))
			.finally(() => {
				acquired.abort(new Error(`Finished fetching ${item.url}`));
				attempt.responseMs = Math.round(performance.now() - started);
			});
		attempt.statusCode = recordableStatus(fetchResult.statusCode);
		// The page's own links may need the slot of a host that it only tried to leave for.
		state.releaseAttempt(item.url, attempt.chargedDomain);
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
