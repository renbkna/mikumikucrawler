import { CRAWL_PAGE_SNAPSHOT_LIMIT } from "../shared/contracts/index.js";

export const UI_LIMITS = {
	MAX_PAGE_BUFFER: CRAWL_PAGE_SNAPSHOT_LIMIT,
	MAX_LOGS: 100,
} as const;

export const TOAST_DEFAULTS = {
	DEFAULT_TIMEOUT: 3000,
	LONG_TIMEOUT: 5000,
	EXIT_ANIMATION_MS: 300,
} as const;
