import { Elysia } from "elysia";
import { LRUCache } from "lru-cache";
import type { ApiError } from "../../shared/contracts/http.js";

interface AdmissionWindow {
	count: number;
	resetAtMs: number;
}

export interface RateLimitOptions<Budget extends string> {
	/**
	 * Requests admitted per client in one window, for each budget; every request counts, whatever
	 * its outcome. A client that used up one budget keeps the others.
	 */
	budgets: Record<Budget, number>;
	/** The budget a request spends, or null for a request without a limit. */
	budgetOf: (request: Request) => Budget | null;
	windowMs: number;
	/** Bound on tracked clients; the least recently used window is forgotten first. */
	maxClients: number;
	clientKey: (request: Request) => string;
	now?: () => number;
}

const RATE_LIMITED: ApiError = { error: "Too many requests", code: "RATE_LIMITED" };

/**
 * Fixed-window admission per client, decided once per request before routing and body
 * parsing, so unknown routes and malformed or invalid requests spend the same budget.
 */
export function rateLimitPlugin<Budget extends string>({
	budgets,
	budgetOf,
	windowMs,
	maxClients,
	clientKey,
	now = Date.now,
}: RateLimitOptions<Budget>) {
	const windows = new LRUCache<string, AdmissionWindow>({
		max: maxClients * Object.keys(budgets).length,
	});

	return new Elysia({ name: "rate-limit" }).onRequest(({ request, set, status }) => {
		const budget = budgetOf(request);
		if (budget === null) return;
		const key = `${budget} ${clientKey(request)}`;
		const nowMs = now();
		let window = windows.get(key);
		if (!window || window.resetAtMs <= nowMs) {
			window = { count: 0, resetAtMs: nowMs + windowMs };
			windows.set(key, window);
		}
		window.count += 1;
		if (window.count <= budgets[budget]) return;

		set.headers["retry-after"] = String(Math.ceil((window.resetAtMs - nowMs) / 1000));
		return status(429, RATE_LIMITED);
	});
}
