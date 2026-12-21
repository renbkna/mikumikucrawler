export const API_PATHS = {
	root: "/api",
	crawls: "/api/crawls",
	search: "/api/search",
	health: "/health",
	openapi: "/openapi",
} as const;

export const CRAWL_ROUTE_SEGMENTS = {
	collection: "/",
	resumable: "/resumable",
	byId: "/:id",
	stop: "/:id/stop",
	resume: "/:id/resume",
	snapshot: "/:id/snapshot",
	pages: "/:id/pages",
	pageContent: "/:id/pages/:pageId/content",
	export: "/:id/export",
	events: "/:id/events",
} as const;

export const CRAWL_EXPORT_FORMAT_VALUES = ["json", "csv"] as const;
export type CrawlExportFormat = (typeof CRAWL_EXPORT_FORMAT_VALUES)[number];

export const DEFAULT_EXPORT_FORMAT = "json" satisfies CrawlExportFormat;

function crawlPath(segment: string, crawlId: string): string {
	return API_PATHS.crawls + segment.replace(":id", encodeURIComponent(crawlId));
}

export function buildCrawlEventsPath(crawlId: string): string {
	return crawlPath(CRAWL_ROUTE_SEGMENTS.events, crawlId);
}

export function buildCrawlExportPath(
	crawlId: string,
	format: CrawlExportFormat = DEFAULT_EXPORT_FORMAT,
): string {
	const query = new URLSearchParams({ format });
	return `${crawlPath(CRAWL_ROUTE_SEGMENTS.export, crawlId)}?${query}`;
}

/** Path prefixes the backend serves itself; the SPA and static files never claim them. */
export const SERVER_OWNED_PATH_PREFIXES = [
	API_PATHS.root,
	API_PATHS.health,
	API_PATHS.openapi,
] as const;

export function isServerOwnedPath(pathname: string): boolean {
	return SERVER_OWNED_PATH_PREFIXES.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
	);
}
