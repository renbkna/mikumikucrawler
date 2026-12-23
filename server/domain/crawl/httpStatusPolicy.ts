const RATE_LIMIT_STATUS_CODES = new Set([429, 503]);
const ACCESS_BLOCKED_STATUS_CODES = new Set([401, 403]);
const TRANSIENT_FETCH_FAILURE_STATUS_CODES = new Set([408, 425, 500, 502, 504]);
const ROBOTS_NO_RULES_STATUS_CODES = new Set([404, 410]);

export function isRateLimitedStatus(statusCode: number): boolean {
	return RATE_LIMIT_STATUS_CODES.has(statusCode);
}

export function isAccessBlockedStatus(statusCode: number): boolean {
	return ACCESS_BLOCKED_STATUS_CODES.has(statusCode);
}

export function isTransientFetchFailureStatus(statusCode: number): boolean {
	return TRANSIENT_FETCH_FAILURE_STATUS_CODES.has(statusCode);
}

export function shouldAdaptDomainDelay(statusCode: number): boolean {
	return isRateLimitedStatus(statusCode) || statusCode === 403;
}

export function shouldTreatRobotsResponseAsNoRules(statusCode: number): boolean {
	return ROBOTS_NO_RULES_STATUS_CODES.has(statusCode);
}

/**
 * The code a page result may record. Servers can send others, such as 999, which RFC 9110
 * section 15 calls invalid; zero means that no response arrived.
 */
export function recordableStatus(statusCode: number): number | null {
	return statusCode >= 100 && statusCode <= 599 ? statusCode : null;
}
