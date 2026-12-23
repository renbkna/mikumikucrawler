import { setTimeout as sleep } from "node:timers/promises";
import type {
	CrawlLogLevel,
	CrawlOptions,
	CrawlPageData,
} from "../../../shared/contracts/index.js";
import { documentKind } from "../../../shared/documentKind.js";
import type { Logger } from "../../config/logging.js";
import { CRAWL_QUEUE_CONSTANTS, DOMAIN_DELAY_CONSTANTS, RETRY_CONSTANTS } from "../../constants.js";
import { OutboundPolicyError } from "../../outbound/HttpClient.js";
import { processContent } from "../../processors/ContentProcessor.js";
import { OperationTimeoutError, runWithTimeout } from "../../utils/timeout.js";
import {
	admitDiscoveredLinks,
	type CrawlAdmissionQueue,
	type CrawlAdmissionState,
	evaluateRobotsGate,
	type RobotsPolicyEvaluator,
} from "./CrawlAdmissionPolicy.js";
import type { CrawlQueue, QueueItem } from "./CrawlQueue.js";
import type { CrawlState } from "./CrawlState.js";
import type { Acquisition, NonPageCompletion, PageSuccess } from "./completion.js";
import type { FetchService } from "./FetchService.js";
import { recordableStatus } from "./httpStatusPolicy.js";
import { hasUsablePageContent, isClientErrorShell, isSoft404 } from "./PageDecisionPolicy.js";
import { buildPageResult } from "./PageResultBuilder.js";
import type { DestinationAuthorizer } from "./rendering/contracts.js";
import { type CrawlUrlIdentity, getCrawlUrlIdentity } from "./UrlPolicy.js";

type PagePipelineState = CrawlAdmissionState &
	Pick<
		CrawlState,
		| "adaptDomainDelay"
		| "hasPageCapacity"
		| "hasVisited"
		| "isDomainBudgetExceeded"
		| "tryDispatchRedirect"
	>;
type PagePipelineQueue = CrawlAdmissionQueue & Pick<CrawlQueue, "tryScheduleRetry">;
type PageFetcher = Pick<FetchService, "fetch">;

interface EventSink {
	log(message: string, level?: CrawlLogLevel): void;
}

export interface PagePipelineDependencies {
	options: CrawlOptions;
	state: PagePipelineState;
	queue: PagePipelineQueue;
	fetchService: PageFetcher;
	robotsService: RobotsPolicyEvaluator;
	eventSink: EventSink;
	logger: Logger;
	/** The seed URL granted the localhost capability on its first request, if any. */
	localSeedUrl?: string;
	itemTimeoutMs?: number;
}

interface AttemptContext extends Acquisition {
	chargedDomain: string;
	destination: string;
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

	constructor(private readonly deps: PagePipelineDependencies) {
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

	private createDestinationAuthorizer(
		item: QueueItem,
		sourceIdentity: CrawlUrlIdentity,
		context: AttemptContext,
	): DestinationAuthorizer {
		const { options, state } = this.deps;
		return async (destinationUrl, signal) => {
			const destination = getCrawlUrlIdentity(destinationUrl);
			if ("error" in destination) {
				throw new OutboundPolicyError("crawl-policy", destination.error);
			}
			if (!options.followExternalLinks && destination.originKey !== sourceIdentity.originKey) {
				throw new OutboundPolicyError(
					"crawl-policy",
					`Cross-origin document navigation requires external links enabled: ${destinationUrl}`,
				);
			}

			const robots = await evaluateRobotsGate(this.deps, destination, signal);
			if (robots.type === "blocked") {
				throw new OutboundPolicyError("crawl-policy", robots.reason);
			}
			if (robots.type === "disallowed") {
				throw new OutboundPolicyError(
					"crawl-policy",
					`Document destination is disallowed by robots.txt: ${destinationUrl}`,
				);
			}
			if (robots.type === "unavailable") {
				this.deps.eventSink.log(
					`[Robots] Continuing because document-destination robots.txt is unavailable for ${destinationUrl}: ${robots.reason}`,
				);
			}

			while (true) {
				signal?.throwIfAborted();
				const dispatch = state.tryDispatchRedirect(item.url, destination.domainBudgetKey);
				if (dispatch.type === "ready") break;
				if (dispatch.type === "full")
					throw new OutboundPolicyError(
						"crawl-policy",
						`Document destination domain budget exhausted: ${destination.domainBudgetKey}`,
					);
				await sleep(
					Math.min(dispatch.waitMs, DOMAIN_DELAY_CONSTANTS.MAX_MS),
					undefined,
					signal ? { signal } : undefined,
				);
			}
			context.chargedDomain = destination.domainBudgetKey;
			context.destination = destination.canonicalUrl;
		};
	}

	async process(item: QueueItem, signal?: AbortSignal): Promise<PageProcessResult> {
		signal?.throwIfAborted();
		if (this.deps.state.hasVisited(item.url)) {
			throw new Error(`Queued URL is already terminal: ${item.url}`);
		}
		const context: AttemptContext = {
			chargedDomain: item.domain,
			destination: item.url,
			redirectUrl: item.redirectUrl ?? null,
			statusCode: null,
			responseMs: null,
		};
		const result = await this.runAttempt(item, context, signal);
		if (result.outcome === "rescheduled") return result;
		const { statusCode, responseMs, redirectUrl } = context;
		return { ...result, statusCode, responseMs, redirectUrl };
	}

	private async runAttempt(
		item: QueueItem,
		context: AttemptContext,
		signal?: AbortSignal,
	): Promise<AttemptResult | Retry> {
		try {
			return await runWithTimeout({
				timeoutMs: this.itemTimeoutMs,
				operationName: `Processing ${item.url}`,
				...(signal ? { signal } : {}),
				run: (attemptSignal) => this.processAttempt(item, attemptSignal, context),
			});
		} catch (error) {
			signal?.throwIfAborted();
			if (!(error instanceof OperationTimeoutError)) throw error;
			const delayMs = retryDelayMs({}, item.retries);
			if (this.deps.queue.tryScheduleRetry(item, delayMs, context.redirectUrl)) {
				this.deps.eventSink.log(
					`[Crawler] Processing timeout: ${item.url} — retrying in ${Math.round(delayMs / 1000)}s`,
				);
				return { outcome: "rescheduled" };
			}
			return this.finishWithoutPage(
				"failure",
				context.chargedDomain,
				`[Crawler] Processing timeout terminal failure: ${item.url}`,
				"error",
			);
		}
	}

	private async processAttempt(
		item: QueueItem,
		signal: AbortSignal,
		context: AttemptContext,
	): Promise<AttemptResult | Retry> {
		const { options, state, queue, eventSink } = this.deps;
		signal.throwIfAborted();
		if (!state.hasPageCapacity()) {
			return this.finishWithoutPage("skip", null, `[Limit] Max pages reached: ${item.url}`);
		}
		if (state.isDomainBudgetExceeded(item.domain)) {
			return this.finishWithoutPage("skip", null, `[Budget] Domain budget exceeded: ${item.url}`);
		}

		const identity = requireCrawlUrlIdentity(item.url);
		const robots = await evaluateRobotsGate(this.deps, identity, signal, {
			allowLocalhostOnInitialRequest: item.url === this.deps.localSeedUrl,
		});
		signal.throwIfAborted();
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
		const fetchResult = await this.deps.fetchService
			.fetch(item.url, signal, {
				authorize: this.createDestinationAuthorizer(item, identity, context),
				onRedirect(url) {
					context.redirectUrl = url;
				},
			})
			.finally(() => {
				context.responseMs = Math.round(performance.now() - started);
			});
		context.statusCode = recordableStatus(fetchResult.statusCode);
		const releasePdfWork = fetchResult.type === "success" ? fetchResult.releasePdfWork : undefined;
		try {
			const terminal = (
				outcome: NonPageCompletion["outcome"],
				reason: string,
				message = `[Crawler] ${reason}: ${item.url}`,
			) => ({
				...this.finishWithoutPage(
					outcome,
					context.chargedDomain,
					message,
					outcome === "failure" ? "error" : undefined,
				),
				reason,
				effectiveUrl:
					fetchResult.type === "success"
						? fetchResult.effectiveUrl
						: fetchResult.statusCode
							? context.destination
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
				state.adaptDomainDelay(context.chargedDomain, fetchResult.statusCode, delayMs);
				if (!signal.aborted && queue.tryScheduleRetry(item, delayMs, context.redirectUrl)) {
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
				state.adaptDomainDelay(context.chargedDomain, fetchResult.statusCode);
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
					this.deps,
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
				chargedDomain: context.chargedDomain,
				page: pageResult.pageData,
				eventPayload: pageResult.eventPayload,
			};
		} finally {
			releasePdfWork?.();
		}
	}
}
