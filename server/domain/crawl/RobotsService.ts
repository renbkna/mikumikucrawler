import { LRUCache } from "lru-cache";
import robotsParserModule from "robots-parser";
import { CRAWL_OPTION_BOUNDS } from "../../../shared/crawl.js";
import { config } from "../../config/env.js";
import type { Logger } from "../../config/logging.js";
import { DOMAIN_DELAY_CONSTANTS, MEMORY_CONSTANTS, REQUEST_CONSTANTS } from "../../constants.js";
import { type HttpClient, isOutboundPolicyError } from "../../outbound/HttpClient.js";
import { abortError, raceAbort } from "../../utils/abort.js";
import { getErrorMessage } from "../../utils/helpers.js";
import { disposeResponseBody, readLimitedResponseBody } from "../../utils/responseBody.js";
import { WorkPermitPool } from "../../utils/WorkPermitPool.js";
import { isRateLimitedStatus, shouldTreatRobotsResponseAsNoRules } from "./httpStatusPolicy.js";
import { LATEST_RETRY_AT, parseRetryAfter } from "./retryAfter.js";
import type { CrawlUrlIdentity } from "./UrlPolicy.js";

type RobotsResult = ReturnType<typeof robotsParserModule>;
export const ROBOTS_UNAVAILABLE_CACHE_TTL_MS = 5_000;

type RobotsDecision =
	| { type: "allowed"; crawlDelayMs?: number }
	| { type: "disallowed" }
	| { type: "unavailable"; reason: string }
	| { type: "blocked"; reason: string };

export type RobotsPolicy = RobotsDecision & {
	delayKey: string;
	/** Epoch milliseconds before which the server asked for no further requests. */
	retryAt?: number;
};

type UnavailableRules = { type: "unavailable"; reason: string; retryAt?: number };

type RobotsRulesResult =
	| { type: "rules"; rules: RobotsResult }
	| { type: "no-rules" }
	| { type: "blocked"; reason: string }
	| UnavailableRules;

interface RobotsEvaluationOptions {
	allowLocalhostOnInitialRequest?: boolean;
	/** The host takes no requests now, so answer from what is already known. */
	withoutRequest?: boolean;
}

const robotsAbortError = (signal: AbortSignal) => abortError(signal, "Robots evaluation aborted");

export class RobotsService {
	private readonly cache = new LRUCache<string, RobotsResult | false>({
		max: MEMORY_CONSTANTS.ROBOTS_CACHE_MAX_SIZE,
		ttl: MEMORY_CONSTANTS.ROBOTS_CACHE_TTL_MS,
		// Rules that are due to be read again stay in force until that succeeds.
		noDeleteOnStaleGet: true,
	});
	private readonly inFlightRules = new Map<string, Promise<RobotsRulesResult>>();
	// A failure stays readable after its lifetime, to tell whether its deadline was already kept.
	private readonly unavailableCache: LRUCache<string, UnavailableRules>;
	// Only distinct cache misses occupy network slots, across all crawls.
	private readonly loads = new WorkPermitPool(CRAWL_OPTION_BOUNDS.maxConcurrentRequests.max);
	private readonly lifecycleController = new AbortController();

	constructor(
		private readonly httpClient: HttpClient,
		private readonly logger: Logger,
		private readonly unavailableTtlMs = ROBOTS_UNAVAILABLE_CACHE_TTL_MS,
	) {
		this.unavailableCache = new LRUCache({
			max: MEMORY_CONSTANTS.ROBOTS_CACHE_MAX_SIZE,
			ttl: unavailableTtlMs,
			noDeleteOnStaleGet: true,
		});
	}

	private async loadRulesForOrigin(
		originKey: string,
		allowLocalhostOnInitialRequest: boolean,
	): Promise<RobotsRulesResult> {
		const timeoutSignal = AbortSignal.any([
			this.lifecycleController.signal,
			AbortSignal.timeout(REQUEST_CONSTANTS.ROBOTS_FETCH_TIMEOUT_MS),
		]);

		try {
			const response = await this.httpClient.fetch({
				url: `${originKey}/robots.txt`,
				headers: { "User-Agent": config.userAgent },
				signal: timeoutSignal,
				...(allowLocalhostOnInitialRequest ? { allowLocalhostOnInitialRequest: true } : {}),
			});
			if (response.ok) {
				const body = await readLimitedResponseBody(
					response,
					REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES,
					timeoutSignal,
				);
				if (body.type === "tooLarge") {
					return {
						type: "unavailable",
						reason: `robots.txt exceeds ${REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES} bytes`,
					};
				}
				const text = new TextDecoder().decode(body.bytes);
				const rules = robotsParserModule(`${originKey}/robots.txt`, text);
				this.cache.set(originKey, rules);
				return { type: "rules", rules };
			}

			if (shouldTreatRobotsResponseAsNoRules(response.status)) {
				await disposeResponseBody(response);
				this.cache.set(originKey, false);
				return { type: "no-rules" };
			}

			await disposeResponseBody(response);
			const retryAfterMs = isRateLimitedStatus(response.status)
				? parseRetryAfter(response.headers.get("retry-after"))
				: undefined;
			const retryAt = retryAfterMs === undefined ? Infinity : Date.now() + retryAfterMs;
			return {
				type: "unavailable",
				reason: `robots.txt returned HTTP ${response.status}`,
				...(retryAt > LATEST_RETRY_AT ? {} : { retryAt }),
			};
		} catch (error) {
			if (this.lifecycleController.signal.aborted) {
				throw robotsAbortError(this.lifecycleController.signal);
			}
			const reason = getErrorMessage(error);
			if (isOutboundPolicyError(error)) {
				return { type: "blocked", reason };
			}
			return { type: "unavailable", reason };
		}
	}

	private cachedRules(
		originKey: string,
		{ allowStale = false } = {},
	): RobotsRulesResult | undefined {
		const cached = this.cache.get(originKey, { allowStale });
		if (cached === undefined) return undefined;
		return cached === false ? { type: "no-rules" } : { type: "rules", rules: cached };
	}

	/**
	 * Remembers a failed lookup. A server's deadline counts once in a row: if robots.txt still
	 * fails after the crawl waited for it, pages go on without rules instead of never.
	 */
	private rememberUnavailable(requestKey: string, failure: UnavailableRules): UnavailableRules {
		const previous = this.unavailableCache.peek(requestKey, { allowStale: true })?.retryAt;
		const waited =
			previous !== undefined && Date.now() - previous < MEMORY_CONSTANTS.ROBOTS_CACHE_TTL_MS;
		const { type, reason, retryAt } = failure;
		this.logger.debug(`[Robots] Failed to read robots.txt for ${requestKey}: ${reason}`);
		if (retryAt === undefined || waited) {
			const result = { type, reason };
			this.unavailableCache.set(requestKey, result);
			return result;
		}
		// Pages start again exactly at the deadline and should find the entry expired by then.
		const untilDeadlineMs = retryAt - Date.now() - 1;
		this.unavailableCache.set(requestKey, failure, {
			ttl: Math.max(untilDeadlineMs, this.unavailableTtlMs),
		});
		return failure;
	}

	private async fetchRulesForOrigin(
		originKey: string,
		signal?: AbortSignal,
		{
			allowLocalhostOnInitialRequest = false,
			withoutRequest = false,
		}: RobotsEvaluationOptions = {},
	): Promise<RobotsRulesResult> {
		const lifetime = this.lifecycleController.signal;
		lifetime.throwIfAborted();
		signal?.throwIfAborted();
		const requestKey = `${allowLocalhostOnInitialRequest ? "local" : "public"}:${originKey}`;
		const existing = () => {
			const cached = this.cachedRules(originKey);
			if (cached) return Promise.resolve(cached);
			const unavailable = this.unavailableCache.get(requestKey);
			if (unavailable) return Promise.resolve(unavailable);
			return this.inFlightRules.get(requestKey);
		};
		const current = existing();
		if (current !== undefined) return raceAbort(current, signal, robotsAbortError);
		if (withoutRequest) return { type: "unavailable", reason: "the host takes no requests now" };
		// Waiting belongs to this caller. Only an actual network load is
		// shared across callers and outlives cancellation of one of them.
		const admission = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
		const release = await this.loads.acquire(admission);
		const other = existing();
		if (admission.aborted || other !== undefined) {
			release();
			admission.throwIfAborted();
			if (other !== undefined) return raceAbort(other, signal, robotsAbortError);
		}
		const pending = this.loadRulesForOrigin(originKey, allowLocalhostOnInitialRequest)
			.then((result) =>
				result.type === "unavailable" ? this.rememberUnavailable(requestKey, result) : result,
			)
			.finally(() => {
				this.inFlightRules.delete(requestKey);
				release();
			});
		this.inFlightRules.set(requestKey, pending);
		return raceAbort(pending, signal, robotsAbortError);
	}

	async close(): Promise<void> {
		this.lifecycleController.abort(new Error("Robots service is shutting down"));
		await Promise.allSettled(this.inFlightRules.values());
	}

	async evaluateIdentity(
		identity: CrawlUrlIdentity,
		signal?: AbortSignal,
		options?: RobotsEvaluationOptions,
	): Promise<RobotsPolicy> {
		const { originKey, canonicalUrl, domainBudgetKey } = identity;
		const lookup = await this.fetchRulesForOrigin(originKey, signal, options);
		const failure = lookup.type === "unavailable" ? lookup : undefined;
		// RFC 9309, 2.4: rules may be used beyond their lifetime while robots.txt cannot be read.
		const known = failure && this.cachedRules(originKey, { allowStale: true });
		return {
			...applyRules(known ?? lookup, canonicalUrl),
			delayKey: domainBudgetKey,
			...(failure?.retryAt === undefined ? {} : { retryAt: failure.retryAt }),
		};
	}
}

function applyRules(result: RobotsRulesResult, url: string): RobotsDecision {
	if (result.type === "no-rules") return { type: "allowed" };
	if (result.type !== "rules") return { type: result.type, reason: result.reason };
	// An invalid optional delay never invalidates an explicit access decision.
	if (result.rules.isAllowed(url, config.robotsProductToken) === false) {
		return { type: "disallowed" };
	}
	const crawlDelayMs = toBoundedRobotsDelayMs(
		result.rules.getCrawlDelay(config.robotsProductToken),
	);
	if (crawlDelayMs === null) {
		return {
			type: "unavailable",
			reason: `robots.txt crawl-delay must be between 0 and ${DOMAIN_DELAY_CONSTANTS.MAX_MS}ms`,
		};
	}
	return { type: "allowed", ...(crawlDelayMs === undefined ? {} : { crawlDelayMs }) };
}

/** A site that asks for more than the slowest pace gets the slowest pace; null means nonsense. */
function toBoundedRobotsDelayMs(seconds: number | undefined): number | undefined | null {
	if (seconds === undefined) return undefined;
	return seconds < 0 ? null : Math.min(seconds * 1000, DOMAIN_DELAY_CONSTANTS.MAX_MS);
}
