import { setImmediate as eventLoopTurn } from "node:timers/promises";
import type { CrawlOptions } from "../../../shared/contracts/index.js";
import type { DocumentLink } from "../../../shared/links.js";
import type { CrawlQueue, FoundPage, QueueItem } from "./CrawlQueue.js";
import type { CrawlState } from "./CrawlState.js";
import type { HostSchedule } from "./HostSchedule.js";
import type { RobotsPolicy, RobotsService } from "./RobotsService.js";
import { admissibleLink, type CrawlUrlIdentity, getCrawlUrlIdentity } from "./UrlPolicy.js";

export type CrawlAdmissionState = Pick<CrawlState, "remainingAdmissionCapacity" | "canAdmit">;
export type CrawlAdmissionQueue = Pick<
	CrawlQueue,
	"depthOf" | "enqueueNormalized" | "isShorterPath" | "shortenPath"
>;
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
	applyTiming({ originKey, domainBudgetKey: host }: CrawlUrlIdentity, policy: RobotsPolicy): void {
		const { hosts } = this.deps;
		const { outage } = policy;
		if (policy.type === "allowed" && policy.crawlDelayMs !== undefined)
			hosts.setDelay(host, policy.crawlDelayMs);
		if (!outage) this.waitedFor.delete(originKey);
		else if (outage.retryAt !== undefined && !this.waitedFor.has(originKey)) {
			this.waitedFor.add(originKey);
			hosts.close(host, outage.retryAt);
		}
	}
}

interface AdmissionContext {
	options: CrawlOptions;
	state: CrawlAdmissionState;
	queue: CrawlAdmissionQueue;
	robots: RobotsGate;
}

/** Queues the pages that a page links to, as far as the crawl may go there. */
export async function admitDiscoveredLinks(
	context: AdmissionContext,
	{ url: parentUrl }: Pick<QueueItem, "url">,
	documentUrl: string,
	links: readonly DocumentLink[],
	signal?: AbortSignal,
): Promise<void> {
	const { options, queue } = context;
	if (!links.length) return;
	const document = getCrawlUrlIdentity(documentUrl);
	if ("error" in document) throw new Error(`Invalid effective document URL: ${document.error}`);

	let depth: number;
	do {
		depth = queue.depthOf(parentUrl);
		if (depth >= options.crawlDepth) return;
		await admitLinks(context, { depth: depth + 1, parentUrl }, document, links, signal);
		signal?.throwIfAborted();
		// When a shorter path to the page showed up meanwhile, its links count again from there.
	} while (queue.depthOf(parentUrl) < depth);
}

async function admitLinks(
	{ options, state, queue, robots }: AdmissionContext,
	path: Pick<FoundPage, "depth" | "parentUrl">,
	document: CrawlUrlIdentity,
	links: readonly DocumentLink[],
	signal?: AbortSignal,
): Promise<void> {
	const found = (identity: CrawlUrlIdentity): FoundPage => ({
		url: identity.canonicalUrl,
		domain: identity.domainBudgetKey,
		...path,
	});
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
			const page = found(identity);
			// Another page can have queued it during the lookups, maybe on a longer path.
			queue.shortenPath(page);
			if (!state.canAdmit(page.url, page.domain)) continue;
			if (policy) robots.applyTiming(identity, policy);
			queue.enqueueNormalized(page);
		}
		batch.length = 0;
	}
	for (const link of links) {
		signal?.throwIfAborted();
		const isShorter = queue.isShorterPath(link.url, path.depth);
		const capacity = state.remainingAdmissionCapacity();
		// Taking a URL apart costs far more than a lookup, and a full crawl passes over almost all.
		if (!isShorter && !capacity) continue;
		const identity = admissibleLink(link, options, document);
		if (!identity || seen.has(identity.canonicalUrl)) continue;
		seen.add(identity.canonicalUrl);
		if (isShorter) queue.shortenPath(found(identity));
		if (!state.canAdmit(identity.canonicalUrl, identity.domainBudgetKey)) continue;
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
