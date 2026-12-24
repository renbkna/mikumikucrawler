import pino from "pino";
import type { CrawlOptions } from "../../shared/contracts/index.js";
import type { QueueItem } from "../domain/crawl/CrawlQueue.js";
import type { HttpClient } from "../outbound/HttpClient.js";
import { raceAbort } from "../utils/abort.js";

export const silentLogger = pino({ level: "silent" });

export function htmlDocumentResponse(html: string): Response {
	return new Response(html, {
		status: 200,
		headers: { "content-type": "text/html" },
	});
}

export function htmlResponse(content = "Hello world"): Response {
	return htmlDocumentResponse(`<html><body><main>${content}</main></body></html>`);
}

export const successfulHtmlHttpClient: HttpClient = {
	fetch: async () => htmlResponse(),
};

/** An answer that never comes. As for a real request, an abort ends the wait, an earlier one at once. */
export function unanswered({ signal }: { signal?: AbortSignal | undefined }): Promise<Response> {
	return raceAbort(new Promise<Response>(() => {}), signal);
}

export async function waitFor<T>(
	read: () => T,
	predicate: (value: T) => boolean,
	timeoutMs = 5000,
): Promise<T> {
	const timeoutAt = Date.now() + timeoutMs;
	while (Date.now() < timeoutAt) {
		const value = read();
		if (predicate(value)) return value;
		await Bun.sleep(25);
	}

	throw new Error("Timed out waiting for condition");
}

export function createCrawlOptionsFixture(overrides: Partial<CrawlOptions> = {}): CrawlOptions {
	return {
		target: "https://example.com/",
		followExternalLinks: false,
		crawlDepth: 1,
		crawlDelay: 200,
		maxPages: 5,
		maxPagesPerDomain: 0,
		maxConcurrentRequests: 1,
		retryLimit: 0,
		dynamic: false,
		respectRobots: false,
		contentOnly: false,
		countMedia: false,
		...overrides,
	};
}

export function queueItem(
	url: string,
	overrides: Partial<Pick<QueueItem, "depth" | "retries">> = {},
): QueueItem {
	return { url, domain: new URL(url).hostname, depth: 0, retries: 0, availableAt: 0, ...overrides };
}
