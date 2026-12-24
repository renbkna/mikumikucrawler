import { config } from "./config/env.js";

export const CRAWL_QUEUE_CONSTANTS = {
	ITEM_PROCESSING_TIMEOUT_MS: 180000,
	MAX_ACTIVE_RUNTIMES: 8,
} as const;

export const TIMEOUT_CONSTANTS = {
	/** One static document request and body read, or one browser navigation. */
	DOCUMENT_FETCH: 10000,
	CONTENT_PROCESSING: 5000, // 5s for HTML and JSON parsing/analysis
} as const;

export const RETRY_CONSTANTS = {
	BASE_DELAY: 1000,
	MAX_DELAY: 30000,
} as const;

/** Every scheduler delay must remain finite and at or below this liveness ceiling. */
export const DOMAIN_DELAY_CONSTANTS = {
	MAX_MS: 60_000,
} as const;

/** Standard HTTP headers for crawling requests */
export const FETCH_HEADERS = {
	"User-Agent": config.userAgent,
	Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
	"Accept-Language": "en-US,en;q=0.5",
	"Accept-Encoding": "gzip, deflate",
} as const;

/** Memory and cache configuration */
export const MEMORY_CONSTANTS = {
	/** Maximum entries in robots.txt cache */
	ROBOTS_CACHE_MAX_SIZE: 100,
	/** Memory for all rules in that cache (32 MiB). The most expensive single file takes about 25. */
	ROBOTS_CACHE_MAX_BYTES: 32 * 1024 * 1024,
	/** TTL for robots.txt cache entries in ms (30 minutes) */
	ROBOTS_CACHE_TTL_MS: 30 * 60 * 1000,
} as const;

/** Request and fetch configuration */
export const REQUEST_CONSTANTS = {
	/** Timeout for robots.txt fetch in ms (5 seconds) */
	ROBOTS_FETCH_TIMEOUT_MS: 5000,
	/** How much of a robots.txt is read (512 KiB). RFC 9309 asks for at least 500. */
	MAX_ROBOTS_RESPONSE_BYTES: 512 * 1024,
	/** Maximum decoded HTML/JSON document size admitted to processing (2 MiB). */
	MAX_TEXT_DOCUMENT_BYTES: 2 * 1024 * 1024,
	/** Elements, texts and comments of the largest HTML page that is read, rendered or parsed. */
	MAX_HTML_NODES: 50_000,
} as const;

/** Documents are read by worker processes, so that no document can fill the server's memory. */
export const EXTRACTION_CONSTANTS = {
	/**
	 * Resident memory at which a worker is ended and its document fails (512 MiB). A scanned book
	 * of 50 MB takes about 300 MiB, 130 MiB of it for the worker itself.
	 */
	MAX_WORKER_BYTES: 512 * 1024 * 1024,
} as const;

/** PDF processing limits to prevent resource exhaustion */
export const PDF_CONSTANTS = {
	/**
	 * PDFs held in memory at once, and workers that read them. A PDF takes its place before its
	 * download and keeps it until it is read, so it never waits for a worker inside its time limits.
	 */
	MAX_CONCURRENT: 1,
	/** Maximum number of pages to process per PDF (prevents memory exhaustion) */
	MAX_PAGES: 1000,
	/** Maximum file size in MB */
	MAX_FILE_SIZE_MB: 50,
	/** Maximum UTF-8 bytes retained from decompressed PDF text. */
	MAX_EXTRACTED_TEXT_BYTES: 1 * 1024 * 1024,
	/** Maximum text objects traversed even when they contain little or no text. */
	MAX_TEXT_ITEMS: 200_000,
	/** Timeout for PDF processing in ms (30 seconds) */
	PROCESSING_TIMEOUT_MS: 30000,
} as const;

export const DYNAMIC_RENDERER_CONSTANTS = {
	NETWORK_BUDGET: {
		MAX_REQUESTS_PER_PAGE: 100,
		/** How often a page may start to leave a document that it shows. */
		MAX_DEPARTURES_PER_PAGE: 10,
		MAX_RESPONSE_BYTES_PER_PAGE: 20 * 1024 * 1024,
		MAX_CONCURRENT_SUBREQUESTS_PER_SITE: 4,
		/** Of all other sites together, next to those of the page's own site. */
		MAX_CONCURRENT_FOREIGN_SUBREQUESTS: 16,
		MIN_SUBREQUEST_DELAY_MS: 50,
	},
	VIEWPORT: { width: 1280, height: 720 },
	TIMEOUTS: {
		/** Time to wait for an accepted consent prompt to disappear */
		CONSENT_CLEAR: 10000,
		/** Time to wait for the accept button of a consent wall */
		CONSENT_EVAL: 5000,
		/** A document can start empty on navigation and again after consent. */
		CONTENT_READY: 4000,
		/** Time to capture the rendered document */
		SNAPSHOT: 10000,
	},
} as const;

const RENDER_STAGE_TIMEOUTS = DYNAMIC_RENDERER_CONSTANTS.TIMEOUTS;

/**
 * One browser render includes navigation, readiness, the slowest consent path (find the
 * button, wait for dismissal), readiness again and the snapshot. The sum of the stage
 * deadlines, so the overall budget never cuts a stage short.
 */
export const DYNAMIC_RENDER_TIMEOUT_MS =
	TIMEOUT_CONSTANTS.DOCUMENT_FETCH +
	2 * RENDER_STAGE_TIMEOUTS.CONTENT_READY +
	RENDER_STAGE_TIMEOUTS.CONSENT_EVAL +
	RENDER_STAGE_TIMEOUTS.CONSENT_CLEAR +
	RENDER_STAGE_TIMEOUTS.SNAPSHOT;

/**
 * Soft 404 detection thresholds.
 * Pages with HTTP 200 but "not found" content are flagged and skipped.
 */
export const SOFT_404_CONSTANTS = {
	/**
	 * Content-length in bytes below which an effectively empty page is flagged
	 * as a soft 404.
	 */
	TINY_CONTENT_BYTES: 500,
	/** Content-length below which keyword matching is also checked. */
	SHORT_CONTENT_BYTES: 3000,
	/** Keywords whose presence in title or short content indicates a soft 404. */
	KEYWORDS: [
		"not found",
		"page not found",
		"does not exist",
		"page missing",
		"cannot be found",
		"no longer exists",
	] as readonly string[],
} as const;
