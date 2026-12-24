import type {
	CrawlLogLevel,
	CrawlOptions,
	CrawlPageData,
} from "../../../shared/contracts/index.js";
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
import type { FetchFailure, FetchService, FetchSuccess } from "./FetchService.js";
import type { HostSchedule } from "./HostSchedule.js";
import { recordableStatus } from "./httpStatusPolicy.js";
import {
	hasReadableHtmlText,
	isClientErrorShell,
	isSoft404,
	mergeRobotsDirectives,
} from "./PageDecisionPolicy.js";
import { buildPageResult } from "./PageResultBuilder.js";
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
	localSeedUrl: string | null;
	itemTimeoutMs?: number;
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

	/** Ends an attempt that saves no page. The activity log says it in `message`. */
	private finish(
		outcome: NonPageCompletion["outcome"],
		{
			chargedDomain,
			reason,
			message = reason,
			effectiveUrl = null,
		}: {
			chargedDomain: string | null;
			reason: string;
			message?: string | undefined;
			effectiveUrl?: string | null;
		},
	): NonPageCompletion {
		if (outcome === "failure") this.deps.eventSink.log(message, "error");
		else this.deps.eventSink.log(message);
		return { outcome, chargedDomain, reason, effectiveUrl };
	}

	async process(item: QueueItem, signal?: AbortSignal): Promise<PageProcessResult> {
		signal?.throwIfAborted();
		using deadline = new AcquisitionDeadline(this.itemTimeoutMs, signal);
		const attempt: PageAttempt = {
			item,
			allowLocalhost: item.url === this.deps.localSeedUrl,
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
				const { chargedDomain } = attempt;
				return this.finish("skip", {
					chargedDomain,
					reason: message,
					message: `[Crawler] ${message}`,
				});
			}
			if (!deadline.expired) throw error;
			const delayMs = retryDelayMs({}, item.retries);
			if (this.deps.queue.tryScheduleRetry(item, delayMs, attempt.redirectUrl)) {
				this.deps.eventSink.log(
					`[Crawler] Processing timeout: ${item.url} — retrying in ${Math.round(delayMs / 1000)}s`,
				);
				return { outcome: "rescheduled" };
			}
			return this.finish("failure", {
				chargedDomain: attempt.chargedDomain,
				reason: `[Crawler] Processing timeout terminal failure: ${item.url}`,
			});
		}
	}

	private async processAttempt(attempt: PageAttempt): Promise<AttemptResult | Retry> {
		const { item } = attempt;
		const { signal } = attempt.deadline;
		signal.throwIfAborted();

		const identity = requireCrawlUrlIdentity(item.url);
		const robots = await this.admission.readRobots(attempt, identity, signal, {
			allowLocalhostOnInitialRequest: attempt.allowLocalhost,
		});
		if (robots.type === "blocked") {
			return this.finish("failure", {
				chargedDomain: null,
				reason: `[Policy] Outbound request denied for ${item.url}: ${robots.reason}`,
			});
		}
		if (robots.type === "disallowed") {
			return this.finish("skip", {
				chargedDomain: null,
				reason: `[Robots] Disallowed: ${item.url}`,
			});
		}
		if (robots.type === "unavailable") {
			this.deps.eventSink.log(
				`[Robots] Continuing because robots.txt is unavailable for ${item.url}: ${robots.reason}`,
			);
		}

		const { deadline } = attempt;
		const remainingMs = deadline.remainingMs;
		const acquired = new AbortController();
		const fetched = await this.deps.fetchService
			.fetch(item.url, this.admission.createNavigation(identity, attempt, acquired.signal), signal)
			.finally(() => {
				attempt.responseMs = Math.round(remainingMs - deadline.remainingMs);
				acquired.abort(new Error(`Finished fetching ${item.url}`));
			});
		attempt.statusCode = recordableStatus(fetched.statusCode);
		// The page's own links may need the slot of a host that it only tried to leave for.
		this.deps.state.releaseAttempt(item.url, attempt.chargedDomain);
		if (fetched.type !== "success") {
			signal.throwIfAborted();
			return this.settleWithoutDocument(attempt, fetched);
		}
		const { document } = fetched;
		try {
			signal.throwIfAborted();
			return await this.processDocument(attempt, fetched);
		} finally {
			if (document.kind === "pdf") document.release();
		}
	}

	private settleWithoutDocument(
		attempt: PageAttempt,
		fetched: FetchFailure,
	): AttemptResult | Retry {
		const { item, chargedDomain } = attempt;
		const { hosts, queue, eventSink } = this.deps;
		const { statusCode } = fetched;
		const finish = (
			outcome: NonPageCompletion["outcome"],
			reason: string,
			message = `[Crawler] ${reason}: ${item.url}`,
		) =>
			this.finish(outcome, {
				chargedDomain,
				reason,
				message,
				effectiveUrl: statusCode ? attempt.destination : null,
			});
		switch (fetched.type) {
			case "rateLimited":
			case "transientFailure": {
				const label =
					fetched.type === "rateLimited"
						? "Rate limited"
						: statusCode >= 200 && statusCode < 300
							? "Response interrupted"
							: "Transient failure";
				const delayMs = retryDelayMs(fetched, item.retries);
				hosts.backOff(chargedDomain, { ...fetched, retryDelayMs: delayMs });
				if (queue.tryScheduleRetry(item, delayMs, attempt.redirectUrl)) {
					eventSink.log(
						`[Crawler] ${label}: ${item.url} — retrying in ${Math.round(delayMs / 1000)}s`,
					);
					return { outcome: "rescheduled" };
				}
				return finish(
					"failure",
					statusCode === 0 ? "Document request failed" : `${label} (HTTP ${statusCode})`,
				);
			}
			case "blocked":
				hosts.backOff(chargedDomain, fetched);
				return finish("failure", fetched.reason, `[Crawler] ${fetched.reason}`);
			case "permanentFailure":
				return finish(
					"failure",
					statusCode === 404 ? "Page not found (HTTP 404)" : `Server returned HTTP ${statusCode}`,
				);
			case "tooManyRedirects":
				return finish("failure", "Too many redirects");
			case "unsupported":
				return finish("skip", `Unsupported content type ${fetched.contentType || "(missing)"}`);
		}
	}

	private async processDocument(
		attempt: PageAttempt,
		fetched: FetchSuccess,
	): Promise<AttemptResult> {
		const { item, chargedDomain } = attempt;
		const { options, state, queue, eventSink, logger } = this.deps;
		const { signal } = attempt.deadline;
		// Queue/page identity remains the requested item URL. The validated effective URL
		// owns document-base resolution and link-origin classification.
		const { document, effectiveUrl, contentLength } = fetched;
		const finish = (outcome: NonPageCompletion["outcome"], reason: string) =>
			this.finish(outcome, {
				chargedDomain,
				reason,
				message: `[Crawler] ${reason}: ${item.url}`,
				effectiveUrl,
			});

		const processed = await processContent(document, effectiveUrl, options, logger, signal);
		signal.throwIfAborted();
		if (processed.type === "failed") return finish("failure", "Content processing failed");
		const { content } = processed;
		const { mainContent, links } = content;
		const { title } = content.metadata;
		const html = document.kind === "html";
		const readable = !html || hasReadableHtmlText(mainContent);
		if (!readable && !links.length) return finish("failure", "No usable page content");
		if (html && isClientErrorShell(title, mainContent))
			return finish("failure", "Client error shell detected");
		const { noindex, nofollow } = mergeRobotsDirectives(content.robots, fetched.xRobotsTag);
		if (html && !noindex && isSoft404(title, mainContent, contentLength))
			return finish("skip", "Soft 404 skipped");

		if (!nofollow) {
			await admitDiscoveredLinks(
				{ options, state, queue, robots: this.robots },
				item,
				effectiveUrl,
				links,
				signal,
			);
			signal.throwIfAborted();
		}
		if (noindex || !readable) {
			const reason = noindex ? "Page requested noindex" : "Links only, no readable text";
			return { ...finish("skip", reason), discoveredLinkCount: links.length };
		}

		eventSink.log(`[Crawler] Crawled ${item.url}`, "success");
		return {
			outcome: "success",
			chargedDomain,
			...buildPageResult(options, item, fetched, content),
		};
	}
}
