import { setImmediate as eventLoopTurn } from "node:timers/promises";
import type { CrawlOptions } from "../../../shared/contracts/index.js";
import type { ExtractedLink } from "../../types.js";
import type { CrawlQueue, QueueItem } from "./CrawlQueue.js";
import type { CrawlState } from "./CrawlState.js";
import type { HostSchedule } from "./HostSchedule.js";
import type { RobotsPolicy, RobotsService } from "./RobotsService.js";
import {
	type CrawlUrlIdentity,
	getCrawlUrlIdentity,
	normalizeDiscoveredLink,
} from "./UrlPolicy.js";

export type CrawlAdmissionState = Pick<CrawlState, "remainingAdmissionCapacity" | "canAdmit">;
export type CrawlAdmissionQueue = Pick<CrawlQueue, "enqueueNormalized">;
export type RobotsPolicyEvaluator = Pick<RobotsService, "evaluateIdentity">;

function applyDelay(hosts: Pick<HostSchedule, "setDelay" | "close">, policy: RobotsPolicy) {
	if (policy.type === "allowed" && policy.crawlDelayMs !== undefined)
		hosts.setDelay(policy.delayKey, policy.crawlDelayMs);
	if (policy.type === "unavailable" && policy.retryAt !== undefined)
		hosts.close(policy.delayKey, policy.retryAt);
}

/**
 * The crawl's robots.txt policy: skipped unless the crawl respects robots. What the file or its
 * server says about timing, a crawl-delay or a Retry-After, applies to the whole hostname.
 */
export async function evaluateRobotsGate(
	context: {
		options: Pick<CrawlOptions, "respectRobots">;
		hosts: Pick<HostSchedule, "setDelay" | "close">;
		robotsService: RobotsPolicyEvaluator;
	},
	identity: CrawlUrlIdentity,
	signal?: AbortSignal,
	evaluation?: { allowLocalhostOnInitialRequest?: boolean },
) {
	if (!context.options.respectRobots) return { type: "allowed" } as const;
	const policy = await context.robotsService.evaluateIdentity(identity, signal, evaluation);
	signal?.throwIfAborted();
	applyDelay(context.hosts, policy);
	return policy;
}

export async function admitDiscoveredLinks(
	context: {
		options: CrawlOptions;
		state: CrawlAdmissionState;
		hosts: Pick<HostSchedule, "setDelay" | "close" | "closedUntil">;
		queue: CrawlAdmissionQueue;
		robotsService: RobotsPolicyEvaluator;
	},
	parent: QueueItem,
	documentUrl: string,
	links: readonly ExtractedLink[],
	signal?: AbortSignal,
): Promise<void> {
	const { options, state, hosts, queue } = context;
	if (!links.length || parent.depth >= options.crawlDepth) return;
	const document = getCrawlUrlIdentity(documentUrl);
	if ("error" in document) throw new Error(`Invalid effective document URL: ${document.error}`);

	const seen = new Set<string>();
	const batch: CrawlUrlIdentity[] = [];
	// Lookups may finish in any order. Keep all scheduling writes on the
	// ordered side of the await, including the hostname delay.
	async function admitBatch() {
		const policies = await Promise.all(
			batch.map(async (identity) => ({
				identity,
				policy: options.respectRobots
					? await context.robotsService.evaluateIdentity(identity, signal, {
							// The page asks again before its own request, when the host is open.
							withoutRequest: hosts.closedUntil(identity.domainBudgetKey) > Date.now(),
						})
					: undefined,
			})),
		);
		signal?.throwIfAborted();
		for (const { identity, policy } of policies) {
			if (policy?.type === "blocked" || policy?.type === "disallowed") continue;
			if (!state.canAdmit(identity.canonicalUrl, identity.domainBudgetKey)) continue;
			if (policy) applyDelay(hosts, policy);
			queue.enqueueNormalized({
				url: identity.canonicalUrl,
				domain: identity.domainBudgetKey,
				depth: parent.depth + 1,
				retries: 0,
				parentUrl: parent.url,
			});
		}
		batch.length = 0;
	}
	for (const link of links) {
		signal?.throwIfAborted();
		const capacity = state.remainingAdmissionCapacity();
		if (!capacity) break;
		const normalized = normalizeDiscoveredLink(link, options, document);
		if ("error" in normalized || normalized.nofollow) continue;
		const { identity } = normalized;
		if (
			seen.has(identity.canonicalUrl) ||
			!state.canAdmit(identity.canonicalUrl, identity.domainBudgetKey)
		)
			continue;
		seen.add(identity.canonicalUrl);
		batch.push(identity);
		if (batch.length >= Math.min(capacity, options.maxConcurrentRequests)) {
			await admitBatch();
			// Matching many links against long rules takes seconds, and known rules never wait for
			// anything. Requests, timers and a stop have to get through in between.
			await eventLoopTurn();
		}
	}
	if (batch.length) await admitBatch();
}
