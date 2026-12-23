import { setTimeout as sleep } from "node:timers/promises";
import { normalizeHostname } from "../../../../shared/url.js";
import { DYNAMIC_RENDERER_CONSTANTS } from "../../../constants.js";
import { readLimitedResponseBody } from "../../../utils/responseBody.js";
import { type WorkLease, WorkPermitPool } from "../../../utils/WorkPermitPool.js";

type BudgetedBody =
	| { type: "body"; bytes: Uint8Array }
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

export type DynamicSubrequestAdmission = {
	acquire(url: string, signal?: AbortSignal): Promise<WorkLease>;
	waitForDispatch(url: string, signal?: AbortSignal): Promise<void>;
};

export function createDynamicSubrequestAdmission(
	maxConcurrent: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_CONCURRENT_SUBREQUESTS,
	minimumDelayMs: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MIN_SUBREQUEST_DELAY_MS,
): DynamicSubrequestAdmission {
	const permits = new WorkPermitPool(maxConcurrent);
	const nextAllowedAt = new Map<string, number>();
	const waitForDispatch = async (url: string, signal?: AbortSignal) => {
		const hostname = normalizeHostname(new URL(url).hostname);
		const now = Date.now();
		const dispatchAt = Math.max(now, nextAllowedAt.get(hostname) ?? 0);
		nextAllowedAt.set(hostname, dispatchAt + minimumDelayMs);
		if (dispatchAt > now) {
			await sleep(dispatchAt - now, undefined, signal ? { signal } : undefined);
		}
	};
	return {
		waitForDispatch,
		async acquire(url, signal) {
			const release = await permits.acquire(signal);
			try {
				await waitForDispatch(url, signal);
				return release;
			} catch (error) {
				release();
				throw error;
			}
		},
	};
}
