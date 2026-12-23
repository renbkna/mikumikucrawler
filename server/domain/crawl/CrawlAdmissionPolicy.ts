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

/**
 * A crawl's robots.txt policy: skipped unless the crawl respects robots. What the file or its
 * server says about timing, a crawl-delay or a Retry-After, applies to the whole hostname.
 */
export class RobotsGate {
	/** Origins whose robots.txt has not been readable since it made this crawl wait. */
	private readonly waitedFor = new Set<string>();

	constructor(
		private readonly deps: {
			options: Pick<CrawlOptions, "respectRobots">;
			hosts: Pick<HostSchedule, "setDelay" | "close" | "closedUntil">;
			robotsService: RobotsPolicyEvaluator;
		},
	) {}

	/** The policy for a request that is about to be made. */
	async evaluate(
		identity: CrawlUrlIdentity,
		signal?: AbortSignal,
		evaluation?: { allowLocalhostOnInitialRequest?: boolean },
	) {
		if (!this.deps.options.respectRobots) return { type: "allowed" } as const;
		const policy = await this.deps.robotsService.evaluateIdentity(identity, signal, evaluation);
		signal?.throwIfAborted();
		this.applyTiming(identity, policy);
		return policy;
	}

	/** The policy for a link. Its timing counts once the link is admitted. */
	async evaluateLink(identity: CrawlUrlIdentity, signal?: AbortSignal) {
		const { options, hosts, robotsService } = this.deps;
		if (!options.respectRobots) return undefined;
		return robotsService.evaluateIdentity(identity, signal, {
			// The page asks again before its own request, when the host is open.
			withoutRequest: hosts.closedUntil(identity.domainBudgetKey) > Date.now(),
		});
	}

	/**
	 * A crawl waits for robots.txt once. If the file still cannot be read afterwards, pages go on
	 * without it, because a server that always asks for more time would stall the crawl for good.
	 */
	applyTiming({ originKey }: CrawlUrlIdentity, policy: RobotsPolicy): void {
		const { hosts } = this.deps;
		const { delayKey, outage } = policy;
		if (policy.type === "allowed" && policy.crawlDelayMs !== undefined)
			hosts.setDelay(delayKey, policy.crawlDelayMs);
		if (!outage) this.waitedFor.delete(originKey);
		else if (outage.retryAt !== undefined && !this.waitedFor.has(originKey)) {
			this.waitedFor.add(originKey);
			hosts.close(delayKey, outage.retryAt);
		}
	}
}

export async function admitDiscoveredLinks(
	context: {
		options: CrawlOptions;
		state: CrawlAdmissionState;
		queue: CrawlAdmissionQueue;
		robots: RobotsGate;
	},
	parent: QueueItem,
	documentUrl: string,
	links: readonly ExtractedLink[],
	signal?: AbortSignal,
): Promise<void> {
	const { options, state, queue, robots } = context;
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
				policy: await robots.evaluateLink(identity, signal),
			})),
		);
		signal?.throwIfAborted();
		for (const { identity, policy } of policies) {
			if (policy?.type === "blocked" || policy?.type === "disallowed") continue;
			if (!state.canAdmit(identity.canonicalUrl, identity.domainBudgetKey)) continue;
			if (policy) robots.applyTiming(identity, policy);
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
