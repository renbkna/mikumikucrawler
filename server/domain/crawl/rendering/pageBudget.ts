import { setTimeout as sleep } from "node:timers/promises";
import { getPublicSuffix } from "tough-cookie";
import { normalizeHostname } from "../../../../shared/url.js";
import { DYNAMIC_RENDERER_CONSTANTS } from "../../../constants.js";
import { readLimitedResponseBody } from "../../../utils/responseBody.js";
import { type WorkLease, WorkPermitPool } from "../../../utils/WorkPermitPool.js";

type BudgetedBody =
	| { type: "body"; bytes: Buffer }
	| { type: "rejected"; reason: "response-budget" | "response-too-large" };

/**
 * One document load owns this budget: its main document and every subresource it pulls.
 * Bodies arrive side by side, so each received chunk is charged at once: a body that never
 * ends spends only what it sent and withholds nothing from the others.
 */
export function createDynamicRouteBudget(
	maxRequests: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_REQUESTS_PER_PAGE,
	maxBytes: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_RESPONSE_BYTES_PER_PAGE,
) {
	if (
		!Number.isSafeInteger(maxRequests) ||
		maxRequests < 0 ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 0
	) {
		throw new RangeError("Dynamic route budgets must be non-negative safe integers");
	}
	let remainingRequests = maxRequests;
	let remainingBytes = maxBytes;
	return {
		chargeRequest(): boolean {
			if (remainingRequests === 0) return false;
			remainingRequests -= 1;
			return true;
		},
		async readBody(
			response: Response,
			contentLimit: number,
			signal?: AbortSignal,
		): Promise<BudgetedBody> {
			let exceeded = remainingBytes < contentLimit;
			const body = await readLimitedResponseBody(
				response,
				Math.min(contentLimit, remainingBytes),
				signal,
				(bytes) => {
					const affordable = bytes <= remainingBytes;
					remainingBytes = affordable ? remainingBytes - bytes : 0;
					exceeded ||= !affordable;
					return affordable;
				},
			);
			if (body.type === "body") return body;
			return { type: "rejected", reason: exceeded ? "response-budget" : "response-too-large" };
		},
	};
}

export type DynamicRouteBudget = ReturnType<typeof createDynamicRouteBudget>;

/** The turn of one subrequest. It takes up a place until it is disposed. */
export interface SubrequestTurn extends Disposable {
	/** Settles when the request, or its next redirect, may leave for `url`. */
	leaveFor(url: string, signal?: AbortSignal): Promise<void>;
}

const {
	MAX_CONCURRENT_FOREIGN_SUBREQUESTS,
	MAX_CONCURRENT_SUBREQUESTS_PER_SITE,
	MIN_SUBREQUEST_DELAY_MS,
} = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET;

const hostOf = (url: string) => normalizeHostname(new URL(url).hostname);

/** The registrable domain. Addresses and names such as "localhost" have none and stand alone. */
function siteOf(url: string): string {
	const host = hostOf(url);
	return getPublicSuffix(host, { ignoreError: true }) ?? host;
}

/**
 * Paces what a page asks for. Each site, with all its hosts, answers a few requests at a time, so
 * one that never answers holds up only itself. Many of them can take every place that the page has
 * for foreign sites, but none of its own site.
 */
export function createDynamicSubrequestAdmission({
	pageUrl,
	perSite = MAX_CONCURRENT_SUBREQUESTS_PER_SITE,
	foreign = MAX_CONCURRENT_FOREIGN_SUBREQUESTS,
	delayMs = MIN_SUBREQUEST_DELAY_MS,
}: {
	/** The document that the page shows right now. */
	pageUrl: () => string;
	perSite?: number;
	foreign?: number;
	delayMs?: number;
}) {
	const foreignSites = new WorkPermitPool(foreign);
	const sites = new Map<string, WorkPermitPool>();
	const nextAllowedAt = new Map<string, number>();
	const openTurns = new Set<SubrequestTurn>();
	let idleSince = 0;

	const waitForHost = async (hostname: string, signal?: AbortSignal) => {
		const now = Date.now();
		const leavesAt = Math.max(now, nextAllowedAt.get(hostname) ?? 0);
		nextAllowedAt.set(hostname, leavesAt + delayMs);
		if (leavesAt > now) await sleep(leavesAt - now, undefined, signal ? { signal } : undefined);
	};

	return {
		open(): SubrequestTurn {
			let place: { site?: string; leave: WorkLease } = { leave() {} };
			const turn: SubrequestTurn = {
				async leaveFor(url, signal) {
					const site = siteOf(url);
					if (place.site !== site) {
						// Always the place at the site first. A redirect that kept its place among the foreign
						// sites could wait for requests that have the site and wait for that place.
						place.leave();
						const pool = sites.get(site) ?? new WorkPermitPool(perSite);
						sites.set(site, pool);
						const leaveSite = await pool.acquire(signal);
						place = { leave: leaveSite };
						const isForeign = site !== siteOf(pageUrl());
						const leaveForeign = isForeign ? await foreignSites.acquire(signal) : undefined;
						place = {
							site,
							leave() {
								leaveSite();
								leaveForeign?.();
							},
						};
					}
					await waitForHost(hostOf(url), signal);
				},
				[Symbol.dispose]() {
					place.leave();
					if (openTurns.delete(turn)) idleSince = performance.now();
				},
			};
			openTurns.add(turn);
			return turn;
		},
		idleSince: () => (openTurns.size ? undefined : idleSince),
	};
}

/** What a page still loads after its document. */
export interface PageLoading {
	/** When the page got its last answer, on the clock of `performance`. Undefined while it waits. */
	idleSince(): number | undefined;
}

export type DynamicSubrequestAdmission = ReturnType<typeof createDynamicSubrequestAdmission>;
