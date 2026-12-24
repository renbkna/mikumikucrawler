import { CRAWL_OPTION_BOUNDS } from "../shared/crawl.js";

export const UI_LIMITS = {
	MAX_PAGE_BUFFER: CRAWL_OPTION_BOUNDS.maxPages.max,
	MAX_LOGS: 100,
} as const;

export const TOAST_DEFAULTS = {
	DEFAULT_TIMEOUT: 3000,
	LONG_TIMEOUT: 5000,
	EXIT_ANIMATION_MS: 300,
} as const;
